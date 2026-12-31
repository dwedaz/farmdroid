//! The screen in browser windows on this computer. One listener serves every viewer,
//! and all descriptors survive the switch to another app.
use tinydroid_core::gfx::geom::IRect;
use tinydroid_core::machine::*;
use tinydroid_core::{lang, tr};
use std::io::Write;
use std::net::*;
#[cfg(unix)]
use std::os::fd::*;
#[cfg(windows)]
use std::os::windows::io::*;
use crate::os::sock::{self, Sock};
#[cfg(unix)]
pub fn raw(s: &impl AsRawFd) -> Sock { s.as_raw_fd() }
#[cfg(windows)]
pub fn raw(s: &impl AsRawSocket) -> Sock { s.as_raw_socket() as Sock }
/// A socket that came from the process before
#[cfg(unix)]
pub unsafe fn back<T: FromRawFd>(s: &str) -> Option<T> { Some(T::from_raw_fd(s.parse().ok()?)) }
#[cfg(windows)]
pub unsafe fn back<T: FromRawSocket>(s: &str) -> Option<T> { Some(T::from_raw_socket(crate::os::sock::adopt(s.parse().ok()?) as _)) }

/// `data`: the storage folder, for files that are dropped on the page. `open`: an app that came that way.
pub struct Serve { l: TcpListener, clients: Vec<Client>, pub data: String, pub open: Option<String> }
/// A file on its way in: what is there so far, where it goes, and how many bytes are missing
struct Gift { f: std::fs::File, part: String, dir: String, name: String, left: u64 }
/// `busy`: frames awaiting acknowledgement; `new`: initial state not sent; `stale`: a frame was skipped
struct Client { gift: Option<Gift>, s: TcpStream, up: bool, sound: bool, inp: Vec<u8>, out: Vec<u8>, busy: u32, new: bool, stale: bool, held: Vec<i32> }
fn sha1(d: &[u8]) -> Vec<u8> { let mut h = tinydroid_core::crypto::Hash::new(tinydroid_core::crypto::SHA1); h.update(d); h.finish() }
fn b64(d: &[u8]) -> String { let a = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"; d.chunks(3).map(|c| { let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32; (0..4).map(|i| if i <= c.len() { a[(n >> (18 - 6 * i) & 63) as usize] as char } else { '=' }).collect::<String>() }).collect() }
impl Client {
    fn new(s: TcpStream, up: bool) -> Client { let _ = s.set_nonblocking(true); let _ = s.set_nodelay(true); Client { gift: None, s, up, sound: false, inp: vec![], out: vec![], busy: 0, new: true, stale: false, held: vec![] } }
    fn send(&mut self, op: u8, d: &[u8]) { self.piece(op, d, true) }
    /// A message can come in pieces: the first one says what it is, the others are 0.
    fn piece(&mut self, op: u8, d: &[u8], last: bool) {
        self.out.push(if last { 0x80 } else { 0 } | op);
        match d.len() { n if n < 126 => self.out.push(n as u8), n if n < 65536 => { self.out.push(126); self.out.extend((n as u16).to_be_bytes()); } n => { self.out.push(127); self.out.extend((n as u64).to_be_bytes()); } }
        self.out.extend_from_slice(d);
    }
    /// False when the connection is over.
    fn flow(&mut self) -> bool {
        let mut b = [0u8; 16384];
        // not through `std`: what waits in `out` may be locked by cold.rs, and the system does not open it
        let h = raw(&self.s);
        loop { match sock::recv(h, &mut b, false) { Ok((0, _)) => return false, Ok((n, _)) => self.inp.extend_from_slice(&b[..n]), Err(11) => break, Err(4) => {} Err(_) => return false } }
        while !self.out.is_empty() { match sock::send(h, &self.out) { Ok(0) => return false, Ok(n) => { self.out.drain(..n); } Err(11) => break, Err(4) => {} Err(_) => return false } }
        true
    }
    /// Answers plain requests and turns one into a web socket.
    fn hello(&mut self) -> bool {
        let e = match self.inp.windows(4).position(|w| w == b"\r\n\r\n") { Some(e) => e, None => return self.inp.len() < 16384 };
        let q = String::from_utf8_lossy(&self.inp[..e]).into_owned();
        self.inp.drain(..e + 4);
        let get = |k: &str| q.lines().find_map(|l| { let (n, v) = l.split_once(':')?; if n.eq_ignore_ascii_case(k) { Some(v.trim().to_string()) } else { None } }).unwrap_or_default();
        let host = get("Host");
        // only pages of this very server may look at the screen
        let local = matches!(host.rsplit_once(':').map_or(host.as_str(), |x| x.0), "localhost" | "127.0.0.1" | "[::1]");
        if local && q.starts_with("GET /ws ") && get("Origin") == format!("http://{host}") {
            let k = b64(&sha1(format!("{}258EAFA5-E914-47DA-95CA-C5AB0DC85B11", get("Sec-WebSocket-Key")).as_bytes()));
            self.out.extend(format!("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {k}\r\n\r\n").bytes());
            self.up = true;
        } else {
            let (st, b) = if local && q.starts_with("GET / ") { ("200 OK", lang::page(include_str!("serve.html"))) } else { ("404 Not Found", String::new()) };
            self.out.extend(format!("HTTP/1.1 {st}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\n\r\n{b}", b.len()).bytes());
        }
        true
    }
    fn next(&mut self) -> Option<(u8, Vec<u8>)> {
        let b = &self.inp;
        if b.len() < 6 { return None; }
        let (n, h) = match b[1] & 127 { 126 => (u16::from_be_bytes([b[2], b[3]]) as usize, 4), 127 => return None, n => (n as usize, 2) };
        if b[1] & 128 == 0 || b.len() < h + 4 + n { return None; }
        let k: [u8; 4] = b[h..h + 4].try_into().unwrap();
        let r = (b[0] & 15, b[h + 4..h + 4 + n].iter().enumerate().map(|(i, x)| x ^ k[i % 4]).collect());
        self.inp.drain(..h + 4 + n);
        Some(r)
    }
}
impl Gift {
    fn new(data: &str, size: u64, name: &str) -> Option<Gift> {
        let n: String = name.chars().map(|c| if c < ' ' || "/\\:*?\"<>|".contains(c) { '_' } else { c }).collect();
        let n = n.trim().trim_start_matches('.').to_string();
        if n.is_empty() { return None; }
        let dir = format!("{data}/{}", if [".apk", ".xapk", ".apks", ".apkm"].iter().any(|x| n.to_lowercase().ends_with(x)) { "data/app" } else { "storage/emulated/0/Download" });
        let _ = std::fs::create_dir_all(&dir);
        let part = format!("{dir}/.{n}.part");
        Some(Gift { f: std::fs::File::create(&part).ok()?, part, dir, name: n, left: size })
    }
    /// All of it is there: give it its name. Returns that, and whether it is an app.
    fn done(self) -> Option<(String, bool)> {
        let Gift { f, part, dir, name, left } = self;
        drop(f);
        let app = dir.ends_with("/app");
        if left != 0 { let _ = std::fs::remove_file(part); return None; }
        let (a, z) = name.rsplit_once('.').map_or((name.clone(), String::new()), |x| (x.0.into(), format!(".{}", x.1)));
        let (mut n, mut k) = (name.clone(), 1);
        while !app && std::path::Path::new(&format!("{dir}/{n}")).exists() { n = format!("{a} ({k}){z}"); k += 1; }
        std::fs::rename(part, format!("{dir}/{n}")).ok()?;
        Some((n, app))
    }
}
fn key_transition(held: &mut Vec<i32>, held_elsewhere: bool, down: bool, key: i32) -> bool {
    if down {
        let repeated = held.contains(&key);
        if !repeated { held.push(key); }
        !held_elsewhere || repeated
    } else {
        let held_here = held.contains(&key);
        held.retain(|h| *h != key);
        held_here && !held_elsewhere
    }
}
impl Serve {
    pub fn new(port: u16) -> Result<Serve, String> { let l = TcpListener::bind((Ipv4Addr::UNSPECIFIED, port)).map_err(|e| format!("port {port}: {e}"))?; let _ = l.set_nonblocking(true); Ok(Serve { l, clients: vec![], data: String::new(), open: None }) }
    /// Descriptors for `resume`, which keep every viewer connected over the change to another app.
    pub fn keep(&self) -> Option<String> {
        let f = |s: Sock| { crate::os::inherit(s); s.to_string() };
        let mut s = f(raw(&self.l));
        for c in &self.clients { if c.up && c.out.is_empty() { s += &format!(",{},{}", f(raw(&c.s)), c.sound as i32); } }
        Some(s)
    }
    pub fn resume(s: &str) -> Option<Serve> {
        let mut v = s.split(',');
        unsafe {
            let l: TcpListener = back(v.next()?)?;
            let _ = l.set_nonblocking(true);
            crate::os::sock::alone(raw(&l));
            let mut clients = vec![];
            while let Some(fd) = v.next() {
                let sound = v.next()?;
                let stream: TcpStream = back(fd)?;
                crate::os::sock::alone(raw(&stream));
                let mut c = Client::new(stream, true);
                c.sound = sound == "1";
                clients.push(c);
            }
            Some(Serve { data: String::new(), open: None, l, clients })
        }
    }
    /// Sleep until something happens on a socket, at most `ns`.
    pub fn sleep(&self, ns: u64, more: Vec<(crate::os::sock::Sock, bool)>) {
        let mut l = more;
        l.push((raw(&self.l), false));
        l.extend(self.clients.iter().map(|c| (raw(&c.s), !c.out.is_empty())));
        crate::os::sock::wait(&l, ns);
    }
    pub fn tell(&mut self, s: &str) { for c in &mut self.clients { if c.up { c.send(1, s.as_bytes()); } } }
    /// Does somebody want to hear it? Browsers make no sound before the first click.
    pub fn listening(&self) -> bool { self.clients.iter().any(|c| c.up && c.sound) }
    /// 48 kHz stereo. Pictures start with their width, sound starts with 0.
    pub fn hear(&mut self, pcm: &[i16]) {
        for c in &mut self.clients {
            if c.up && c.sound && c.out.len() < 400_000 { let mut o = vec![0u8; 4]; o.extend(pcm.iter().flat_map(|v| v.to_le_bytes())); c.send(2, &o); c.flow(); }
        }
    }
    fn accept(&mut self) {
        while crate::os::sock::knock(raw(&self.l)) {
            let s = match self.l.accept() { Ok(x) => x.0, Err(_) => break };
            let mut n = Client::new(s, false);
            for _ in 0..200 { if !n.flow() { break; } if !n.up && !n.hello() { break; } if n.up || n.out.is_empty() && n.inp.is_empty() && { std::thread::sleep(std::time::Duration::from_millis(1)); false } { break; } }
            if n.up { self.clients.push(n); }
        }
    }
    fn key(clients: &mut [Client], m: &mut Machine, index: usize, down: bool, key: i32, shift: i32) {
        let held_elsewhere = clients.iter().enumerate().any(|(i, c)| i != index && c.held.contains(&key));
        if key_transition(&mut clients[index].held, held_elsewhere, down, key) { m.key(if down { 0 } else { 1 }, key, shift); }
    }
    /// Input in, pixels out.
    pub fn pump(&mut self, m: &mut Machine) {
        self.accept();
        let mut remove = vec![false; self.clients.len()];
        let mut keys = vec![];
        let mut expose = false;
        for (i, c) in self.clients.iter_mut().enumerate() {
            if std::mem::take(&mut c.new) { c.send(1, format!("fps {}", m.vm.ext.fw.pulse.rate).as_bytes()); c.send(1, format!("typing {}", m.vm.ext.fw.keymap.typing as i32).as_bytes()); expose = true; }
            let mut ok = c.flow();
            while let Some((op, d)) = c.next() {
                if op == 8 { ok = false; break; }
                if op == 2 {
                    if let Some(g) = &mut c.gift { if d.len() as u64 <= g.left && g.f.write_all(&d).is_ok() { g.left -= d.len() as u64; } }
                    c.send(1, b"more");
                    continue;
                }
                let s = String::from_utf8_lossy(&d).into_owned();
                let w: Vec<&str> = s.splitn(2, ' ').collect();
                let v: Vec<f32> = w.get(1).map_or(vec![], |x| x.split(' ').filter_map(|n| n.parse().ok()).collect());
                match (w[0], v.len()) {
                    ("file", _) => { let (n, name) = w.get(1).and_then(|x| x.split_once(' ')).unwrap_or(("", "")); c.gift = n.parse().ok().and_then(|n| Gift::new(&self.data, n, name)); }
                    ("done", _) => { let r = c.gift.take().and_then(|g| g.done()); match r { Some((n, true)) => self.open = Some(format!("/data/app/{n}")), r => { tinydroid_core::fw::sysui::toast(&mut m.vm, &r.map_or(tr!("The file can't be copied").into(), |x| tr!("Copied to Downloads: {0}", x.0)), 5000); } } }
                    ("ok", _) => c.busy = c.busy.saturating_sub(1),
                    ("sound", _) => c.sound = true,
                    ("turn", _) => m.turn(""),
                    ("meter", _) => m.tell("Ltinydroid/Prefs;", "meter(Ljava/lang/String;)V", ""),
                    ("fps", 1) => m.fps(v[0] as u32),
                    ("t", 3) => m.touch(v[0] as i32, v[1], v[2]),
                    ("w", 5) => m.wheel(v[0], v[1], v[2], v[3], v[4] != 0.),
                    ("k", 3) => keys.push((i, v[0] == 0., v[1] as i32, v[2] as i32)),
                    ("x", _) => m.text(w.get(1).unwrap_or(&"")),
                    ("c", _) => m.compose(w.get(1).unwrap_or(&"")),
                    _ => {}
                }
            }
            if c.stale && c.busy == 0 && c.out.is_empty() { c.stale = false; expose = true; }
            remove[i] = !ok;
        }
        for (i, down, key, shift) in keys { Self::key(&mut self.clients, m, i, down, key, shift); }
        let mut release = vec![];
        for (i, c) in self.clients.iter().enumerate().filter(|(i, _)| remove[*i]) {
            for &key in &c.held {
                if !self.clients.iter().enumerate().any(|(j, other)| !remove[j] && other.held.contains(&key)) { release.push(key); }
            }
            let _ = i;
        }
        release.sort_unstable();
        release.dedup();
        for key in release { m.key(1, key, 0); }
        self.clients = self.clients.drain(..).enumerate().filter_map(|(i, c)| (!remove[i]).then_some(c)).collect();
        if expose { m.expose(IRect::new(0, 0, i32::MAX >> 1, i32::MAX >> 1)); }
    }
    /// One picture on its way per viewer: slow viewers skip, they do not lag.
    pub fn ready(&self) -> bool { self.clients.iter().any(|c| c.up && c.busy == 0 && !c.new && !c.stale && c.out.is_empty()) }
    /// New lines, as runs of equal pixels and of others
    pub fn show(&mut self, screen: (i32, i32), all: &IRect, part: &IRect, px: &[u8], stride: usize) {
        if !self.ready() {
            for c in &mut self.clients { if c.up && !c.new { c.stale = true; } }
            return;
        }
        let w = part.w() as usize;
        let short = stride < w * 4;
        let mut o: Vec<u8> = Vec::with_capacity(64 << 10);
        if part.t == all.t { for v in [screen.0, screen.1, all.l, all.t, all.w(), all.h()] { o.extend((v as u16).to_le_bytes()); } }
        let mut row = vec![0u32; w];
        for l in px.chunks_exact(stride) {
            for (x, v) in row.iter_mut().enumerate() { *v = if short { tinydroid_core::gfx::paint::from565(l[x * 2] as u32 | (l[x * 2 + 1] as u32) << 8) } else { u32::from_le_bytes(l[x * 4..x * 4 + 4].try_into().unwrap()) | 0xff00_0000 }; }
            let mut i = 0;
            while i < row.len() {
                let run = |i: usize| row[i..].iter().take_while(|v| **v == row[i]).count();
                let k = run(i);
                if k >= 3 { o.extend((k as u32).to_le_bytes()); o.extend(row[i].to_le_bytes()); i += k; continue; }
                let a = i;
                while i < row.len() && i - a < 0xffff { let k = run(i); if k >= 3 { break; } i += k; }
                o.extend((0x8000_0000 | (i - a) as u32).to_le_bytes());
                for v in &row[a..i] { o.extend(v.to_le_bytes()); }
            }
        }

        for c in &mut self.clients {
            if c.up && c.busy == 0 && !c.new && !c.stale && c.out.is_empty() {
                c.piece(if part.t == all.t { 2 } else { 0 }, &o, part.b == all.b);
                if part.b == all.b { c.busy += 1; }
                c.flow();
            } else if c.up && !c.new {
                c.stale = true;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    fn viewer_pair() -> (Client, TcpStream) {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let viewer = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (server, _) = listener.accept().unwrap();
        let mut client = Client::new(server, true);
        client.new = false;
        (client, viewer)
    }

    fn read_frame(stream: &mut TcpStream) -> Vec<u8> {
        let mut header = [0; 2];
        stream.read_exact(&mut header).unwrap();
        let len = (header[1] & 127) as usize;
        assert!(len < 126);
        let mut frame = header.to_vec();
        let mut data = vec![0; len];
        stream.read_exact(&mut data).unwrap();
        frame.extend(data);
        frame
    }

    fn connect_viewer(addr: SocketAddr) -> TcpStream {
        let mut viewer = TcpStream::connect(addr).unwrap();
        viewer.set_read_timeout(Some(std::time::Duration::from_secs(2))).unwrap();
        let host = format!("localhost:{}", addr.port());
        write!(
            viewer,
            "GET /ws HTTP/1.1\r\nHost: {host}\r\nOrigin: http://{host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: SGVsbG9Xb3JsZDEyMzQ1Ng==\r\nSec-WebSocket-Version: 13\r\n\r\n"
        )
        .unwrap();
        viewer
    }

    fn read_headers(stream: &mut TcpStream) -> String {
        let mut bytes = vec![];
        let mut byte = [0];
        while !bytes.ends_with(b"\r\n\r\n") {
            stream.read_exact(&mut byte).unwrap();
            bytes.push(byte[0]);
        }
        String::from_utf8(bytes).unwrap()
    }

    #[test]
    fn accepts_multiple_websocket_viewers() {
        let mut serve = Serve::new(0).unwrap();
        let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, serve.l.local_addr().unwrap().port()));
        let mut first = connect_viewer(addr);
        let mut second = connect_viewer(addr);

        serve.accept();
        assert_eq!(serve.clients.len(), 2);
        for c in &mut serve.clients { assert!(c.flow()); }
        assert!(read_headers(&mut first).starts_with("HTTP/1.1 101"));
        assert!(read_headers(&mut second).starts_with("HTTP/1.1 101"));
    }

    #[test]
    fn shared_key_is_released_only_after_every_viewer_releases_it() {
        let mut first = vec![];
        let mut second = vec![];

        assert!(key_transition(&mut first, false, true, 29));
        assert!(!key_transition(&mut second, true, true, 29));
        assert!(!key_transition(&mut first, true, false, 29));
        assert!(key_transition(&mut second, false, false, 29));
    }

    #[test]
    fn sends_screen_updates_to_all_viewers() {
        let (first, mut first_viewer) = viewer_pair();
        let (second, mut second_viewer) = viewer_pair();
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let mut serve = Serve {
            l: listener,
            clients: vec![first, second],
            data: String::new(),
            open: None,
        };
        let screen = IRect::new(0, 0, 1, 1);
        serve.show((1, 1), &screen, &screen, &[0, 0, 0, 255], 4);

        assert_eq!(read_frame(&mut first_viewer), read_frame(&mut second_viewer));
    }
}

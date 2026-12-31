'use strict';
// State is keyed by adb serial, because transport ids change when a phone reconnects.
const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const solo = new URLSearchParams(location.search).get('focus');

function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k === 'class') el.className = v;
    else if (k === 'data') Object.assign(el.dataset, v);
    else if (k in el) el[k] = v;
    else el.setAttribute(k, v);
  }
  el.append(...children.flat().filter(c => c !== null && c !== undefined && c !== false));
  return el;
}

// ── Saved state ──
const PREFS = 'adb-monitor-prefs';
const readPrefs = () => { try { return JSON.parse(localStorage.getItem(PREFS)) || {}; } catch { return {}; } };
let prefs = readPrefs();
function savePrefs(change) {
  prefs = { ...readPrefs(), ...change };
  try { localStorage.setItem(PREFS, JSON.stringify(prefs)); } catch { toast('This browser does not let the page save its settings', true); }
}
const DEFAULT_GROUPS = [{ id: 'box-a', name: 'Box A', color: '#3b82f6' }, { id: 'box-b', name: 'Box B', color: '#f59e42' }];
const COLORS = ['#3b82f6', '#f59e42', '#8b5cf6', '#ec4899', '#06b6d4', '#84cc16', '#ef4444'];
const groups = () => prefs.groups || DEFAULT_GROUPS;
const groupOf = serial => { const g = (prefs.assign || {})[serial]; return groups().some(x => x.id === g) ? g : 'ungrouped'; };
/** A group has room for a hundred phones, those that are off included. Ungrouped has no limit. */
const GROUP_MAX = 100;
const groupSize = id => new Set([...devices.map(d => d.serial), ...vpns.keys()].filter(s => groupOf(s) === id)).size;
/** Why so many more phones do not fit into a group, or nothing */
function noRoom(id, more) {
  const has = groupSize(id), name = groups().find(g => g.id === id)?.name;
  if (!name || !more || has + more <= GROUP_MAX) return '';
  return has >= GROUP_MAX ? `${name} is full: it has ${has} of ${GROUP_MAX} phones.` : `${name} has ${has} of ${GROUP_MAX} phones. Only ${GROUP_MAX - has} more fit, not ${more}.`;
}
/** Pause between two pictures of a tile, 0 for every one that the phone draws. (`tileMs` is from before tiles were live.) */
const wallMs = () => prefs.wall ?? (prefs.tileMs > 500 ? prefs.tileMs : 0);

let devices = [];
let selected = new Set(prefs.selected || []);
let focusS = null;
let syncOn = !!prefs.sync;
let smallOn = !!prefs.small;
let recording = null;
const frames = new Map();   // serial → { w, h, url }, without url when the picture is on a canvas
const canvases = new Map(); // serial → the live screen of a Tinydroid
const streaming = new Set();
const resting = new Set();  // phones whose picture is switched off
let tilesKey = '', miniKey = '', groupsKey = '';

// ── Server ──
async function api(path, opts = {}) {
  if (opts.json !== undefined) opts = { ...opts, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(opts.json) };
  let r;
  try { r = await fetch(path, opts); } catch (e) { throw e.name === 'AbortError' ? e : new Error('The monitor server does not answer'); }
  const type = r.headers.get('content-type') || '';
  if (!r.ok) {
    let message = r.statusText;
    try { message = type.includes('json') ? (await r.json()).error || message : (await r.text()) || message; } catch {}
    throw new Error(message);
  }
  return type.includes('json') ? r.json() : r.text();
}
const post = (path, json) => api(path, json === undefined ? { method: 'POST' } : { json });
const dev = s => devices.find(d => d.serial === s);
const isOn = s => dev(s)?.state === 'device';
/** What the page calls a phone. The server knows Tinydroids by their real model. */
const nameOf = d => d.model === 'Tinydroid' ? 'Droid' : d.model;
/** tinydroid-7, the name of a container, as the page says it: Droid #7 */
const droid = name => name.replace(/^tinydroid-?/, 'Droid #').replace(/ #$/, '');
const isTiny = s => dev(s)?.model === 'Tinydroid';
/** A Tinydroid has the number of its container: tinydroid-7 is #07. Other phones keep the number that they got first. */
const num = s => String((prefs.numbers || {})[s] || 0).padStart(2, '0');
const tinyNumber = s => { const p = +(/^127\.0\.0\.1:(\d+)$/.exec(s)?.[1] || 0); return p === 15555 ? 1 : p > 15556 && p <= 22555 ? p - 15555 : 0; };
function giveNumbers() {
  const before = readPrefs().numbers || {}, known = { ...before };
  for (const s of [...Object.keys(known), ...devices.map(d => d.serial), ...vpns.keys()]) if (tinyNumber(s)) known[s] = tinyNumber(s);
  const taken = new Set(Object.entries(known).filter(([s]) => tinyNumber(s)).map(([, n]) => n));
  // adb lists phones by address; its transport ids say who came first
  const others = [...new Set([...Object.keys(known), ...[...devices].sort((a, b) => (a.transport || 0) - (b.transport || 0)).map(d => d.serial), ...vpns.keys()])].filter(s => !tinyNumber(s));
  for (const s of others) if (!known[s] || taken.has(known[s])) known[s] = 1 + Math.max(0, ...Object.values(known));
  if (Object.keys(known).some(s => known[s] !== before[s])) savePrefs({ numbers: known }); else prefs.numbers = known;
  devices.sort((a, b) => known[a.serial] - known[b.serial]);
}
/** The number that the server gives to the next Tinydroid: the first that is free. Those with a shared VPN are in blocks of 25. */
function nextNumber(shared) {
  const used = new Set([...vpns.keys()].map(tinyNumber)), block = n => n - (n - 1) % 25, blocks = new Set([...vpns.values()].filter(v => v.share).map(v => block(tinyNumber(v.serial))));
  if (!shared) { let n = 1; while (used.has(n) || blocks.has(block(n))) n++; return n; }
  for (const b of [...blocks].sort((x, y) => x - y)) for (let n = b; n < b + 25; n++) if (!used.has(n)) return n;
  let b = 1; while ([...used].some(n => n && block(n) === b)) b += 25;
  return b;
}
/** A Tinydroid that was deleted gives its number back. */
function dropNumbers() {
  const all = readPrefs().numbers || {}, left = Object.fromEntries(Object.entries(all).filter(([s]) => !/^127\.0\.0\.1:(5555|1[5-9]\d{3}|2[01]\d{3}|22[0-4]\d\d|225[0-5]\d)$/.test(s) || vpns.has(s) || dev(s)));
  if (Object.keys(left).length < Object.keys(all).length) savePrefs({ numbers: left });
}
const label = s => `#${num(s)} ${dev(s) ? nameOf(dev(s)) : s}`;
function url(s, action) {
  const d = dev(s);
  if (!d || d.state !== 'device') throw new Error('Not connected');
  return `/devices/${d.transport}/${action}`;
}
const act = async (s, action, json) => post(url(s, action), json);
async function sh(s, command) {
  const r = await act(s, 'shell', { command });
  if (!r.ok) throw new Error(r.output.trim() || 'The command failed');
  return r.output;
}
const q = text => `'${String(text).replaceAll("'", "'\\''")}'`;

// ── Messages ──
function toast(text, bad = false) {
  const el = h('div', { class: 'toast' + (bad ? ' err' : '') }, text);
  $('toasts').append(el);
  while ($('toasts').children.length > 5) $('toasts').firstChild.remove();
  setTimeout(() => el.remove(), bad ? 9000 : 3500);
}
/** Does something on many phones at once and says how it went on each that failed. */
async function runAll(what, serials, fn, quiet = false) {
  const done = await Promise.allSettled(serials.map(async s => fn(s)));
  const bad = done.map((r, i) => r.status === 'rejected' ? `${label(serials[i])}: ${r.reason.message}` : '').filter(Boolean);
  if (bad.length) toast(`${what} failed on ${bad.length} of ${serials.length}\n${bad.join('\n')}`, true);
  else if (!quiet) toast(`${what}: ${serials.length} ${serials.length === 1 ? 'phone' : 'phones'} done`);
  return bad.length === 0;
}
const chosen = () => devices.filter(d => selected.has(d.serial) && d.state === 'device').map(d => d.serial);
/** Runs on the selected phones, or explains that none is selected. */
function withSel(fn) {
  const list = chosen();
  if (!list.length) return toast('Select one or more online phones first', true);
  return fn(list);
}

// ── Dialogs ──
function dialog(title, body, { wide = false, onclose } = {}) {
  const before = document.activeElement;
  const close = () => { if (!overlay.isConnected) return; overlay.remove(); onclose?.(); before?.focus?.(); };
  const overlay = h('div', { class: 'dlg-overlay', onclick: e => { if (e.target === overlay) close(); } },
    h('div', { class: 'dlg' + (wide ? ' dlg-wide' : ''), role: 'dialog', 'aria-label': title },
      h('div', { class: 'dlg-head' }, h('h3', {}, title), h('button', { class: 'dlg-x', title: 'Close', onclick: close }, '×')),
      h('div', { class: 'dlg-body' }, body)));
  overlay.close = close;
  document.body.append(overlay);
  overlay.querySelector('.dlg-body input, .dlg-body textarea, .dlg-body button')?.focus();
  return overlay;
}
const btn = (text, onclick, cls = 'btn-cancel') => h('button', { class: 'btn ' + cls, onclick }, text);
function ask(title, message, yes) {
  return new Promise(resolve => {
    let answer = false;
    const d = dialog(title, [h('p', { style: 'white-space:pre-line' }, message),
      h('div', { class: 'dlg-actions' }, btn('Cancel', () => d.close()), btn(yes, () => { answer = true; d.close(); }, 'btn-danger'))],
    { onclose: () => resolve(answer) });
  });
}
function askText(title, { value = '', placeholder = '', yes = 'OK' } = {}) {
  return new Promise(resolve => {
    let answer = null;
    const input = h('input', { class: 'dlg-input', value, placeholder, 'aria-label': title });
    const ok = () => { answer = input.value.trim() || null; d.close(); };
    input.onkeydown = e => { if (e.key === 'Enter') ok(); };
    const d = dialog(title, [input, h('div', { class: 'dlg-actions' }, btn('Cancel', () => d.close()), btn(yes, ok, 'btn-primary'))], { onclose: () => resolve(answer) });
    input.select();
  });
}
function pickFiles({ folder = false, accept = '', multiple = true } = {}) {
  return new Promise(resolve => {
    const input = h('input', { type: 'file', multiple, accept });
    if (folder) input.webkitdirectory = true;
    input.onchange = () => resolve([...input.files]);
    input.oncancel = () => resolve([]);
    input.click();
  });
}
function save(name, blob) {
  const href = URL.createObjectURL(blob);
  h('a', { href, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(href), 10000);
}
const who = list => h('div', { class: 'muted' }, `${list.length} ${list.length === 1 ? 'phone' : 'phones'}: ${list.map(label).join(', ')}`);
function phoneSelect(value, onchange) {
  const sel = h('select', { class: 'app-sel', 'aria-label': 'Phone', onchange: () => onchange(sel.value) },
    devices.filter(d => d.state === 'device').map(d => h('option', { value: d.serial }, label(d.serial))));
  if (value) sel.value = value;
  return sel;
}
const firstPhone = () => focusS || chosen()[0] || devices.find(d => d.state === 'device')?.serial;

// ── Devices ──
let devicesKnown = false;
async function refreshDevices() {
  let up = true;
  const before = devices;
  try { devices = await api('/devices'); devicesKnown = true; } catch { devices = []; up = false; }
  // a phone that gets another network is away for a moment, but its tile stays
  if (up) before.forEach((d, i) => { if (busy(d.serial) && !dev(d.serial)) devices.splice(i, 0, { ...d, state: 'changing' }); });
  giveNumbers();
  $('headerDot').style.background = up ? '' : 'var(--danger)';
  render();
  if (!up) $('headerStatus').textContent = 'Monitor server is not running';
}
/** The online phones that are shown: those of the open group that match the search. Select all and Invert are about these only. */
const shown = () => devices.filter(d => d.state === 'device' && visible(d)).map(d => d.serial);
/** Are exactly these selected? Then there is nothing left to select. */
const allSelected = () => { const on = shown(); return on.length > 0 && chosen().length === on.length && on.every(s => selected.has(s)); };
function render() {
  const on = devices.filter(d => d.state === 'device');
  $('gcAll').textContent = $('tbCount').textContent = devices.length;
  $('headerStatus').textContent = `${on.length}/${devices.length} online`;
  $('selCount').textContent = devices.filter(d => selected.has(d.serial)).length + ' selected';
  $('selectAll').hidden = allSelected();
  $('clearSel').hidden = !devices.some(d => selected.has(d.serial));
  renderGroups(); renderMini(); renderTurns(); renderTiles(); updateSync(); startStreams();
}
/** What a right click on a number offers: for all selected phones if it is one of them, otherwise for this one */
function phoneMenu(s, e, el) {
  const box = el.getBoundingClientRect(), all = selected.has(s) ? chosen() : [], many = all.length > 1 && all.includes(s), list = many ? all : [s];
  const off = many || isOn(s) ? '' : 'This phone is not online', tiny = list.filter(x => vpns.has(x)), names = () => tiny.map(x => vpns.get(x)?.name).filter(Boolean);
  const noVpn = off || (tiny.length ? '' : 'Only Droids have a VPN here'), own = tiny.filter(x => vpns.get(x).country && !vpns.get(x).share);
  openMenu(e.clientX || box.left, e.clientY || box.bottom, [
    many ? `${list.length} selected phones` : label(s),
    !many && ['Open', () => openFocus(s), off],
    ['Home', () => runAll('Home', list, x => key(x, 'home')), off],
    ['Restart…', () => powerAction(list, 'reboot'), off],
    ['Use VPN…', () => vpnDialog(tiny.includes(s) ? s : tiny[0], tiny), noVpn || (tiny.every(busy) ? 'The network is changing' : '')],
    own.length > 0 && ['Switch VPN off', () => setVpn(own, 'none'), off, 'The phone restarts'],
    ['Agent…', () => agentDialog(list), off],
    ['Move to group ›', () => moveMenu(list, e.clientX || box.left, e.clientY || box.bottom, el)],
    ['Install APK…', () => installApk(list), off],
    ['Screenshot', () => screenshots(list), off],
    ['Switch off…', () => powerAction(list, 'off'), off],
    tiny.length > 0 && ['Delete…', () => deletePhones(names()), '', '', 'danger'],
  ].filter(Boolean), el);
}
/** The last number that was clicked without Shift, what was selected then, and what is since the last click */
let pickFrom = null, pickBase = null, pickLast = null;
/** With Shift: everything from the last click up to here gets what that click did, selected or not. A second Shift click changes the end. */
function pickNumber(s, block) {
  const list = inGrid(), a = list.findIndex(d => d.serial === pickFrom), b = list.findIndex(d => d.serial === s);
  if (!block || a < 0) { toggleSel(s); pickFrom = s; pickBase = pickLast = selected; return; }
  if (selected !== pickLast) pickBase = selected; // changed somewhere else meanwhile
  const add = pickBase.has(pickFrom), next = new Set(pickBase);
  for (const d of list.slice(Math.min(a, b), Math.max(a, b) + 1)) if (!add) next.delete(d.serial); else if (d.state === 'device') next.add(d.serial);
  setSel(next);
  pickLast = selected;
}
/** The numbers under the group that is open: only its phones, or all */
const openGroup = () => prefs.group === 'ungrouped' || groups().some(g => g.id === prefs.group) ? prefs.group : 'all';
const inGrid = () => { const g = openGroup(); return g === 'all' ? devices : devices.filter(d => groupOf(d.serial) === g); };
const grid = $('miniGrid');
function renderMini() {
  const id = openGroup(), list = inGrid(), at = document.querySelector(`.group-item[data-group="${id}"]`);
  if (at && at.nextElementSibling !== grid) at.after(grid);
  const off = id === 'all' || list.length ? 0 : groupSize(id), key = JSON.stringify([id, off, list, [...selected], focusS]);
  if (key === miniKey) return;
  miniKey = key;
  grid.classList.toggle('empty', !list.length);
  if (!list.length) return grid.replaceChildren(id === 'all' ? '' : off ? `${off} ${off === 1 ? 'phone is' : 'phones are'} off` : 'No phones in this group');
  const reuse = grid.children.length === list.length;
  if (!reuse) grid.replaceChildren(...list.map(() => h('div')));
  list.forEach((d, i) => {
    const el = grid.children[i];
    el.className = 'dev-num ' + (d.state !== 'device' ? 'offline' : selected.has(d.serial) ? 'selected' : 'online') + (focusS === d.serial ? ' focused' : '');
    el.textContent = num(d.serial);
    el.title = d.serial;
    el.onclick = e => pickNumber(d.serial, e.shiftKey);
    el.ondblclick = e => { if (!e.shiftKey) openFocus(d.serial); };
    el.oncontextmenu = e => { e.preventDefault(); phoneMenu(d.serial, e, el); };
    // otherwise Shift marks the text
    el.onmousedown = e => { if (e.shiftKey) e.preventDefault(); };
  });
}

// ── Groups ──
const NS = 'http://www.w3.org/2000/svg';
function boxIcon(color) {
  const svg = document.createElementNS(NS, 'svg');
  for (const [k, v] of Object.entries({ width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none' })) svg.setAttribute(k, v);
  svg.innerHTML = `<path d="M3 4h10v9H3z" stroke="${color}" stroke-width="1.5" stroke-linejoin="round"/><path d="M5 4V3h6v1" stroke="${color}" stroke-width="1.5"/>`;
  return svg;
}
/** Asks for a name and gives back the id of the new group, or nothing */
async function newGroup() {
  const name = await askText('New group', { placeholder: 'Box C', yes: 'Add' });
  if (!name) return;
  if (groups().some(g => g.name.toLowerCase() === name.trim().toLowerCase())) return void toast(`There is a group ${name} already`, true);
  const id = 'g' + Date.now();
  savePrefs({ groups: [...groups(), { id, name, color: COLORS[groups().length % COLORS.length] }] });
  render();
  return id;
}
/** Moves phones to a group if there is room for all of them. */
function moveTo(list, id) {
  const why = noRoom(id, list.filter(x => groupOf(x) !== id).length);
  if (why) return toast(why + ' Nothing was moved.', true);
  savePrefs({ assign: { ...readPrefs().assign, ...Object.fromEntries(list.map(x => [x, id])) } });
  render();
  return true;
}
/** Second page of the menu of a phone: the groups */
function moveMenu(list, x, y, el) {
  const said = id => { if (moveTo(list, id)) toast(`${list.length === 1 ? label(list[0]) : list.length + ' phones'} → ${groups().find(g => g.id === id)?.name || 'Ungrouped'}`); };
  openMenu(x, y, [`Move ${list.length === 1 ? label(list[0]) : list.length + ' phones'} to`,
    ...[...groups(), { id: 'ungrouped', name: 'Ungrouped' }].map(g => {
      const more = list.filter(s => groupOf(s) !== g.id).length;
      return [g.id === 'ungrouped' ? g.name : `${g.name} (${groupSize(g.id)}/${GROUP_MAX})`, () => said(g.id), more ? noRoom(g.id, more) : list.length === 1 ? 'It is in this group' : 'They are in this group'];
    }),
    ['+ New group…', async () => { const id = await newGroup(); if (id) said(id); }, list.length > GROUP_MAX ? `A group has room for ${GROUP_MAX} phones` : '']], el);
}
async function renameGroup(id) {
  const old = groups().find(g => g.id === id)?.name, name = await askText('Rename group', { value: old, yes: 'Rename' });
  if (!name || name === old) return;
  if (groups().some(g => g.id !== id && g.name.toLowerCase() === name.trim().toLowerCase())) return toast(`There is a group ${name} already`, true);
  savePrefs({ groups: groups().map(x => x.id === id ? { ...x, name } : x) });
  render();
}
function deleteGroup(id) {
  savePrefs({ groups: groups().filter(x => x.id !== id), ...(prefs.group === id ? { group: 'all' } : {}) });
  render();
}
/** What a right click on a group offers */
function groupMenu(el, e) {
  const id = el.dataset.group, own = groups().some(g => g.id === id), inside = s => id === 'all' || groupOf(s) === id;
  const on = devices.filter(d => d.state === 'device' && inside(d.serial)).map(d => d.serial), box = el.getBoundingClientRect();
  // the menu key of the keyboard has no place
  openMenu(e.clientX || box.left + 30, e.clientY || box.bottom, [
    ['Add Droid', () => addTinyDialog(own ? id : 'ungrouped'), own && groupSize(id) >= GROUP_MAX ? 'The group is full' : ''],
    [`Select its phones (${on.length})`, () => setSel(new Set(on)), on.length ? '' : 'No phone of it is online'],
    own && ['Rename', () => renameGroup(id)],
    own && ['Delete group', () => deleteGroup(id), '', 'Its phones stay and become ungrouped'],
  ].filter(Boolean), el);
}
let closeMenu = () => {};
/** items: a heading, or [text, what it does, why it cannot be used just now, more about it, class] */
function openMenu(x, y, items, from) {
  closeMenu();
  const menu = h('div', { class: 'menu', role: 'menu' }, items.map(i => typeof i === 'string' ? h('div', { class: 'menu-head' }, i) : i).map(i => !Array.isArray(i) ? i : (([text, fn, off, title, cls]) => h('button', { role: 'menuitem', class: cls || '', disabled: !!off, title: off || title || '', onclick: () => { closeMenu(); fn(); } }, text))(i)));
  const outside = e => { if (!menu.contains(e.target)) closeMenu(); }, stop = new AbortController(), all = { signal: stop.signal, capture: true };
  closeMenu = () => { stop.abort(); menu.remove(); closeMenu = () => {}; };
  menu.onkeydown = e => {
    e.stopPropagation();
    const l = [...menu.querySelectorAll('button:not(:disabled)')], i = l.indexOf(document.activeElement);
    if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); closeMenu(); from?.isConnected && from.focus(); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); l.at((i + (e.key === 'ArrowDown' ? 1 : -1)) % l.length)?.focus(); }
  };
  menu.oncontextmenu = e => e.preventDefault();
  document.body.append(menu);
  menu.style.left = Math.max(4, Math.min(x, innerWidth - menu.offsetWidth - 4)) + 'px';
  menu.style.top = Math.max(4, Math.min(y, innerHeight - menu.offsetHeight - 4)) + 'px';
  document.addEventListener('pointerdown', outside, all);
  document.addEventListener('wheel', outside, all);
  addEventListener('blur', () => closeMenu(), { signal: stop.signal });
  addEventListener('resize', () => closeMenu(), { signal: stop.signal });
  menu.querySelector('button:not(:disabled)')?.focus();
}
function renderGroups() {
  const key = JSON.stringify([groups(), prefs.assign, prefs.group, devices.map(d => d.serial), [...vpns.keys()]]);
  if (key === groupsKey) return;
  groupsKey = key;
  const count = groupSize;
  const row = g => {
    const el = h('div', { class: 'group-item', data: { group: g.id }, tabIndex: 0 }, boxIcon(g.color || 'currentColor'), g.name,
      h('span', { class: 'group-count' + (g.id !== 'ungrouped' && count(g.id) >= GROUP_MAX ? ' bad' : '') }, g.id === 'ungrouped' ? String(count(g.id)) : `${count(g.id)}/${GROUP_MAX}`));
    if (g.id !== 'ungrouped') {
      el.title = 'Click to see its phones, right-click for more';
      el.ondblclick = () => renameGroup(g.id);
      el.append(h('button', { class: 'group-del', title: 'Delete group', onclick: e => {
        e.stopPropagation();
        deleteGroup(g.id);
      } }, '×'));
    }
    el.ondragover = e => { e.preventDefault(); el.classList.add('drop'); };
    el.ondragleave = () => el.classList.remove('drop');
    el.ondrop = e => {
      e.preventDefault(); el.classList.remove('drop');
      const s = e.dataTransfer.getData('text/plain');
      if (!dev(s)) return;
      const moved = selected.has(s) ? devices.filter(d => selected.has(d.serial)).map(d => d.serial) : [s];
      moveTo(moved, g.id);
    };
    return el;
  };
  $('groupList').replaceChildren(row({ id: 'ungrouped', name: 'Ungrouped' }), ...groups().map(row),
    h('button', { class: 'group-item group-add', onclick: async () => {
      await newGroup();
    } }, '+ New group'));
  document.querySelectorAll('.group-item[data-group]').forEach(el => {
    el.classList.toggle('active', el.dataset.group === (prefs.group || 'all'));
    el.onclick = () => { savePrefs({ group: el.dataset.group }); render(); };
    el.onkeydown = e => { if (e.key === 'Enter') el.click(); };
    el.oncontextmenu = e => { e.preventDefault(); groupMenu(el, e); };
  });
}

// ── Tiles ──
function visible(d) {
  const group = prefs.group || 'all';
  if (group !== 'all' && groupOf(d.serial) !== group) return false;
  const text = [d.model, nameOf(d) + ' #' + +num(d.serial), d.serial, num(d.serial), groups().find(g => g.id === groupOf(d.serial))?.name || 'Ungrouped'].join(' ').toLowerCase();
  return [$('searchInput').value, $('filterInput').value].every(x => text.includes(x.trim().toLowerCase()));
}
function renderTiles() {
  const shown = devices.filter(visible);
  const key = JSON.stringify([shown, devices.length, [...resting], smallOn]);
  const box = $('deviceTiles');
  if (key !== tilesKey) {
    tilesKey = key;
    box.replaceChildren(...shown.map(tile));
    if (!shown.length) box.append(h('p', { class: 'muted' }, devices.length ? 'No phone matches this group and filter.' : 'No phones yet. Use Connect in the sidebar.'));
  }
  box.querySelectorAll('.tile').forEach(t => t.classList.toggle('selected', selected.has(t.dataset.serial)));
}
function tile(d) {
  const s = d.serial, on = d.state === 'device', frame = frames.get(s);
  const img = h('img', { alt: '', hidden: !frame, draggable: false });
  if (frame?.url) img.src = frame.url;
  const live = h('canvas', { hidden: true });
  if (canvases.has(s)) paint(live, canvases.get(s));
  const screen = h('div', { class: 'tile-screen' }, on
    ? [img, h('span', { class: 'screen-date' }, frame ? '' : 'Connecting…'), live, resting.has(s) && h('div', { class: 'rest' }, 'Screen off')]
    : [h('span', { class: 'screen-time' }, '--:--'), h('span', { class: 'screen-date' }, d.state === 'unauthorized' ? 'Allow USB debugging on the phone' : 'Offline')]);
  const head = h('div', { class: 'tile-header' }, h('span', { class: 'tile-num' }, num(s)), h('span', { class: 'tile-name', title: `${vpns.get(s)?.name || d.model}, ${s}` }, `${nameOf(d)} #${+num(s)}`), d.viewer > 0 && vpnButton(s), agentButton(s), h('span', { class: 'tile-status' + (on ? '' : ' offline') }));
  if (d.viewer) screen.append(vpnWait(s));
  const el = h('div', { class: 'tile', data: { serial: s }, draggable: !smallOn }, head, screen);
  el.ondragstart = e => { e.dataTransfer.setData('text/plain', s); e.dataTransfer.effectAllowed = 'move'; };
  if (smallOn && on) { head.onclick = () => toggleSel(s); touchable(img, () => s); }
  else { el.onclick = () => toggleSel(s); el.ondblclick = () => openFocus(s); }
  head.title = 'Double-click for the agent of this phone';
  head.ondblclick = e => { e.stopPropagation(); agentOptions(s); };
  return el;
}

// ── VPN ──
const vpns = new Map();     // serial → what the server says about the network of the phone
const moving = new Map();   // serial → { to, since }, for as long as this page waits for a change
let vpnCountries = [];
const busy = s => moving.has(s) || !!vpns.get(s)?.to;
const region = new Intl.DisplayNames(['en'], { type: 'region' });
const countryName = c => c === 'none' ? 'no VPN' : region.of(c.toUpperCase());
const flag = c => String.fromCodePoint(...[...c.toUpperCase()].map(x => 0x1f1a5 + x.charCodeAt(0)));
const VPN_LOGO = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.6 2.2h10.8c1.3 0 2.1 1.4 1.4 2.5l-5.3 8.6c-.7 1.1-2.3 1.1-3 0L1.2 4.7C.5 3.6 1.3 2.2 2.6 2.2z" fill="url(#vpnG)"/><path d="M4.4 4.7h7.2L8 10.6z" fill="#fff" fill-opacity=".9"/></svg>';
async function refreshVpn() {
  try {
    const r = await api('/vpn');
    vpnCountries = r.countries;
    vpns.clear();
    r.phones.forEach(p => vpns.set(p.serial, p));
    dropNumbers();
    giveNumbers();
    adoptPhones();
    connectLeft();
    renderTurns();
  } catch {}
  drawVpn();
}
function dressVpn(el, s) {
  const v = vpns.get(s), c = v?.country || '';
  const key = [c, v?.up, v?.ip].join();
  if (el.dataset.key !== key) { el.dataset.key = key; if (c) el.replaceChildren(h('span', { class: 'flag' }, flag(c)), ...(v.ip ? [h('span', { class: 'ip' }, v.ip)] : [])); else el.innerHTML = VPN_LOGO; }
  el.classList.toggle('none', !c);
  el.classList.toggle('down', !!c && !v.up);
  el.title = c ? `Proton VPN: ${countryName(c)}${v.up ? '' : ', no connection at the moment'}${v.ip ? `, ${v.ip}` : ''}. Click to change.` : 'No VPN. Click to choose a country.';
  el.setAttribute('aria-label', el.title);
}
function dressWait(el, s) {
  const m = moving.get(s), v = vpns.get(s), to = m?.to || v?.to;
  el.hidden = !to;
  if (!to) { el.replaceChildren(); return; }
  if (!el.children.length) el.append(h('i'), h('b'), h('span'));
  el.children[1].textContent = to === 'on' ? 'Switching on' : to === 'off' ? 'Switching off' : to === 'none' ? 'Switching the VPN off' : `${flag(to)} ${countryName(to)}`;
  el.children[2].textContent = (v?.step || (m ? m.step || 'Preparing' : '')) + '…' + (m ? ` ${Math.round((Date.now() - m.since) / 1000)} s` : '');
}
function vpnButton(s) {
  const el = h('button', { class: 'vpn', data: { vpn: s }, onclick: e => { e.stopPropagation(); vpnDialog(s); }, ondblclick: e => e.stopPropagation() });
  dressVpn(el, s);
  return el;
}
function vpnWait(s) {
  const el = h('div', { class: 'vpn-wait', role: 'status', data: { wait: s }, onclick: e => e.stopPropagation(), ondblclick: e => e.stopPropagation() });
  dressWait(el, s);
  return el;
}
function drawVpn() {
  document.querySelectorAll('[data-vpn]').forEach(el => dressVpn(el, el.dataset.vpn));
  document.querySelectorAll('[data-wait]').forEach(el => dressWait(el, el.dataset.wait));
  if (focusS) { dressVpn($('fVpn'), focusS); dressWait($('fWait'), focusS); }
}
/** Gives a phone the network of a country, or its own again ("none"), and waits until it is there. */
async function changeVpn(s, to) {
  const v = vpns.get(s);
  if (!v) throw new Error('This phone has no container that the monitor knows');
  if (busy(s)) throw new Error('Its network is changing already');
  moving.set(s, { to, since: Date.now() });
  drawVpn();
  try {
    let r, why;
    try { r = await post(`/vpn/${v.name}`, { country: to }); } catch (e) { why = e; }
    moving.get(s).step = 'Waiting for the phone';
    await refreshVpn();
    await reconnect(s);
    if (why) throw why;
    return r;
  } finally { moving.delete(s); await refreshVpn(); refreshDevices(); }
}
const vpnLine = s => Math.floor((+vpns.get(s).name.replace('tinydroid-', '') - 101) / 25);
/** Gives phones the VPN of a country, or none, four at a time. `again` is for another address in the same country. */
async function setVpn(list, to, again = false) {
  const lines = new Set(), todo = [];
  for (const x of list) {
    const v = vpns.get(x);
    if (!v || busy(x)) continue;
    // phones that share a connection change together
    if (v.share) { if (to === 'none') continue; const line = vpnLine(x); if (lines.has(line)) continue; lines.add(line); }
    if (!again && (v.country || 'none') === to && (to === 'none' || v.up)) continue;
    todo.push(x);
  }
  if (!todo.length) return toast('Nothing to change: it is like this already');
  const fresh = to === 'none' ? 0 : todo.filter(x => !vpns.get(x).country).length;
  if (fresh > 10 && !await ask(`${fresh} new VPN connections?`, `Each of these phones gets a connection of its own. Your Proton plan allows only so many at the same time, and those above that do not connect; they stay as they are now.\n\nNew Droids can share one connection between 25 phones instead.`, 'Go on')) return;
  if (todo.length === 1) {
    const [x] = todo;
    return changeVpn(x, to).then(r => toast(to === 'none' ? `${label(x)}: VPN is off` : `${label(x)}: ${countryName(to)}, ${r.ip}` + (r.seen !== to ? `\nWebsites may take it for ${countryName(r.seen)}` : '')), e => toast(`${label(x)}: ${e.message}`, true));
  }
  toast(`Changing the VPN of ${todo.length} phones…`);
  let other = 0;
  const bad = await few(todo.map(serial => ({ serial })), 4, async v => { const r = await changeVpn(v.serial, to); if (to !== 'none' && r.seen !== to) other++; });
  toast(`${to === 'none' ? 'VPN off' : countryName(to)}: ${todo.length - bad.length} of ${todo.length} done` + (other ? `\nWebsites may take ${other} for another country` : '') + (bad.length ? '\n' + bad.slice(0, 5).join('\n') : ''), bad.length > 0);
}
/** For one phone, with the others that are selected on wish; or for a list that was chosen already */
async function vpnDialog(s, given) {
  if (busy(s) && !(given?.length > 1)) return;
  const v = vpns.get(s), many = given?.length > 1, others = many ? given.filter(x => x !== s) : given ? [] : chosen().filter(x => x !== s && vpns.has(x));
  const all = h('input', { type: 'checkbox', checked: many }), find = h('input', { class: 'dlg-input', placeholder: 'Find a country', 'aria-label': 'Find a country' }), list = h('div', { class: 'countries' });
  const go = (to, again) => { d.close(); setVpn(all.checked ? [s, ...others] : [s], to, again); };
  const draw = () => {
    const f = find.value.trim().toLowerCase();
    const shown = vpnCountries.map(c => [c, countryName(c)]).filter(([c, n]) => c === f || n.toLowerCase().includes(f)).sort((a, b) => a[1].localeCompare(b[1]));
    list.replaceChildren(...shown.map(([c, n]) => h('button', { class: !many && c === v?.country ? 'now' : '', onclick: () => go(c) }, h('span', {}, flag(c)), n)));
    if (!shown.length) list.append(h('p', { class: 'muted' }, vpnCountries.length ? 'No such country' : 'There are no Proton VPN profiles on this computer'));
  };
  find.oninput = draw;
  const withOne = many ? given.filter(x => vpns.get(x).country) : [];
  const d = dialog(many ? `Proton VPN for ${given.length} phones` : `Proton VPN ${label(s)}`, many ? [
    h('p', {}, withOne.length ? `Now: ${withOne.length} of ${given.length} have a VPN.` : 'Now: no VPN. Apps see the address of this computer.'),
    h('p', { class: 'muted' }, 'A phone without a VPN restarts once. One that has a VPN changes the country in a few seconds, and apps stay open.'), find, list,
    withOne.some(x => !vpns.get(x).share) && h('div', { class: 'dlg-actions' }, btn('Switch the VPN off', () => go('none'), 'btn-danger'))] : [
    h('p', {}, v?.country ? `Now: ${flag(v.country)} ${countryName(v.country)}${v.ip ? ` · ${v.ip}` : ''}${v.up ? '' : ' · no connection at the moment'}` : 'Now: no VPN. Apps see the address of this computer.'),
    h('p', { class: 'muted' }, v?.share ? `${v.share} phones share this connection. Another country or address is for all of them, takes a few seconds, and apps stay open.` : v?.stays ? 'Another country takes a few seconds, and apps stay open. Only switching the VPN off restarts the phone.' : 'This time the phone restarts once, and its apps close. Data and accounts stay. After that, another country needs no restart.'),
    others.length > 0 && h('label', { class: 'app-chk' }, all, `Also on the ${others.length} other selected ${others.length === 1 ? 'phone' : 'phones'}`),
    find, list,
    v?.country && h('div', { class: 'dlg-actions' }, v.stays && btn('New IP address', () => go(v.country, true)), !v.share && btn('Switch the VPN off', () => go('none'), 'btn-danger'))], { wide: true });
  draw();
}
$('fVpn').onclick = () => vpnDialog(focusS);
(async () => { for (;;) { if (!document.hidden) await refreshVpn(); const any = moving.size > 0 || [...vpns.values()].some(v => v.to); for (let i = 0; i < (any ? 1 : 12) && (any || !moving.size); i++) await sleep(1000); } })();

// ── CPU and RAM of everything ──
const GB = 2 ** 30, loads = [];   // the last five minutes
const loadClass = part => part >= .9 ? 'full' : part >= .75 ? 'high' : '';
const gb = n => n >= GB ? (n / GB).toFixed(1) + ' GB' : Math.round(n / 2 ** 20) + ' MB';
function readMac(text) {
  const [memory, cores] = text.split('\n').map(Number), page = +/page size of (\d+)/.exec(text)[1], n = name => +new RegExp(name + ':\\s+(\\d+)').exec(text)[1];
  // as in Activity Monitor: files that are only kept to be faster do not count
  const used = (n('Anonymous pages') - n('Pages purgeable') + n('Pages wired down') + n('Pages occupied by compressor')) * page;
  return { memory, cores, used, cpu: (100 - +/([\d.]+)% idle/.exec(text)[1]) / 100 * cores };
}
function readDocker(text) {
  const bytes = t => { const [, n, u] = /([\d.]+)([KMG]?)i?B/.exec(t); return n * 1024 ** ' KMG'.indexOf(u || ' '); };
  return text.split('\n').map(l => l.split('|')).filter(p => p.length === 3 && p[1].includes('%') && p[2].includes('/')).map(([name, cpu, mem]) => ({ name, cpu: parseFloat(cpu) / 100, used: bytes(mem.split('/')[0]), limit: bytes(mem.split('/')[1]) }));
}
let loadDraw = null;
async function refreshLoad() {
  const [m, c] = await Promise.all([api('/load/mac'), api('/load/docker').catch(() => ({ text: '' }))]), mac = readMac(m.text), all = readDocker(c.text);
  loads.push({ mac, all });
  if (loads.length > 50) loads.shift();
  const el = $('load');
  el.hidden = false;
  el.replaceChildren(h('span', { class: loadClass(mac.cpu / mac.cores) }, h('span', {}, 'CPU '), mac.cpu.toFixed(1), h('span', {}, ` / ${mac.cores} cores`)), h('span', { class: loadClass(mac.used / mac.memory) }, h('span', {}, 'RAM '), (mac.used / GB).toFixed(1), h('span', {}, ` / ${Math.round(mac.memory / GB)} GB`)));
  loadDraw?.();
}
function line(values, top) {
  const x = i => 100 - (values.length - 1 - i) * 100 / 49, y = v => 35 - Math.min(1, v / top) * 34;
  const box = h('div');
  box.innerHTML = `<svg viewBox="0 0 100 36" preserveAspectRatio="none" aria-hidden="true"><path d="M0 35H100" stroke="currentColor" stroke-opacity=".25" vector-effect="non-scaling-stroke"/><polyline points="${values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ')}" fill="none" stroke="currentColor" stroke-width="1.5" vector-effect="non-scaling-stroke"/></svg>`;
  return box.firstChild;
}
function loadDialog() {
  const body = h('div', { class: 'loads', style: 'display:grid;gap:14px' });
  const draw = () => {
    if (!body.isConnected && loadDraw) { loadDraw = null; return; }
    const now = loads.at(-1);
    if (!now) return;
    const { mac, all } = now, sum = l => ({ n: l.length, cpu: l.reduce((a, c) => a + c.cpu, 0), used: l.reduce((a, c) => a + c.used, 0) });
    const phones = all.filter(c => /^tinydroid(-\d+)?$/.test(c.name)), gates = all.filter(c => /^td-(vpn|share)-/.test(c.name)), rest = all.filter(c => !phones.includes(c) && !gates.includes(c)), docker = sum(all), limit = Math.max(0, ...all.map(c => c.limit));
    const card = (title, now, top, text, values) => h('div', { class: 'load-card' }, h('p', {}, title), h('b', { class: loadClass(now / top) }, text), h('p', {}, `${Math.round(now / top * 100)}%`), line(values, top));
    const row = (name, s) => h('tr', {}, h('td', {}, name), h('td', {}, s.n), h('td', {}, s.cpu.toFixed(2)), h('td', {}, gb(s.used)));
    const heavy = [...phones].sort((a, b) => b.cpu - a.cpu).slice(0, 10);
    body.replaceChildren(
      h('div', { class: 'load-cards' }, card('CPU of the Mac', mac.cpu, mac.cores, `${mac.cpu.toFixed(1)} of ${mac.cores} cores`, loads.map(l => l.mac.cpu)), card('RAM of the Mac', mac.used, mac.memory, `${gb(mac.used)} of ${Math.round(mac.memory / GB)} GB`, loads.map(l => l.mac.used)),
        limit > 0 && card('RAM of Docker', docker.used, limit, `${gb(docker.used)} of ${gb(limit)}`, loads.map(l => l.all.reduce((a, c) => a + c.used, 0)))),
      h('table', { class: 'app-tbl' }, h('thead', {}, h('tr', {}, ['In Docker', 'Number', 'CPU cores', 'RAM'].map(x => h('th', {}, x)))), h('tbody', {}, row('Droids', sum(phones)), row('VPN connections', sum(gates)), row('Other containers', sum(rest)))),
      heavy.length ? h('table', { class: 'app-tbl' }, h('thead', {}, h('tr', {}, ['Busiest Droids', 'CPU cores', 'RAM'].map(x => h('th', {}, x)))), h('tbody', {}, heavy.map(c => h('tr', {}, h('td', {}, `${droid(c.name)}`), h('td', {}, c.cpu.toFixed(2)), h('td', {}, gb(c.used)))))) : h('p', { class: 'muted' }, 'No Droid is on'),
      h('p', { class: 'muted' }, 'Measured every few seconds while this page is visible. The lines show the last minutes.'));
  };
  dialog('CPU and RAM', [body], { wide: true });
  loadDraw = draw;
  draw();
}
$('load').onclick = loadDialog;
(async () => { for (;;) { if (!document.hidden) try { await refreshLoad(); } catch { $('load').hidden = true; } await sleep(4000); } })();

// ── Pictures: one loop per phone. Tinydroids send what changes on their screen, of other phones one screenshot follows the other ──
function startStreams() { devices.forEach(d => { if (d.state === 'device' && !streaming.has(d.serial)) stream(d.serial); }); }
const FOCUS_MS = { live: 0, fast: 0, normal: 250, saver: 1000 };
/** Is its tile on the screen, or almost? With a hundred phones, most are not. */
function near(s) {
  const r = document.querySelector(`.tile[data-serial="${CSS.escape(s)}"]`)?.getBoundingClientRect();
  return !!r && r.height > 0 && r.bottom > -300 && r.top < innerHeight + 300;
}
/** Does anything on this page show the phone? */
function wanted(s) {
  if (resting.has(s)) return false;
  if (focusS === s && !direct()) return true;
  if (!solo && !near(s)) return false;
  return !frames.has(s) || !solo && prefs.autoRefresh !== false;
}
const pace = s => focusS === s && !direct() ? FOCUS_MS[mode()] : wallMs();
async function stream(s) {
  streaming.add(s);
  let retry = 0;
  while (isOn(s)) {
    let wait = 300;
    if (wanted(s) && !document.hidden) {
      if (dev(s).viewer && Date.now() > retry) { if (!await watch(s)) retry = Date.now() + 3000; continue; }
      wait = !await loadFrame(s) ? 2000 : focusS === s && !direct() ? pace(s) : prefs.wall === undefined ? Math.max(500, wallMs()) : Math.max(100, wallMs());
    }
    await sleep(wait);
  }
  streaming.delete(s);
  canvases.delete(s);
  if (frames.get(s)?.url) URL.revokeObjectURL(frames.get(s).url);
  frames.delete(s);
}
function paint(view, from) {
  if (view.width !== from.width || view.height !== from.height) { view.width = from.width; view.height = from.height; }
  view.getContext('2d', { alpha: false }).drawImage(from, 0, 0);
  view.hidden = false;
}
const views = s => [document.querySelector(`.tile[data-serial="${CSS.escape(s)}"] canvas`), focusS === s && !direct() && $('fLive')].filter(Boolean);
/** Shows the phone for as long as somebody looks. False if its viewer cannot be reached. */
function watch(s) {
  return new Promise(done => {
    const ws = new WebSocket(`ws://${location.host}/live/${dev(s).viewer}`), all = document.createElement('canvas'), g = all.getContext('2d', { alpha: false });
    let img, px, seen = false;
    ws.binaryType = 'arraybuffer';
    const check = setInterval(() => { if (!isOn(s) || !wanted(s)) ws.close(); }, 300);
    const late = setTimeout(() => { if (!seen) ws.close(); }, 5000);
    ws.onclose = () => { clearInterval(check); clearTimeout(late); done(seen); };
    ws.onmessage = async e => {
      if (typeof e.data === 'string' || !new Uint16Array(e.data, 0, 1)[0]) return;
      const at = performance.now();
      // screen w, h, then x, y, w, h of what has changed; rows of runs (count, colour), or with the top bit (count) pixels
      const [W, H, x, y, w, n] = new Uint16Array(e.data, 0, 6), d = new Uint32Array(e.data, 12);
      if (!img || all.width !== W || all.height !== H) { all.width = W; all.height = H; img = g.createImageData(W, H); px = new Uint32Array(img.data.buffer); }
      let i = 0;
      for (let row = y; row < y + n; row++) for (let q = row * W + x, end = q + w; q < end;) {
        const k = d[i++];
        if (k & 0x80000000) { const m = k & 0xffff; px.set(d.subarray(i, i + m), q); i += m; q += m; } else { px.fill(d[i++], q, q + k); q += k; }
      }
      g.putImageData(img, 0, 0, x, y, w, n);
      if (!seen) {
        seen = true;
        canvases.set(s, all);
        const shot = tileImg(s);
        if (shot) { shot.hidden = false; shot.nextElementSibling.textContent = ''; }
      }
      const old = frames.get(s);
      if (!old || old.url || old.w !== W || old.h !== H) frames.set(s, { w: W, h: H });
      if (old?.url) setTimeout(() => URL.revokeObjectURL(old.url), 1000);
      views(s).forEach(v => paint(v, all));
      // the phone sends the next picture when it hears that this one is there
      while (ws.readyState === 1 && (document.hidden || performance.now() - at < pace(s))) await sleep(document.hidden ? 200 : Math.min(50, pace(s)));
      if (ws.readyState === 1) ws.send('ok');
    };
  });
}
const tileImg = s => document.querySelector(`.tile[data-serial="${CSS.escape(s)}"] .tile-screen img`);
async function loadFrame(s) {
  try {
    const r = await fetch('/screen/' + dev(s).transport, { cache: 'no-store', signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error();
    const href = URL.createObjectURL(await r.blob());
    const probe = new Image();
    probe.src = href;
    try { await probe.decode(); } catch (e) { URL.revokeObjectURL(href); throw e; }
    const old = frames.get(s);
    canvases.delete(s);
    views(s).forEach(v => { v.hidden = true; });
    frames.set(s, { url: href, w: probe.naturalWidth, h: probe.naturalHeight });
    const img = tileImg(s);
    if (img) { img.src = href; img.hidden = false; img.nextElementSibling.textContent = ''; }
    if (focusS === s) $('fImg').src = href;
    if (old?.url) setTimeout(() => URL.revokeObjectURL(old.url), 1000);
    return true;
  } catch {
    const img = tileImg(s);
    if (img && !frames.has(s)) img.nextElementSibling.textContent = 'No signal';
    return false;
  }
}

// ── Selection ──
function setSel(next) { selected = next; if (!solo) savePrefs({ selected: [...selected] }); render(); }
function toggleSel(s) { const n = new Set(selected); if (!n.delete(s)) n.add(s); setSel(n); }
const selectAll = () => setSel(new Set(shown()));
$('selectAll').onclick = selectAll;
$('invertSel').onclick = () => setSel(new Set(shown().filter(s => !selected.has(s))));
$('clearSel').onclick = () => setSel(new Set());

// ── Input. Every step is one line of the script language, so that a recording is a script. ──
const size = async s => frames.get(s) || (await loadFrame(s), frames.get(s)) || Promise.reject(new Error('No picture of the screen yet'));
const KEYS = { back: 4, home: 3, recent: 187, up: 19, down: 20, left: 21, right: 22, volup: 24, voldown: 25, power: 26, enter: 66, delete: 67, tab: 61, escape: 111, menu: 82 };
const HOME = 'am start -a android.intent.action.MAIN -c android.intent.category.HOME';
async function key(s, name) {
  const code = KEYS[name] ?? (/^\d+$/.test(name) ? name : null);
  if (code === null) throw new Error(`Unknown key: ${name}`);
  await sh(s, name === 'home' && isTiny(s) ? HOME : `input keyevent ${code}`);
}
async function type(s, text) {
  const lines = String(text).replaceAll('\r', '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (i) await key(s, 'enter');
    if (lines[i]) await sh(s, `input text ${q(lines[i])}`);
  }
}
const pct = (v, total) => { const m = /^(\d+(?:\.\d+)?)(%?)$/.exec(v || ''); if (!m) throw new Error(`Not a position: ${v}`); return Math.round(m[2] ? m[1] / 100 * (total - 1) : +m[1]); };
async function tap(s, x, y) { const f = await size(s); await sh(s, `input tap ${pct(x, f.w)} ${pct(y, f.h)}`); }
async function swipe(s, x, y, x2, y2, ms = '200') {
  const f = await size(s);
  if (!/^\d+$/.test(ms)) throw new Error(`Not a duration: ${ms}`);
  await sh(s, `input swipe ${pct(x, f.w)} ${pct(y, f.h)} ${pct(x2, f.w)} ${pct(y2, f.h)} ${ms}`);
}
const SWIPES = { up: '50% 75% 50% 25%', down: '50% 25% 50% 75%', left: '80% 50% 20% 50%', right: '20% 50% 80% 50%' };
const foreground = s => act(s, 'current-app').then(x => x.trim());

// ── Finding things by what they are called, on web pages and in apps ──
const plain = t => (t || '').replace(/\s+/g, ' ').trim().toLowerCase().replace(/\be-mail\b/g, 'email').replace(/\s*[:*]+$/, '');
/** How well a name fits what is looked for. Whole words only: “OK” is not in “Tokoh”. 0 is not at all. */
function fits(name, what, exact) {
  const n = plain(name), w = plain(what);
  if (!n || !w) return 0;
  if (n === w) return 300;
  if (exact) return 0;
  const at = (' ' + n.replace(/[^\p{L}\p{N}]+/gu, ' ') + ' ').indexOf(' ' + w.replace(/[^\p{L}\p{N}]+/gu, ' ').trim() + ' ');
  return at < 0 || !/[\p{L}\p{N}]/u.test(w) ? 0 : (at ? 100 : 200) - Math.min(60, n.length - w.length);
}
/** Runs inside the web page, with the two above. Finds a field or something to click, brings it into view and says where it is. */
function webFind(kind, what, value, exact) {
  const norm = plain, docs = [];
  const walk = root => { docs.push(root); for (const el of root.querySelectorAll('*')) { if (el.shadowRoot) walk(el.shadowRoot); if (el.tagName === 'IFRAME') try { if (el.contentDocument) walk(el.contentDocument); } catch {} } };
  walk(document);
  const all = css => docs.flatMap(d => [...d.querySelectorAll(css)]);
  const seen = el => { const r = el.getBoundingClientRect(), c = getComputedStyle(el); return r.width > 1 && r.height > 1 && c.visibility !== 'hidden' && c.display !== 'none' && !(kind === 'fill' && el.closest('[aria-hidden=true]')); };
  const free = el => !el.disabled && el.getAttribute('aria-disabled') !== 'true';
  const by = el => (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map(i => el.getRootNode().getElementById?.(i)?.textContent).join(' ');
  /** Words right before a field that has no label */
  const before = el => { for (let n = el, up = 0; n && up < 3; n = n.parentElement, up++) for (let p = n.previousSibling; p; p = p.previousSibling) { if (p.nodeType === 1 && p.matches('input,select,textarea,script,style')) break; const t = norm(p.textContent); if (t) return t.length < 60 ? t : ''; } return ''; };
  const FIELDS = 'input:not([type=hidden]):not([type=button]):not([type=submit]):not([type=reset]):not([type=image]):not([type=checkbox]):not([type=radio]):not([type=file]),textarea,select,[contenteditable=""],[contenteditable=true]';
  const CLICKS = 'a,button,summary,label,input[type=submit],input[type=button],input[type=reset],input[type=image],input[type=checkbox],input[type=radio],[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=radio],[role=switch],[onclick]';
  let el, m;
  if ((m = /^css:\s*(.+)$/i.exec(what))) el = all(m[1]).find(e => seen(e) && free(e));
  else if ((m = /^#(\d+)$/.exec(what))) el = all(kind === 'fill' ? FIELDS : CLICKS).filter(e => seen(e) && free(e))[m[1] - 1];
  else {
    const names = e => kind === 'fill'
      ? [[...(e.labels || [])].map(l => l.textContent).join(' '), e.getAttribute('aria-label'), by(e), e.placeholder, e.name, e.id, e.title, e.autocomplete, e.type, before(e)]
      : [e.innerText, /^(submit|button|reset)$/.test(e.type) ? e.value : '', e.getAttribute('aria-label'), by(e), e.title, [...(e.labels || [])].map(l => l.textContent).join(' '), e.alt, e.querySelector?.('img[alt]')?.alt, e.id, e.name];
    const score = e => Math.max(...names(e).map(n => fits(n, what, exact)));
    const best = list => { let top = 0, hit = null; for (const e of list) if (seen(e) && free(e)) { const s = score(e); if (s > top) { top = s; hit = e; } } return hit; };
    el = best(all(kind === 'fill' ? FIELDS : CLICKS));
    // any other words on the page: the smallest thing that has them
    if (!el && kind === 'click') el = all('body *').filter(e => !e.children.length && fits(e.textContent, what, exact) && seen(e)).sort((a, b) => a.textContent.length - b.textContent.length)[0];
  }
  if (!el) return { ok: false, why: `nothing called “${what}” on this page` };
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  if (kind === 'fill') {
    el.focus();
    const done = () => { el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return { ok: true, done: true }; };
    if (el.readOnly) return { ok: false, why: `“${what}” cannot be changed` };
    if (el.tagName === 'SELECT') {
      const w = norm(value), o = [...el.options].find(o => norm(o.text) === w || norm(o.value) === w) || [...el.options].find(o => norm(o.text).includes(w));
      if (!o) return { ok: false, why: `“${what}” has no choice “${value}”` };
      el.value = o.value; return done();
    }
    if (/^(date|time|month|week|datetime-local|color|range)$/.test(el.type)) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
      return el.value ? done() : { ok: false, why: `“${what}” does not take “${value}”` };
    }
    // what is there goes away, and the new text comes in like from a keyboard
    if (el.select) el.select(); else el.ownerDocument.getSelection().selectAllChildren(el);
    if (!value) { el.ownerDocument.execCommand('delete'); return { ok: true, done: true }; }
    return { ok: true };
  }
  const r = el.getClientRects()[0] || el.getBoundingClientRect(), d = el.ownerDocument;
  let x = r.left + r.width / 2, y = r.top + r.height / 2, top = el.getRootNode().elementFromPoint?.(x, y) || d.elementFromPoint(x, y);
  if (top && top !== el && !el.contains(top) && !top.contains(el) && !(el.labels && [...el.labels].some(l => l.contains(top)))) return { ok: false, why: `“${what}” is covered by something else` };
  for (let w = d.defaultView; w.frameElement; w = w.parent) { const f = w.frameElement.getBoundingClientRect(); x += f.left + w.frameElement.clientLeft; y += f.top + w.frameElement.clientTop; }
  return { ok: true, x, y };
}
/** One question to the web page in front. Null if there is none. */
async function askWeb(s, method, params) {
  const a = (await act(s, 'web', { method, params: JSON.stringify(params) })).trim();
  if (a === 'no page') return null;
  if (a === 'no answer') throw new Error('the page does not answer');
  const r = JSON.parse(a);
  if (r.error) throw new Error(r.error.message);
  if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description?.split('\n')[0] || 'the page does not answer');
  return r.result;
}
/** What the window in front of a phone consists of */
async function screenNodes(s) {
  const x = await sh(s, 'uiautomator dump /sdcard/.farm.xml >/dev/null 2>&1; cat /sdcard/.farm.xml; rm -f /sdcard/.farm.xml'), at = x.indexOf('<');
  if (at < 0) return [];
  return [...new DOMParser().parseFromString(x.slice(at), 'text/xml').querySelectorAll('node')].map(n => {
    const a = k => n.getAttribute(k) || '', b = (a('bounds').match(/-?\d+/g) || []).map(Number);
    return { cls: a('class'), text: a('text'), desc: a('content-desc'), hint: a('hint'), id: a('resource-id').split('/').pop(), on: a('enabled') !== 'false', focused: a('focused') === 'true', x: Math.round((b[0] + b[2]) / 2), y: Math.round((b[1] + b[3]) / 2), big: (b[2] - b[0]) * (b[3] - b[1]) };
  }).filter(n => n.big > 0);
}
function appFind(nodes, kind, what, exact) {
  const nth = /^#(\d+)$/.exec(what);
  const list = nodes.filter(n => n.on && (kind === 'click' || /EditText|AutoComplete/.test(n.cls)));
  if (nth) return (kind === 'click' ? list.filter(n => n.text || n.desc) : list)[nth[1] - 1];
  let top = 0, hit = null;
  for (const n of list) {
    // a field has its name in the words before it, too
    const label = kind === 'fill' ? nodes.slice(0, nodes.indexOf(n)).reverse().find(m => m.text && !/EditText/.test(m.cls))?.text || '' : '';
    const v = Math.max(...[n.text, n.desc, n.hint, n.id, label].map(t => fits(t, what, exact)));
    if (v > top) { top = v; hit = n; }
  }
  return hit;
}
/** One try. Gives back nothing when it is done, or why it could not be. */
async function tryFind(s, kind, what, value, exact) {
  const nodes = await screenNodes(s);
  let why = `nothing called “${what}” on the screen`;
  if (nodes.some(n => /WebView/.test(n.cls))) {
    const r = await askWeb(s, 'Runtime.evaluate', { expression: `(() => { const plain = ${plain}; ${fits}; return (${webFind})(${[kind, what, value ?? '', !!exact].map(x => JSON.stringify(x)).join()}); })()`, returnByValue: true });
    const a = r?.result.value;
    if (a?.ok) {
      if (kind === 'fill') { if (!a.done) await askWeb(s, 'Input.insertText', { text: value }); return ''; }
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await askWeb(s, 'Input.dispatchMouseEvent', { type, x: a.x, y: a.y, ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 }) });
      return '';
    }
    why = a ? a.why : 'the browser does not show its page to scripts yet. Close the browser, open the page again and repeat this';
  }
  const n = /^css:/i.test(what) ? null : appFind(nodes, kind, what, exact);
  if (!n) return why;
  await sh(s, `input tap ${n.x} ${n.y}`);
  if (kind === 'fill') {
    await sleep(400);
    const old = n.text && n.text !== n.hint;
    if (value) await type(s, value);
    // many fields select what is in them when they are tapped, so that the new text takes its place. The others are emptied first.
    if (old) {
      await sleep(300);
      const now = (await screenNodes(s)).find(m => m.focused && /EditText|AutoComplete/.test(m.cls));
      if (now?.text && now.text !== now.hint && (/^[•*]+$/.test(now.text) ? now.text.length !== value.length : now.text !== value)) {
        await sh(s, `input keyevent 123 ${Array(Math.min(500, now.text.length)).fill(67).join(' ')}`);
        if (value) await type(s, value);
      }
    }
  }
  return '';
}
/** Tries again until it is there: pages and apps take their time. */
async function findAnd(s, kind, what, value, seconds, signal, exact) {
  let why = '';
  for (const end = Date.now() + seconds * 1000; ;) {
    signal?.throwIfAborted();
    // an app that is just starting or a page that is still loading may not answer yet
    try { why = await tryFind(s, kind, what, value, exact); } catch (e) { if (e.name === 'AbortError' || /has just learnt/.test(e.message)) throw e; why = e.message; }
    if (!why) return true;
    if (Date.now() > end) break;
    await sleep(700);
  }
  return why;
}
const unescape = t => t.replace(/\\([n\\])/g, (_, c) => c === 'n' ? '\n' : '\\');
const FILL = /^(.+?)\s+=(?:\s(.*))?$/;

const STEPS = {
  open: async (s, [p]) => { await act(s, 'app-action', { package: p, action: 'start' }); },
  close: async (s, [p]) => { if (p) await act(s, 'app-action', { package: p, action: 'stop' }); else await act(s, 'close'); },
  expect: async (s, [p], signal) => {
    for (let i = 0; i < 15; i++) { signal?.throwIfAborted(); if (await foreground(s) === p) return; await sleep(1000); }
    throw new Error(`${p} is not in front`);
  },
  wait: async (s, [n], signal) => {
    if (!(+n >= 0 && +n <= 300)) throw new Error('wait takes 0 to 300 seconds');
    for (const end = Date.now() + n * 1000; Date.now() < end;) { signal?.throwIfAborted(); await sleep(Math.min(200, Math.max(1, end - Date.now()))); }
  },
  scroll: async (s, [d]) => { if (!SWIPES[d]) throw new Error('scroll up, down, left or right'); await swipe(s, ...SWIPES[d].split(' '), '300'); },
  tap: async (s, a) => tap(s, ...a),
  swipe: async (s, a) => swipe(s, ...a),
  key: async (s, [k]) => key(s, k),
  home: async s => key(s, 'home'),
  back: async s => key(s, 'back'),
  text: async (s, a, signal, rest) => type(s, unescape(rest)),
  fill: async (s, a, signal, rest) => { const [, what, value = ''] = FILL.exec(rest), r = await findAnd(s, 'fill', what, unescape(value), 30, signal); if (r !== true) throw new Error(r); },
  click: async (s, a, signal, rest) => { const r = await findAnd(s, 'click', rest, '', 30, signal); if (r !== true) throw new Error(r); },
  // for what is not always there, such as a welcome or a question about cookies
  'click?': async (s, a, signal, rest) => { await findAnd(s, 'click', rest, '', 4, signal, true); },
  url: async (s, [u]) => { await act(s, 'url', { url: u }); },
  shell: async (s, a, signal, rest) => { await sh(s, rest); },
};
const ALIAS = { isi: 'fill', klik: 'click', 'klik?': 'click?', buka: 'open', tutup: 'close', pastikan: 'expect', tunggu: 'wait', gulir: 'scroll', geser: 'swipe', ketuk: 'tap', ketik: 'text', tombol: 'key', kembali: 'back' };
const WORDS = { atas: 'up', bawah: 'down', kiri: 'left', kanan: 'right' };
function parse(source) {
  const steps = [];
  source.split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const word = line.split(/\s+/, 1)[0], low = word.toLowerCase(), op = ALIAS[low] || low;
    // Spaces at the ends count in text, and nowhere else.
    const rest = op === 'text' ? raw.trimStart().slice(word.length + 1) : line.slice(word.length).trim();
    if (!Object.hasOwn(STEPS, op)) throw new Error(`Line ${i + 1}: unknown step “${word}”`);
    const args = op === 'text' ? (rest ? [rest] : []) : rest ? rest.split(/\s+/) : [];
    const need = { open: 1, expect: 1, wait: 1, scroll: 1, tap: 2, swipe: 4, key: 1, text: 1, url: 1, shell: 1, fill: 1, click: 1, 'click?': 1 }[op] || 0;
    if (args.length < need) throw new Error(`Line ${i + 1}: “${word}” needs ${need} ${need === 1 ? 'value' : 'values'}`);
    if (op === 'fill' && !FILL.test(rest)) throw new Error(`Line ${i + 1}: write it as: fill Email = me@example.com`);
    if (op === 'scroll') args[0] = WORDS[args[0]] || args[0];
    steps.push({ op, args, rest, line });
  });
  if (!steps.length) throw new Error('The script has no steps');
  return steps;
}

function targets() { return !focusS ? [] : syncOn ? [focusS, ...chosen().filter(s => s !== focusS)] : [focusS]; }
// Steps are sent in order: a swipe must not overtake the tap before it.
let queue = Promise.resolve();
function send(list, line) {
  if (!list.length) return;
  const [step] = parse(line);
  if (recording) {
    const now = Date.now(), gap = (now - recording.at) / 1000;
    if (recording.lines.length && gap > 0.3) recording.lines.push(`wait ${Math.min(gap, 300).toFixed(1)}`);
    recording.lines.push(line);
    recording.at = now;
  }
  queue = queue.then(() => runAll(step.op, list, s => STEPS[step.op](s, step.args, null, step.rest), true));
  return queue;
}
const typeLine = text => 'text ' + text.replaceAll('\r', '').replaceAll('\\', '\\\\').replaceAll('\n', '\\n');

/** Pointer on a picture of a phone → tap, long press or swipe on it. */
function touchable(img, serial) {
  let from = null;
  const at = e => {
    const r = img.getBoundingClientRect(), f = frames.get(serial()), k = Math.min(r.width / f.w, r.height / f.h);
    const w = k * f.w, hh = k * f.h;
    const x = (e.clientX - r.left - (r.width - w) / 2) / w * 100, y = (e.clientY - r.top - (r.height - hh) / 2) / hh * 100;
    return { x, y, inside: x >= 0 && x <= 100 && y >= 0 && y <= 100, px: e.clientX, py: e.clientY, t: Date.now() };
  };
  const p = v => Math.min(100, Math.max(0, v)).toFixed(1) + '%';
  const list = () => { const s = serial(); return s === focusS ? targets() : syncOn ? [s, ...chosen().filter(x => x !== s)] : [s]; };
  img.addEventListener('pointerdown', e => { if (e.button || !frames.has(serial())) return; const a = at(e); if (!a.inside) return; from = a; img.setPointerCapture(e.pointerId); });
  img.addEventListener('pointercancel', () => { from = null; });
  img.addEventListener('pointerup', e => {
    if (!from) return;
    const a = from, b = at(e), ms = Math.max(50, b.t - a.t);
    from = null;
    if (Math.hypot(b.px - a.px, b.py - a.py) > 8) send(list(), `swipe ${p(a.x)} ${p(a.y)} ${p(b.x)} ${p(b.y)} ${Math.min(ms, 3000)}`);
    else if (ms > 500) send(list(), `swipe ${p(a.x)} ${p(a.y)} ${p(a.x)} ${p(a.y)} ${Math.min(ms, 3000)}`);
    else send(list(), `tap ${p(a.x)} ${p(a.y)}`);
  });
  img.addEventListener('contextmenu', e => { e.preventDefault(); send(list(), 'back'); });
}

// ── Focus window ──
const mode = () => (prefs.quality || 'live') === 'live' ? focusS && dev(focusS)?.viewer ? 'live' : 'fast' : prefs.quality;
/** Is the viewer of Tinydroid itself in the focus window? It has sound and the keyboard, but its input reaches one phone only and cannot be recorded. */
const direct = () => mode() === 'live' && !syncOn && !recording && !resting.has(focusS);
// an image without a picture shows a broken one behind the live canvas
const NO_PICTURE = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
$('fImg').src = NO_PICTURE;
$('fImg').onerror = () => { $('fImg').src = NO_PICTURE; };
/** Says why the focus window has no picture. */
function focusNote() {
  const el = $('fNote'), d = dev(focusS), rest = resting.has(focusS);
  if (solo && !focusS) $('focus').hidden = false;
  const text = !focusS && !solo ? '' : !d ? 'This phone is off, or it was deleted' : d.state === 'changing' ? '' : d.state !== 'device' ? `This phone is ${d.state}` : rest ? 'Its picture is switched off' : !direct() && $('fLive').hidden && $('fImg').src === NO_PICTURE ? 'Connecting…' : '';
  if (el.dataset.key === text) return;
  el.dataset.key = text;
  el.hidden = !text;
  el.replaceChildren(h('span', {}, text), ...(text && d && rest ? [btn('Switch it on', () => { screenPower([focusS], true); focusNote(); }, 'btn-primary')] : []));
}
setInterval(focusNote, 400);
function openFocus(s) {
  const d = dev(s);
  if (!d) return;
  if (d.state !== 'device') return toast(`${label(s)} is ${d.state}`, true);
  focusS = s;
  $('focus').hidden = false;
  document.body.classList.toggle('docked', !!prefs.docked && !solo);
  if (prefs.focusAt && !prefs.docked && !solo) place(prefs.focusAt.x, prefs.focusAt.y);
  $('fNum').textContent = num(s);
  $('fName').textContent = nameOf(d);
  $('fName').title = s;
  $('fRecents').hidden = true;
  $('fImg').src = NO_PICTURE;
  $('fLive').hidden = true;
  if (frames.get(s)?.url) $('fImg').src = frames.get(s).url;
  render();
  if (!direct()) $('fImg').focus();
}
function closeFocus() {
  if (recording) stopRecording();
  focusS = null;
  $('focus').hidden = true;
  document.body.classList.remove('docked');
  $('focus').querySelector('iframe')?.remove();
  render();
}
function updateSync() {
  $('toggleSync').classList.toggle('on', syncOn);
  $('toggleSync').setAttribute('aria-checked', syncOn);
  $('toggleSmall').classList.toggle('on', smallOn);
  $('toggleSmall').setAttribute('aria-checked', smallOn);
  document.body.classList.toggle('small', smallOn);
  if (!focusS) return;
  $('fVpn').hidden = !dev(focusS)?.viewer;
  dressVpn($('fVpn'), focusS);
  dressWait($('fWait'), focusS);
  const others = targets().length - 1;
  $('fSyncBar').hidden = !syncOn;
  $('fSyncBar').textContent = `Sync on — input goes to this phone + ${others} selected`;
  $('fRecBar').hidden = !recording;
  $('fDock').classList.toggle('on', !!prefs.docked);
  const live = direct(), box = $('fImg').parentElement, old = box.querySelector('iframe');
  $('fQuality').value = mode();
  $('fQuality').options[0].disabled = !dev(focusS)?.viewer;
  $('fImg').hidden = live;
  if (live || !canvases.has(focusS)) $('fLive').hidden = true; else paint($('fLive'), canvases.get(focusS));
  const src = live ? `http://127.0.0.1:${dev(focusS).viewer}/` : '';
  if (old && old.src !== src) old.remove();
  if (live && old?.src !== src) box.prepend(h('iframe', { src, title: 'Live screen', allow: 'autoplay; clipboard-read; clipboard-write; fullscreen' }));
}
$('fQuality').onchange = e => { savePrefs({ quality: e.target.value }); updateSync(); };
$('fClose').onclick = closeFocus;
$('fDock').onclick = () => { savePrefs({ docked: !prefs.docked }); openFocus(focusS); };
$('fPop').onclick = async () => {
  const src = `/?focus=${encodeURIComponent(focusS)}`;
  if (window.documentPictureInPicture) {
    try {   // stays on top of other apps
      const w = await documentPictureInPicture.requestWindow({ width: 470, height: 820 });
      w.document.body.style.margin = 0;
      w.document.body.append(h('iframe', { src: location.origin + src, style: 'border:0;width:100vw;height:100vh;display:block', allow: 'clipboard-read; clipboard-write' }));
      return closeFocus();
    } catch {}
  }
  if (window.open(src, 'phone-' + focusS, 'popup,width=470,height=820')) closeFocus();
  else toast('The browser blocked the window. Allow pop-ups for this page.', true);
};
$('fRecStop').onclick = () => stopRecording();
function place(x, y) {
  const el = $('focus');
  el.style.left = Math.min(Math.max(0, x), innerWidth - 120) + 'px';
  el.style.top = Math.min(Math.max(0, y), innerHeight - 60) + 'px';
}
$('fHead').onpointerdown = e => {
  if (e.target.closest('button, select') || prefs.docked || solo) return;
  const r = $('focus').getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top;
  $('fHead').setPointerCapture(e.pointerId);
  $('focus').classList.add('moving');
  $('fHead').onpointermove = m => place(m.clientX - dx, m.clientY - dy);
  $('fHead').onpointerup = $('fHead').onpointercancel = () => {
    $('fHead').onpointermove = $('fHead').onpointerup = $('fHead').onpointercancel = null;
    $('focus').classList.remove('moving');
    const b = $('focus').getBoundingClientRect();
    savePrefs({ focusAt: { x: b.left, y: b.top } });
  };
};
touchable($('fImg'), () => focusS);
let wheelAt = 0;
$('fImg').addEventListener('wheel', e => {
  e.preventDefault();
  if (Date.now() - wheelAt < 350 || Math.abs(e.deltaY) < 4) return;
  wheelAt = Date.now();
  send(targets(), `scroll ${e.deltaY > 0 ? 'up' : 'down'}`);
}, { passive: false });

async function recents() {
  const s = focusS, box = $('fRecents');
  if (!box.hidden) { box.hidden = true; return; }
  if (!isTiny(s)) return send(targets(), 'key recent');
  // Tinydroid has no screen of recent apps, so this page draws one from its list of tasks.
  const apps = [];
  try {
    for (const m of (await sh(s, 'am stack list')).matchAll(/taskId=\d+: ([\w.]+)\//g)) if (m[1] !== 'id.tinydroid.home' && !apps.includes(m[1])) apps.push(m[1]);
  } catch (e) { return toast(e.message, true); }
  const close = async p => { await runAll(`Close ${p}`, targets(), x => act(x, 'app-action', { package: p, action: 'stop' })); box.hidden = true; };
  box.replaceChildren(h('h4', {}, 'Recent apps'), ...apps.map(p => h('div', { class: 'recent' }, h('span', { title: p }, p),
    btn('Open', () => { box.hidden = true; send(targets(), `open ${p}`); }), btn('Close', () => close(p)))),
  h('p', { class: 'muted' }, apps.length ? 'Press ↑ to close the first one on every synced phone.' : 'No app is open.'), btn('Back to the phone', () => { box.hidden = true; }));
  box.closeFirst = () => apps.length && close(apps[0]);
  box.hidden = false;
}
async function copyFromPhone() {
  const s = focusS;
  try {
    const xml = new DOMParser().parseFromString((await sh(s, 'uiautomator dump /dev/tty')).replace(/UI hier[^>]*$/, '').trim(), 'text/xml');
    const nodes = [...xml.querySelectorAll('node')];
    const field = nodes.find(n => n.getAttribute('focused') === 'true' && n.getAttribute('text'));
    const text = field ? field.getAttribute('text') : nodes.map(n => n.getAttribute('text')).filter(Boolean).join('\n');
    if (!text) return toast('There is no text on this screen', true);
    try { await navigator.clipboard.writeText(text); toast('Copied from the phone: ' + text.slice(0, 80)); }
    catch { dialog('Text on the phone', [h('textarea', { class: 'dlg-input', value: text })]).querySelector('textarea').select(); }
  } catch (e) { toast(`Copy: ${e.message}`, true); }
}
async function pasteToPhone() {
  let text = '';
  try { text = await navigator.clipboard.readText(); } catch { return typeDialog(targets()); }
  if (!text) return toast('The clipboard has no text', true);
  send(targets(), typeLine(text));
}
function power() { const s = focusS; screenPower(targets(), resting.has(s)); }
function notifs() {
  const list = targets();
  runAll('Notifications', list, s => isTiny(s) ? swipe(s, '50%', '0%', '50%', '60%', '250') : sh(s, 'cmd statusbar expand-notifications'), true);
  if (list.every(isTiny)) toast('Droid opens this panel only when an app has sent a notification');
}
const FOCUS = {
  back: () => send(targets(), 'back'), home: () => send(targets(), 'home'), recent: recents,
  up: () => send(targets(), 'scroll up'), down: () => send(targets(), 'scroll down'), left: () => send(targets(), 'scroll left'), right: () => send(targets(), 'scroll right'),
  volUp: () => send(targets(), 'key volup'), volDown: () => send(targets(), 'key voldown'),
  power, rotate: () => runAll('Rotate', targets(), s => act(s, 'rotate'), true), notifs, copy: copyFromPhone, paste: pasteToPhone, type: () => typeDialog(targets()),
};
document.querySelectorAll('[data-f]').forEach(b => { b.onclick = () => FOCUS[b.dataset.f](); });

// ── Text ──
function typeDialog(list) {
  const area = h('textarea', { class: 'dlg-input', placeholder: 'Text to type into the field that is active on the phones' });
  const each = h('input', { type: 'checkbox' });
  const go = async () => {
    if (!area.value) return;
    const lines = area.value.replaceAll('\r', '').replace(/\n+$/, '').split('\n');
    if (each.checked && lines.length < list.length) return toast(`${list.length} phones need ${list.length} lines, there are ${lines.length}`, true);
    d.close();
    if (each.checked) runAll('Type', list, s => type(s, lines[list.indexOf(s)]));
    else if (recording) send(list, typeLine(area.value));
    else runAll('Type', list, s => type(s, area.value));
  };
  area.onkeydown = e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) go(); };
  const d = dialog('Type text', [who(list), area,
    h('label', { class: 'app-chk' }, each, 'One line per phone, in order (paste a column from a spreadsheet)'),
    h('div', { class: 'dlg-actions' }, btn('Cancel', () => d.close()), btn('Type', go, 'btn-primary'))]);
}

// ── Screen, power ──
function screenPower(list, on) {
  list.forEach(s => on ? resting.delete(s) : resting.add(s));
  render();
  const real = list.filter(s => !isTiny(s));
  if (real.length) runAll(on ? 'Screen on' : 'Screen off', real, s => sh(s, `input keyevent ${on ? 224 : 223}`));
  else toast(on ? 'Picture on' : 'Picture off. Droid has no screen of its own to switch off, so its apps go on running.');
}
/** After a restart a network phone has to be connected again. */
async function reconnect(serial, seconds = 60) {
  let wait = 200;
  for (const end = Date.now() + seconds * 1000; Date.now() < end;) {
    try { await post('/connect', { address: serial, code: '' }); await refreshDevices(); if (isOn(serial)) return; } catch {}
    await sleep(wait);
    wait = Math.min(1500, wait * 1.5);
  }
  throw new Error('It did not come back within a minute');
}
/** Deletes Tinydroids with everything in them. Other phones cannot be deleted. */
async function deletePhones(names) {
  if (!names.length) return toast('Only Droids can be deleted. None is selected.', true);
  const at = names.map(n => [n, [...vpns.values()].find(v => v.name === n)?.serial]);
  const text = at.map(([n]) => droid(n)).join('\n') + '\n\nThe apps, accounts and files on ' + (names.length === 1 ? 'this phone' : 'these phones') + ' are deleted for good. This cannot be undone.';
  if (!await ask(names.length === 1 ? 'Delete this phone?' : `Delete ${names.length} phones?`, text, 'Delete')) return;
  toast(at.length === 1 ? 'Deleting…' : `Deleting ${at.length} phones…`);
  const gone = [], bad = await few(at.map(([name, serial]) => ({ name, serial })), 8, async v => {
    await post(`/instances/${v.name}/delete`);
    gone.push(v.serial);
    if (focusS === v.serial) closeFocus();
  });
  gone.forEach(s => selected.delete(s));
  savePrefs({ assign: Object.fromEntries(Object.entries(prefs.assign || {}).filter(([s]) => !gone.includes(s))), selected: [...selected] });
  toast(bad.length ? `${gone.length} of ${at.length} are deleted\n${bad.slice(0, 5).join('\n')}` : at.length === 1 ? `${droid(at[0][0])} is deleted` : `${at.length} phones are deleted`, bad.length > 0);
  await refreshDevices();
  await refreshVpn();
}
// ── Turns: blocks of phones. A click selects one; its menu can also switch all others off, together with their VPN ──
/** 10, 20, … 100: how many phones a turn has */
const turnSize = () => Math.min(100, Math.max(10, Math.round((+prefs.turn || 100) / 10) * 10));
const turnOf = s => Math.ceil(+num(s) / turnSize()) || 1;
const turnName = t => `#${String((t - 1) * turnSize() + 1).padStart(2, '0')}–#${t * turnSize()}`;
let turning = '';
/** Runs fn for all, some at a time. Gives back what went wrong. */
async function few(list, width, fn) {
  const rest = [...list], bad = [];
  await Promise.all(Array.from({ length: width }, async () => { while (rest.length) { const x = rest.shift(); try { await fn(x); } catch (e) { bad.push(`#${num(x.serial)}: ${e.message}`); } } }));
  return bad;
}
/** The phones of a turn that are online */
const turnPhones = t => devices.filter(d => d.state === 'device' && vpns.has(d.serial) && turnOf(d.serial) === t).map(d => d.serial);
/** Selects a turn and nothing else; the second click takes it out again. */
function pickTurn(t) {
  const list = turnPhones(t), now = chosen();
  if (!list.length) return toast(`${turnName(t)}: all are off. Right-click to switch them on.`, true);
  setSel(new Set(list.length === now.length && list.every(s => selected.has(s)) ? [] : list));
}
function renderTurns() {
  const all = [...vpns.values()], by = new Map();
  all.forEach(v => { if (+num(v.serial)) { const t = turnOf(v.serial); by.set(t, [...(by.get(t) || []), v]); } });
  // with more than ten there is something to divide, also if all are in one turn just now
  $('turns').hidden = by.size < 2 && all.length <= 10;
  const size = turnSize(), slider = $('turnSize');
  $('turnCount').textContent = `(${size})`;
  if (+slider.value !== size) slider.value = size;
  slider.disabled = !!turning || makingHere.size > 0;
  slider.title = slider.disabled ? 'Not while phones are being switched or made' : '';
  // drawn anew only when something is different, or a click could fall between
  const picked = chosen(), isPicked = t => { const l = turnPhones(t); return l.length > 0 && l.length === picked.length && l.every(s => selected.has(s)); };
  const key = JSON.stringify([size, !!turning, [...by].map(([t, l]) => [t, l.length, l.filter(v => v.on).length, isPicked(t)])]);
  if ($('turnList').dataset.key === key) return;
  $('turnList').dataset.key = key;
  $('turnList').replaceChildren(...[...by].sort((a, b) => a[0] - b[0]).map(([t, l]) => {
    const on = l.filter(v => v.on).length;
    return h('button', { class: 'group-item turn' + (isPicked(t) ? ' active' : ''), title: `Select ${turnName(t)}. Right-click for more`, onclick: () => pickTurn(t),
      oncontextmenu: e => { e.preventDefault(); const el = e.currentTarget, box = el.getBoundingClientRect(); openMenu(e.clientX || box.left + 30, e.clientY || box.bottom, [turnName(t), ['Select', () => setSel(new Set(turnPhones(t))), turnPhones(t).length ? '' : 'None of them is online'], ['Only these on, all others off…', () => takeTurn(t), turning ? 'Phones are being switched already' : '']], el); } }, h('span', {}, turnName(t)), h('span', { class: 'turn-on' }, on ? `${on} of ${l.length} on` : `${l.length} off`));
  }));
}
$('turnCount').onclick = () => { const open = $('turnPick').hidden; $('turnPick').hidden = !open; $('turnCount').setAttribute('aria-expanded', open); if (open) $('turnSize').focus(); };
$('turnSize').oninput = e => { savePrefs({ turn: +e.target.value }); renderTurns(); };
const switchOff = (list, step = () => {}) => { let n = 0; return few(list, 8, async v => { await post(`/instances/${v.name}/off`); step(++n); }); };
async function takeTurn(t) {
  if (turning) return toast('Phones are being switched already', true);
  await refreshVpn();
  const all = [...vpns.values()], mine = all.filter(v => turnOf(v.serial) === t).sort((a, b) => num(a.serial) - num(b.serial)), others = all.filter(v => v.on && turnOf(v.serial) !== t), start = mine.filter(v => !v.on);
  if (!others.length && !start.length) return toast(`${turnName(t)} is on already`);
  if (!await ask(`Switch to ${turnName(t)}?`, `${others.length} phones go off, together with their VPN. Apps on them stop; accounts and files stay.\n${start.length} phones go on. Those with a VPN may get another IP address.\n\nKeep this page open until it is done.`, 'Switch')) return;
  if (turning) return;
  turning = turnName(t);
  renderTurns();
  let halt = false, n = 0;
  const line = h('b', {}, 'Switching off…'), log = h('div', { class: 'results', role: 'status' }, line), stop = btn('Stop', () => { halt = true; stop.disabled = true; });
  const dlg = dialog(`Switching to ${turnName(t)}`, [log, h('div', { class: 'dlg-actions' }, stop, btn('Hide', () => dlg.close()))]);
  try {
    // first all off: the VPN connections have to be free
    let bad = await switchOff(others, k => { line.textContent = `Switching off: ${k} of ${others.length}`; });
    await refreshDevices(); await refreshVpn();
    if (bad.length) halt = true;
    else line.textContent = `Switching on: 0 of ${start.length}`;
    bad.push(...await few(halt ? [] : start, 8, async v => { if (halt) return; await post(`/instances/${v.name}/start`); await reconnect(v.serial); line.textContent = `Switching on: ${++n} of ${start.length}`; }));
    line.className = bad.length || halt ? 'bad' : 'good';
    line.textContent = bad.length ? `${n} of ${start.length} phones went on` : halt ? `Stopped. ${n} of ${start.length} phones went on.` : `${turnName(t)} is on`;
    log.append(...bad.map(b => h('p', { class: 'bad' }, b)));
    toast(line.textContent, bad.length > 0);
  } finally { turning = ''; stop.remove(); await refreshDevices(); await refreshVpn(); }
}
async function powerAction(list, action) {
  const off = action === 'off';
  const text = `${list.map(label).join(', ')}\n\n` + (off ? 'Apps on these phones stop. A Droid can be started again under Connected phones; its VPN goes off with it.' : 'Apps on these phones stop, and the phones start again.');
  if (!await ask(off ? 'Switch off?' : 'Reboot?', text, off ? 'Switch off' : 'Reboot')) return;
  toast(off ? 'Switching off…' : 'Rebooting…');
  await runAll(off ? 'Off' : 'Reboot', list, async s => { if (off && vpns.has(s)) return post(`/instances/${vpns.get(s).name}/off`); const network = s.includes(':'); await act(s, 'power', { action }); if (!off && network) await reconnect(s); });
  refreshDevices();
}

// ── APK, files ──
async function installApk(list) {
  const files = await pickFiles({ accept: '.apk,application/vnd.android.package-archive' });
  for (const f of files) { toast(`Installing ${f.name}…`); await runAll(`Install ${f.name}`, list, s => api(url(s, 'apk'), { method: 'POST', body: f })); }
}
const pushFile = (s, file, path) => api(`${url(s, 'file')}?path=${encodeURIComponent(path)}`, { method: 'POST', body: file });
const join = (dir, name) => dir.replace(/\/+$/, '') + '/' + name;
const human = n => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
function filesDialog() {
  let s = firstPhone(), path = '/sdcard', turn = 0;
  if (!s) return toast('No phone is online', true);
  const input = h('input', { class: 'dlg-input', 'aria-label': 'Folder' }), body = h('tbody');
  const fail = e => toast(e.message, true);
  const load = async next => {
    const mine = ++turn;
    path = next || path; input.value = path;
    body.replaceChildren(h('tr', {}, h('td', { colSpan: 4 }, 'Loading…')));
    let rows;
    try {
      const out = await sh(s, `cd ${q(path)} && { stat -c '%s|%Y|%F|%n' -- * 2>/dev/null; true; }`);
      rows = out.split('\n').filter(l => l.split('|').length >= 4).map(l => { const [sz, at, kind, ...n] = l.split('|'); return { size: +sz, at: +at, dir: kind === 'directory', name: n.join('|') }; });
    } catch (e) { if (mine === turn) body.replaceChildren(h('tr', {}, h('td', { colSpan: 4, class: 'bad' }, e.message))); return; }
    if (mine !== turn) return;
    rows.sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name));
    body.replaceChildren(...rows.map(f => {
      const full = join(path, f.name);
      const get = async () => { try { const r = await fetch(`${url(s, 'file')}?path=${encodeURIComponent(full)}`); if (!r.ok) throw new Error((await r.json()).error); save(f.name, await r.blob()); } catch (e) { fail(e); } };
      return h('tr', {}, h('td', {}, h('button', { class: 'link', onclick: () => f.dir ? load(full) : get() }, (f.dir ? '📁 ' : '') + f.name)),
        h('td', {}, f.dir ? '' : human(f.size)), h('td', {}, new Date(f.at * 1000).toLocaleString()),
        h('td', { class: 'app-acts' }, !f.dir && h('button', { class: 'app-a', onclick: get }, 'Download'),
          h('button', { class: 'app-a dng', onclick: async () => { if (await ask('Delete?', `${full}\non ${label(s)}`, 'Delete')) { try { await sh(s, `rm -r -- ${q(full)}`); } catch (e) { fail(e); } load(); } } }, 'Delete')));
    }));
    if (!rows.length) body.replaceChildren(h('tr', {}, h('td', { colSpan: 4, class: 'muted' }, 'This folder is empty')));
  };
  input.onkeydown = e => { if (e.key === 'Enter') load(input.value.trim() || '/'); };
  const upload = async () => { for (const f of await pickFiles()) { try { await pushFile(s, f, join(path, f.name)); toast(`Copied ${f.name}`); } catch (e) { fail(e); } } load(); };
  const mkdir = async () => { const n = await askText('New folder', { yes: 'Create' }); if (n) { try { await sh(s, `mkdir -- ${q(join(path, n))}`); } catch (e) { fail(e); } load(); } };
  dialog('Files', [h('div', { class: 'row' }, phoneSelect(s, v => { s = v; load(); }), btn('Up', () => load(path.replace(/\/[^/]*\/*$/, '') || '/')), input, btn('Refresh', () => load())),
    h('div', { class: 'row' }, btn('Upload files', upload, 'btn-primary'), btn('New folder', mkdir)),
    h('table', { class: 'app-tbl' }, h('thead', {}, h('tr', {}, ['Name', 'Size', 'Changed', ''].map(x => h('th', {}, x)))), body)], { wide: true });
  load();
}
function distributeDialog(list) {
  let files = [];
  const info = h('div', { class: 'muted' }, 'No files chosen'), dir = h('input', { class: 'dlg-input', value: '/sdcard/Download', 'aria-label': 'Folder on the phones' });
  const take = async folder => { const f = await pickFiles({ folder }); if (f.length) { files = f; info.textContent = `${f.length} ${f.length === 1 ? 'file' : 'files'}, ${human(f.reduce((n, x) => n + x.size, 0))}`; } };
  const go = async e => {
    const root = dir.value.trim();
    if (!files.length) return toast('Choose files first', true);
    if (!root.startsWith('/')) return toast('The folder must start with /', true);
    e.target.disabled = true;
    const name = f => f.webkitRelativePath || f.name;
    const dirs = [...new Set(files.map(f => join(root, name(f)).replace(/\/[^/]*$/, '')))];
    const ok = await runAll('Distribute', list, async s => {
      await sh(s, `mkdir -p -- ${dirs.map(q).join(' ')}`);
      for (const f of files) await pushFile(s, f, join(root, name(f)));
    });
    e.target.disabled = false;
    if (ok) d.close();
  };
  const d = dialog('Distribute files', [who(list), h('div', { class: 'row' }, btn('Choose files', () => take(false)), btn('Choose a folder', () => take(true)), info),
    h('label', { class: 'muted' }, 'Folder on the phones', dir), h('div', { class: 'dlg-actions' }, btn('Cancel', () => d.close()), btn('Copy to phones', go, 'btn-primary'))]);
}

// ── ADB commands ──
const COMMANDS = [['Battery', 'dumpsys battery'], ['Memory', 'dumpsys meminfo'], ['App in front', 'am stack list'], ['Installed apps', 'pm list packages -3'], ['Disk space', 'df -h /data'], ['Screen size', 'wm size'], ['Properties', 'getprop'], ['Uptime', 'uptime']];
function adbDialog(list) {
  const input = h('input', { class: 'dlg-input', placeholder: 'dumpsys battery', 'aria-label': 'Command' }), out = h('div', { class: 'results' }), lib = h('div', { class: 'row' });
  const run = async () => {
    const command = input.value.trim().replace(/^adb\s+shell\s+/, '');
    if (!command) return;
    const rows = list.map(s => { const pre = h('pre', {}, 'Running…'); return { s, pre, el: h('div', { class: 'result' }, h('b', {}, label(s)), pre) }; });
    out.replaceChildren(...rows.map(r => r.el));
    await Promise.all(rows.map(async r => {
      try { const x = await act(r.s, 'shell', { command }); r.pre.textContent = x.output || (x.ok ? '(no output)' : '(failed without a message)'); r.pre.classList.toggle('bad', !x.ok); }
      catch (e) { r.pre.textContent = e.message; r.pre.classList.add('bad'); }
    }));
  };
  const draw = () => lib.replaceChildren(...COMMANDS.map(([n, c]) => h('button', { class: 'app-a', title: c, onclick: () => { input.value = c; run(); } }, n)),
    ...(prefs.commands || []).map(c => h('span', {}, h('button', { class: 'app-a', onclick: () => { input.value = c; run(); } }, c),
      h('button', { class: 'app-a dng', title: 'Remove', onclick: () => { savePrefs({ commands: prefs.commands.filter(x => x !== c) }); draw(); } }, '×'))));
  const keep = () => { const c = input.value.trim(); if (c && !(prefs.commands || []).includes(c)) { savePrefs({ commands: [...(prefs.commands || []), c] }); draw(); } };
  input.onkeydown = e => { if (e.key === 'Enter') run(); };
  draw();
  dialog('ADB shell', [who(list), h('div', { class: 'row' }, input, btn('Run', run, 'btn-primary'), btn('Save', keep)), lib, out], { wide: true });
}

// ── Apps ──
function appsDialog() {
  let s = firstPhone(), apps = [], turn = 0;
  if (!s) return toast('No phone is online', true);
  const search = h('input', { class: 'dlg-input', placeholder: 'Search packages...' }), system = h('input', { type: 'checkbox' }), all = h('input', { type: 'checkbox', checked: chosen().length > 1 });
  const front = h('div', { class: 'app-fg' }), body = h('tbody');
  const list = () => all.checked ? chosen() : [s];
  const does = async (p, action, name) => {
    const to = list();
    if (!to.length) return toast('Select one or more online phones first', true);
    if ((action === 'clear' || action === 'uninstall') && !await ask(`${name}?`, `${p}\non ${to.map(label).join(', ')}\n\n${action === 'clear' ? 'All data of the app is deleted.' : 'The app and its data are deleted.'}`, name)) return;
    await runAll(`${name} ${p}`, to, x => act(x, 'app-action', { package: p, action }));
    load();
  };
  const draw = () => {
    const text = search.value.toLowerCase(), rows = apps.filter(a => a.package.toLowerCase().includes(text));
    body.replaceChildren(...rows.map(a => h('tr', {}, h('td', {}, a.package), h('td', {}, a.version || '—'), h('td', { class: 'app-acts' },
      [['start', 'Start'], ['stop', 'Stop'], ['clear', 'Clear'], ['uninstall', 'Uninstall']].map(([x, n]) => h('button', { class: 'app-a' + (x === 'uninstall' ? ' dng' : ''), onclick: () => does(a.package, x, n) }, n))))));
    if (!rows.length) body.replaceChildren(h('tr', {}, h('td', { colSpan: 3, class: 'muted' }, apps.length ? 'No package matches' : 'No apps installed. Use APK to add one, or show system apps.')));
  };
  const load = async () => {
    const mine = ++turn;
    foreground(s).then(f => { if (mine === turn) front.textContent = 'Foreground: ' + (f || '—'); }, () => {});
    try { const got = await act(s, 'packages' + (system.checked ? '?system=1' : '')); if (mine === turn) { apps = got; draw(); } }
    catch (e) { if (mine === turn) body.replaceChildren(h('tr', {}, h('td', { colSpan: 3, class: 'bad' }, e.message))); }
  };
  search.oninput = draw; system.onchange = load;
  dialog('App Manager', [h('div', { class: 'app-toolbar' }, phoneSelect(s, v => { s = v; load(); }), search,
    h('label', { class: 'app-chk' }, system, 'System apps'), h('label', { class: 'app-chk' }, all, 'Apply to all selected')),
  front, h('table', { class: 'app-tbl' }, h('thead', {}, h('tr', {}, ['Package', 'Version', 'Actions'].map(x => h('th', {}, x)))), body)], { wide: true });
  load();
}

// ── Scripts and recordings ──
const SAMPLE = '# One step per line\nhome\nwait 1\nscroll up\n';
const scripts = () => prefs.scripts || [];
/** Come with the page. They are copied into the editor and never changed; what is saved is a script of the user. */
const TEMPLATES = [
  { name: 'Fill in a form', text: `# Finds the fields by what they are called, and waits up to 30 seconds for each
url https://httpbin.org/forms/post
# The welcome message of FOSS Browser, if it is there
click? OK
fill Customer name = Budi Santoso
fill Telephone = 08123456789
fill E-mail address = budi@example.com
click Medium
click Submit order
` },
  { name: 'Search the web', text: `# css: takes any CSS selector, #1 is the first field on the page
url https://duckduckgo.com
click? OK
fill css:[name=q] = berita hari ini
key enter
wait 5
scroll up
` },
  { name: 'Read a page', text: `# Big pages need longer to load
url https://www.detik.com
click? OK
wait 20
scroll up
wait 3
scroll up
wait 3
scroll up
` },
  { name: 'Open an app', text: `# Opens TikTok Lite, makes sure that it is in front, and goes home again
open com.zhiliaoapp.musically.go
expect com.zhiliaoapp.musically.go
wait 10
home
` },
  { name: 'Tap and type', text: `# Positions are percent of the screen: from the left, from the top
tap 50% 8%
wait 1
text Hello
key enter
` },
];
function scriptsDialog(open) {
  let current = open || scripts()[0]?.name || '', used = null, stop = null, failed = [];
  const name = h('input', { class: 'dlg-input', placeholder: 'Name', 'aria-label': 'Name' }), text = h('textarea', { class: 'dlg-input', 'aria-label': 'Steps', spellcheck: false });
  const side = h('div', { class: 'list' }), out = h('div', { class: 'results' }), targetsLine = h('div', { class: 'muted' });
  const pick = n => { current = n; used = null; const x = scripts().find(y => y.name === n); name.value = x?.name || ''; text.value = x?.text || SAMPLE; draw(); };
  /** A template goes into the editor as a new script, with a name that is free. */
  const use = async t => {
    const from = scripts().find(x => x.name === current)?.text ?? used ?? SAMPLE;
    if (text.value !== from && !await ask('Replace the text?', 'What you changed in the editor is not saved.', 'Replace')) return;
    let n = t.name;
    for (let i = 2; scripts().some(x => x.name === n); i++) n = `${t.name} ${i}`;
    current = ''; used = t.text; name.value = n; text.value = t.text; draw();
  };
  const draw = () => side.replaceChildren(h('div', { class: 'list-head' }, 'My scripts'), ...scripts().map(x => h('button', { class: 'group-item' + (x.name === current ? ' active' : ''), onclick: () => pick(x.name) }, x.name)), h('button', { class: 'group-item', onclick: () => pick('') }, '+ New script'),
    h('div', { class: 'list-head' }, 'Templates'), ...TEMPLATES.map(t => h('button', { class: 'group-item' + (used === t.text ? ' active' : ''), title: 'Copy it into the editor', onclick: () => use(t) }, t.name)));
  const keep = () => {
    const n = name.value.trim();
    if (!n) return toast('Give the script a name', true);
    try { parse(text.value); } catch (e) { return toast(e.message, true); }
    if (n !== current && scripts().some(x => x.name === n)) return toast('There is already a script with this name', true);
    savePrefs({ scripts: [...scripts().filter(x => x.name !== current && x.name !== n), { name: n, text: text.value }] });
    current = n; draw(); toast('Saved');
  };
  const remove = async () => { if (current && await ask('Delete script?', current, 'Delete')) { savePrefs({ scripts: scripts().filter(x => x.name !== current) }); pick(scripts()[0]?.name || ''); } };
  const run = async list => {
    let steps;
    try { steps = parse(text.value); } catch (e) { return toast(e.message, true); }
    if (!list.length) return toast('Select one or more online phones first', true);
    stop = new AbortController();
    failed = [];
    runBtn.disabled = true; stopBtn.hidden = false; retryBtn.hidden = true;
    const rows = list.map(s => { const st = h('span', { class: 'muted' }, 'Waiting'); return { s, st, el: h('div', { class: 'result' }, h('b', {}, label(s)), ' ', st) }; });
    out.replaceChildren(...rows.map(r => r.el));
    await Promise.all(rows.map(async r => {
      let i = 0;
      try {
        for (; i < steps.length; i++) { stop.signal.throwIfAborted(); r.st.textContent = `Step ${i + 1} of ${steps.length}: ${steps[i].line}`; await STEPS[steps[i].op](r.s, steps[i].args, stop.signal, steps[i].rest); }
        r.st.textContent = `Done, ${steps.length} steps`; r.st.className = 'good';
      } catch (e) {
        failed.push(r.s); r.st.className = 'bad';
        r.st.textContent = e.name === 'AbortError' ? `Stopped at step ${i + 1}` : `Step ${i + 1}, ${steps[i].line}: ${e.message}`;
      }
    }));
    runBtn.disabled = false; stopBtn.hidden = true; retryBtn.hidden = !failed.length;
  };
  const runBtn = btn('Run on selected', () => run(chosen()), 'btn-primary'), stopBtn = btn('Stop', () => stop.abort(), 'btn-danger'), retryBtn = btn('Retry failed', () => run([...failed]));
  stopBtn.hidden = retryBtn.hidden = true;
  targetsLine.textContent = `${chosen().length} selected`;
  dialog('Scripts', [h('div', { class: 'split' }, side, h('div', { class: 'dlg-body' }, name, text,
    h('div', { class: 'muted' }, 'Steps: fill Name = text · click Name · click? Name (only if exactly this is there) · open, close, expect (package) · wait (seconds) · tap x y · swipe x y x y ms · scroll up/down/left/right · key name · text … · url … · shell … · home · back. Positions are pixels or percent.'),
    h('div', { class: 'row' }, runBtn, stopBtn, retryBtn, btn('Save', keep), btn('Delete', remove), targetsLine), out))], { wide: true, onclose: () => stop?.abort() });
  pick(current);
}
function startRecording() {
  const s = focusS || chosen()[0];
  if (!s) return toast('Select a phone to record on', true);
  recording = { lines: [], at: Date.now() };
  openFocus(s);
  toast('Use the phone in the focus window. Press Stop when you are done.');
}
function stopRecording() {
  const { lines } = recording;
  recording = null;
  updateSync();
  if (!lines.length) return toast('Nothing was recorded', true);
  const name = `Recording ${new Date().toLocaleString()}`;
  savePrefs({ scripts: [...scripts(), { name, text: lines.join('\n') }] });
  scriptsDialog(name);
}
// ── Agents: Claude Code reads what is on a phone and says what to look at next. The page carries it out, and only ever reads. ──
const AGENT_APPS = { 'TikTok Lite': 'com.zhiliaoapp.musically.go', 'FOSS Browser': 'de.baumann.browser' };
const AGENTS_AT_ONCE = 4;
/** What an agent never taps, whatever it was told: things that speak, count or agree in the name of the user. */
const HANDS_OFF = /^(un)?(like|follow|send|post|publish|upload|reply|repost|share|message|dislike|comment|subscribe|gift|buy|pay|order|checkout|delete|report|block|agree|accept|allow|confirm|log ?in|sign ?(in|up)|register|continue with|suka|sukai|ikuti|kirim|unggah|balas|bagikan|pesan|beli|bayar|hapus|laporkan|blokir|setuju|terima|izinkan|masuk|daftar|lanjutkan dengan)(?![\p{L}\p{N}])/iu;
/** The user wants agents to get past terms and cookie questions by themselves. Only the whole phrase: “Accept” on a request of somebody is not it. */
const TERMS = /^(i )?(agree|accept|setuju|terima)( all| semua)?( cookies| terms)?(,? ?(and|&|dan) (continue|lanjut(kan)?))?$/iu;
/** "Comments", "128 comments" and "Read or add comments" open the list, and are fine. */
const OPENS = /^(read or add |view |see |lihat |baca )?(all |semua )?([\d.,]+[kmbrtj]* ?)?(more |lainnya )?(comments|komentar|replies|balasan)\b(?! ?(\.\.\.|…))/iu;
const SPEAKS = /add (a )?comment|write a|say something|tulis|tambah(kan)? komentar|leave a (comment|reply)/i;
const SEARCHES = /search|cari|telusuri/i;
/** A number alone may be the one under a heart */
const COUNT = /^[\d.,]+ ?(k|m|b|rb|jt)?( (likes?|shares?|saves?|suka)\b.*)?$/iu;
/** TikTok has no names for its buttons, only the numbers under them, from top to bottom: likes, comments, (saves,) shares. */
function nameCounts(list) {
  const n = list.filter(t => COUNT.test(t.text)).sort((a, b) => a.y - b.y), column = n.filter(t => Math.abs(t.x - n[0].x) < 12);
  if (column.length < 3 || column.length > 4) return list;
  const what = column.length === 4 ? ['likes', 'comments', 'saves', 'shares'] : ['likes', 'comments', 'shares'];
  return list.map(t => column.includes(t) ? { ...t, text: `${t.text} ${what[column.indexOf(t)]}` } : t);
}
const nameOfThing = t => [t.text, t.desc, t.hint].filter(Boolean).join(' / ').replace(/\s+/g, ' ').trim();
function mayTap(t) {
  const names = [t.text, t.desc, t.hint].filter(Boolean).map(x => x.replace(/^[^\p{L}\p{N}]+/u, ''));
  if (!names.length) return false;
  // the address field of a browser leads away from the page
  if (t.field && /\burl\b|address|alamat/i.test(names.join(' '))) return false;
  if (t.field) return SEARCHES.test([...names, t.id].join(' ')) && !names.some(x => SPEAKS.test(x));
  if (names.some(x => COUNT.test(x))) return false;
  return names.every(x => OPENS.test(x) || TERMS.test(x.trim()) || !HANDS_OFF.test(x) && !SPEAKS.test(x));
}
/** Runs inside the web page: what is in view, as pieces of text with their places */
function webLook() {
  const out = [], done = new Set(), H = innerHeight, W = innerWidth;
  const add = (el, text, more = {}) => {
    const r = el.getBoundingClientRect(), c = getComputedStyle(el), x = r.left + r.width / 2, y = r.top + Math.min(r.height, 60) / 2;
    if (!text || done.has(el) || r.width < 4 || r.height < 4 || c.visibility === 'hidden' || x < 0 || x > W || y < 0 || y > H) return;
    done.add(el); out.push({ text: text.slice(0, 600), x, y, ...more });
  };
  const own = el => el.innerText?.replace(/\s+/g, ' ').trim();
  /** An icon without a name is called what its code calls it. Like, share and so on too, so that they are known and left alone. */
  const icon = el => {
    const alt = el.querySelector('img[alt]')?.alt.trim(), code = [el, ...el.querySelectorAll('*')].slice(0, 8).map(e => `${e.id} ${e.getAttribute('class') || ''} ${e.getAttribute('href') || ''} ${e.getAttribute('onclick') || ''}`).join(' ').toLowerCase();
    const word = /like|share|follow|send|submit|login|delete|report|comment|search|cari|close|menu/.exec(code)?.[0];
    return alt || (word ? `${word === 'comment' ? 'comments' : word === 'submit' ? 'send' : word} (icon)` : '');
  };
  for (const el of document.querySelectorAll('body *')) {
    if (out.length > 160) break;
    if (el.closest('script,style,noscript,svg') || [...done].some(d => d !== el && d.contains(el))) continue;
    if (el.matches('input,textarea,[contenteditable=true],[contenteditable=""]')) { if (!/^(hidden|password)$/.test(el.type)) add(el, el.value || el.placeholder || el.getAttribute('aria-label') || el.name || 'field', { field: true, desc: el.getAttribute('aria-label') || '', hint: el.placeholder || '', id: `${el.name} ${el.id} ${el.type}` }); continue; }
    if (el.matches('a,button,summary,[role=button],[role=link],[role=tab]')) { add(el, own(el) || el.getAttribute('aria-label') || el.title || icon(el), { tap: true, desc: el.getAttribute('aria-label') || '' }); continue; }
    if ([...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim()) && !el.querySelector('a,button,input,textarea')) add(el, own(el));
  }
  return out;
}
/** What an agent sees: the page if a web page is in front, the window of the app otherwise. */
async function agentLook(s) {
  const nodes = await screenNodes(s);
  if (nodes.some(n => /WebView/.test(n.cls))) {
    let r = null;
    // null: the browser does not say anything about its page. That is so for a moment when it starts, and for good if it was started before this phone learnt it.
    for (let i = 0; i < 3 && !r; i++) {
      if (i) await sleep(2000);
      try { r = await askWeb(s, 'Runtime.evaluate', { expression: `(${webLook})()`, returnByValue: true }); } catch (e) { if (/has just learnt/.test(e.message)) break; throw e; }
    }
    if (!r) return null;
    if (r.result.value?.length) return r.result.value.map(t => ({ ...t, web: true }));
  }
  return nameCounts(nodes.filter(n => n.on && (n.text || n.desc || n.hint)).map(n => ({ ...n, field: /EditText|AutoComplete/.test(n.cls) })).slice(0, 200));
}
async function agentTap(s, t) {
  if (!mayTap(t)) throw new Error(`An agent does not tap “${nameOfThing(t).slice(0, 60)}”`);
  if (!t.web) return sh(s, `input tap ${t.x} ${t.y}`);
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await askWeb(s, 'Input.dispatchMouseEvent', { type, x: t.x, y: t.y, ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 }) });
}
async function askClaude(role, model, question, signal) {
  const r = JSON.parse(await api('/agent', { json: { role, model, question }, signal }));
  if (r.is_error || !r.structured_output) throw new Error(`Claude Code: ${String(r.result || r.subtype || 'no answer').slice(0, 200)}`);
  return r.structured_output;
}
const flat = t => (t || '').replace(/\s+/g, ' ').trim().toLowerCase();

/** What agents were given to do since the page was opened. A job belongs to one phone or to many; a phone has one agent at a time. */
const jobs = [];
const active = a => /^(waiting|running|paused)$/.test(a.state);
const working = (j = null) => (j ? [j] : jobs).some(x => x.agents.some(active));
const writing = j => j.note.endsWith('…');
const jobOf = s => jobs.findLast(j => j.agents.some(a => a.s === s));
const agentOf = s => jobOf(s)?.agents.find(a => a.s === s);
const agentOn = s => { const a = agentOf(s); return !!a && active(a); };
const ROBOT = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2"><rect x="4" y="8" width="16" height="11" rx="3"/><path d="M12 8V4M9 13v1M15 13v1"/></svg>';
/** In the header of each phone: coloured while an agent works there, grey otherwise */
function agentButton(s) {
  const el = h('button', { class: 'agent', data: { agent: s }, onclick: e => { e.stopPropagation(); agentOptions(s); }, ondblclick: e => e.stopPropagation() });
  el.innerHTML = ROBOT;
  markAgent(el);
  return el;
}
function markAgent(el) {
  const a = agentOf(el.dataset.agent), on = !!a && active(a);
  el.classList.toggle('on', on);
  el.classList.toggle('needs', a?.state === 'paused');
  el.title = !on ? 'Agent: off' : a.state === 'paused' ? `Agent needs you: ${a.now}` : a.state === 'waiting' ? 'Agent: waiting for its turn' : `Agent: on. ${a.now}`;
  el.setAttribute('aria-label', el.title);
}
function tell(j) { document.querySelectorAll('[data-agent]').forEach(markAgent); j.changed(); }
/** The agent of one phone: what it is doing, or what it could do */
const agentOptions = s => { const j = jobOf(s); if (j && (agentOn(s) || writing(j))) jobDialog(j); else if (isOn(s)) agentDialog([s]); else toast('This phone is not online', true); };
function agentMenu() {
  const list = chosen(), j = jobs.findLast(x => (working(x) || writing(x)) && (!list.length || x.agents.some(a => list.includes(a.s))));
  if (j && (!list.length || list.every(s => agentOn(s) || writing(jobOf(s) || { note: '' })))) jobDialog(j); else withSel(agentDialog);
}
async function runAgent(j, a) {
  const signal = a.stop.signal, pack = AGENT_APPS[j.app], done = a.log = [];
  const say = text => { a.now = text; tell(j); };
  const start = async () => { if (j.url) await act(a.s, 'url', { url: j.url }); else await act(a.s, 'app-action', { package: pack, action: 'start' }); await sleep(5000); };
  let bad = 0, again = 0, slow = 0;
  await start();
  for (a.step = 1; a.step <= j.steps; a.step++) {
    signal.throwIfAborted();
    try {
      let things = [];
      if (await foreground(a.s) !== pack) { done.push('The app was not in front and was opened again'); await start(); }
      try {
        things = await agentLook(a.s);
        // the bar of the browser is there before the page is
        if (things && pack === AGENT_APPS['FOSS Browser'] && things.every(t => !t.web && /^https?:\/\//.test(t.text)) && slow < 8) throw new Error('the page does not answer');
        slow = 0;
      } catch (e) {
        if (!/does not answer/.test(e.message) || slow++ > 7) throw e;
        say('Halaman masih dimuat'); await sleep(3000); a.step--;
        continue;
      }
      if (!things) {
        if (again++ > 1) { const e = new Error('The page in the browser of this phone cannot be read. x86 Droids and phones that are not Droids do not show it to agents.'); e.final = true; throw e; }
        say('Browser dimulai ulang supaya isi halamannya bisa dibaca');
        done.push('The browser was started again, so that its page can be read');
        await act(a.s, 'app-action', { package: await foreground(a.s), action: 'stop' });
        await sleep(3000); await start(); a.step--;
        continue;
      }
      const screen = things.map((t, i) => `[${i + 1}]${t.field ? ' (field)' : ''} ${nameOfThing(t).slice(0, 600)}`).join('\n');
      const p = await askClaude('pilot', j.model, `TASK: find comments about: ${j.topic}\n${a.words ? `SEARCH FOR: ${a.words}\n` : ''}APP: ${j.app}\nSTEP ${a.step} of ${j.steps}, ${a.found} comments found so far\nDONE SO FAR:\n${done.slice(-14).join('\n') || 'nothing'}\nSCREEN\n${screen || '(nothing that can be read)'}\nEND OF SCREEN`, signal);
      signal.throwIfAborted();
      // only what really is on the screen counts
      const all = flat(things.map(nameOfThing).join(' '));
      for (const f of p.found) {
        const t = flat(f.text);
        if (t.length < 3 || !all.includes(t) || j.comments.some(c => flat(c.text) === t && flat(c.author) === flat(f.author))) continue;
        j.comments.push({ ...f, from: a.s }); a.found++;
      }
      say(p.why);
      const t = things[p.n - 1];
      let what = p.do;
      if (p.do === 'done') { a.state = 'done'; return; }
      if (p.do === 'need_user') {
        a.state = 'paused'; tell(j);
        await new Promise((go, no) => { a.go = go; signal.addEventListener('abort', () => no(signal.reason), { once: true }); });
        a.state = 'running'; what = 'The user took care of it';
      } else if (p.do === 'tap') { if (!t) throw new Error('There is no such line'); what = `tap “${nameOfThing(t).slice(0, 60)}”`; await agentTap(a.s, t); }
      else if (p.do === 'search') {
        const field = things.find(x => x.field && mayTap(x));
        if (!field || !p.text) throw new Error('There is no search field on this screen');
        what = `search “${p.text}”`;
        await agentTap(a.s, field); await sleep(700);
        await sh(a.s, `input keyevent 123 ${Array(60).fill(67).join(' ')}`);
        await type(a.s, p.text.replace(/\s+/g, ' ').slice(0, 100)); await key(a.s, 'enter'); await sleep(2500);
      } else if (p.do === 'down' || p.do === 'up') await swipe(a.s, ...(p.do === 'down' ? ['50%', '75%', '50%', '35%'] : ['50%', '35%', '50%', '75%']), '400');
      else if (p.do === 'back') await key(a.s, 'back');
      else if (p.do === 'open') await start();
      done.push(`${a.step}. ${what}`); bad = 0;
      await sleep(p.do === 'wait' ? 4000 : 1800);
    } catch (e) {
      if (e.name === 'AbortError' || e.final || signal.aborted || ++bad > 3) throw e;
      done.push(`${a.step}. refused or failed: ${e.message}`);
      await sleep(1500);
    }
  }
  a.state = 'done'; say('All steps are used');
}
let atWork = 0;
async function runJob(j) {
  await Promise.all(j.agents.map(async a => {
    while (atWork >= AGENTS_AT_ONCE && !a.stop.signal.aborted) await sleep(500);
    if (a.stop.signal.aborted) { a.state = 'stopped'; return tell(j); }
    atWork++; a.state = 'running'; tell(j);
    try { await runAgent(j, a); } catch (e) { a.state = a.stop.signal.aborted ? 'stopped' : 'failed'; if (a.state === 'failed') a.now = e.message; } finally { atWork--; }
    tell(j);
  }));
  if (j.comments.length) await writeReport(j); else { j.note = 'No comments about this were found.'; tell(j); }
}
async function writeReport(j) {
  j.note = 'Claude is writing the report…'; tell(j);
  // against first: those are what a reply is for
  const list = j.comments.map((c, id) => ({ id, ...c })).sort((a, b) => (b.stance === 'against') - (a.stance === 'against')).slice(0, 250);
  try {
    j.report = await askClaude('report', j.model, `TOPIC: ${j.topic}\nVIEW OF THE USER: ${j.view || 'not given'}\nDRAFTS: ${j.drafts ? 'yes' : 'no'}\nCOMMENTS\n${list.map(c => JSON.stringify({ id: c.id, stance: c.stance, argument: c.argument, text: c.text })).join('\n')}\nEND OF COMMENTS`);
    j.note = '';
    savePrefs({ reports: [{ at: Date.now(), topic: j.topic, comments: j.comments, report: j.report }, ...(prefs.reports || [])].slice(0, 5) });
  } catch (e) { j.note = `The report failed: ${e.message}`; }
  tell(j);
}
const copyText = async t => { try { await navigator.clipboard.writeText(t); toast('Copied'); } catch { toast('The browser did not allow copying', true); } };
const STANCE = { against: ['Against', 'bad'], for: ['For', 'good'], neutral: ['Neutral', 'muted'] };
function reportView({ comments, report }) {
  const quote = c => h('div', { class: 'quote' }, h('span', { class: STANCE[c.stance][1] }, STANCE[c.stance][0]), ` ${c.author ? c.author + ': ' : ''}${c.text}`);
  const n = k => comments.filter(c => c.stance === k).length;
  return [
    h('b', {}, `${comments.length} comments: ${n('against')} against, ${n('for')} for, ${n('neutral')} neutral`),
    report && h('p', { style: 'white-space:pre-line' }, report.summary),
    report?.arguments.length > 0 && h('b', {}, 'Arguments'),
    ...(report?.arguments || []).map(a => { const list = a.comments.map(i => comments[i]).filter(Boolean); return h('details', { class: 'result' }, h('summary', {}, `${a.argument} (${list.length})`), ...list.map(quote)); }),
    report?.drafts.length > 0 && h('b', {}, 'Draft replies'),
    report?.drafts.length > 0 && h('div', { class: 'muted' }, 'Nothing is sent. Edit what you like, copy it, and post it yourself from your own account.'),
    ...(report?.drafts || []).filter(d => comments[d.comment]).map(d => { const t = h('textarea', { class: 'dlg-input draft', 'aria-label': 'Draft reply' }); t.value = d.reply; return h('div', { class: 'result' }, quote(comments[d.comment]), t, btn('Copy', () => copyText(t.value))); }),
    h('details', { class: 'result' }, h('summary', {}, 'All comments'), ...comments.map(quote)),
  ].filter(Boolean);
}
function agentDialog(list) {
  const taken = list.filter(agentOn);
  list = list.filter(s => !agentOn(s));
  if (!list.length) return jobDialog(jobOf(taken[0]));
  const was = { app: 'TikTok Lite', model: 'sonnet', steps: 40, drafts: true, topic: '', view: '', words: '', url: '', ...prefs.agent };
  const field = (tag, k, more = {}) => { const e = h(tag, { class: 'dlg-input', ...more }); e.value = was[k]; return e; };
  const pick = (k, options, name) => { const e = h('select', { class: 'dlg-input', 'aria-label': name }, options.map(([v, t]) => h('option', { value: v }, t))); e.value = was[k]; return e; };
  const topic = field('input', 'topic', { placeholder: 'For example: criticism of vegetarians', 'aria-label': 'Topic' });
  const view = field('textarea', 'view', { class: 'dlg-input draft', placeholder: 'What you think about it. The drafts follow this.', 'aria-label': 'Your view' });
  const words = field('textarea', 'words', { class: 'dlg-input draft', placeholder: 'vegetarian\nvegan protein', 'aria-label': 'Search words' });
  const app = pick('app', Object.keys(AGENT_APPS).map(x => [x, x]), 'App'), address = field('input', 'url', { placeholder: 'https://… (page to start from)', 'aria-label': 'Address' });
  const model = pick('model', [['sonnet', 'Claude Sonnet'], ['haiku', 'Claude Haiku (cheapest)'], ['opus', 'Claude Opus (best)']], 'Model');
  const steps = pick('steps', [20, 40, 80, 150].map(n => [n, `${n} steps`]), 'Steps');
  const drafts = h('input', { type: 'checkbox' }); drafts.checked = was.drafts;
  const web = () => { address.hidden = app.value !== 'FOSS Browser'; }; app.onchange = web; web();
  const old = prefs.reports || [], last = list.length === 1 ? jobOf(list[0]) : jobs.at(-1);
  const go = () => {
    const v = { topic: topic.value.trim(), view: view.value.trim(), words: words.value, app: app.value, url: address.value.trim(), model: model.value, steps: +steps.value, drafts: drafts.checked };
    if (!v.topic) return toast('Say what the agents should look for', true);
    if (v.app === 'FOSS Browser' && !/^https?:\/\/\S+$/.test(v.url)) return toast('Give the address of the page to start from', true);
    if (v.app !== 'FOSS Browser') v.url = '';
    savePrefs({ agent: v });
    const each = v.words.split('\n').map(x => x.trim()).filter(Boolean);
    const j = { ...v, comments: [], report: null, note: '', changed() {}, agents: list.map((s, i) => ({ s, words: each[i % each.length] || '', state: 'waiting', now: '', step: 0, found: 0, stop: new AbortController() })) };
    if (list.some(agentOn)) return toast('An agent works on one of these phones already', true);
    jobs.push(j); d.close(); jobDialog(j); runJob(j); tell(j);
  };
  const d = dialog('Agent: research and reply drafts', [
    h('div', { class: 'muted' }, `Runs on ${list.length === 1 ? label(list[0]) : `${list.length} selected phones, ${AGENTS_AT_ONCE} at a time`}.${taken.length ? ` ${taken.length} more have an agent already.` : ''} An agent only reads: it never comments, likes, follows, sends or logs in.`),
    h('label', {}, 'What to look for', topic), h('label', {}, 'Your view', view),
    h('label', {}, 'Search words, one per line. Each phone takes the next one', words),
    h('div', { class: 'row' }, app, model, steps), address,
    h('label', { class: 'row' }, drafts, 'Write drafts of replies for me to check'),
    h('div', { class: 'muted' }, 'Uses your Claude Code account: about one question per step for each phone. Keep this page open while agents work.'),
    h('div', { class: 'row' }, btn('Start', go, 'btn-primary'), last && btn('Last run', () => { d.close(); jobDialog(last); })),
    old.length > 0 && h('b', {}, 'Earlier reports'),
    old.length > 0 && h('div', { class: 'list' }, old.map(r => h('button', { class: 'group-item', onclick: () => dialog(r.topic, [h('div', { class: 'results' }, reportView(r))], { wide: true }) }, `${new Date(r.at).toLocaleString()} · ${r.topic}`))),
  ], { wide: true });
}
function jobDialog(j) {
  const rows = h('div', { class: 'results' }), out = h('div', { class: 'results' }), bar = h('div', { class: 'row' });
  const WORD = { waiting: 'Waiting', running: 'Working', paused: 'Needs you', done: 'Done', stopped: 'Stopped', failed: 'Failed' };
  let shownReport;
  const draw = () => {
    rows.replaceChildren(...j.agents.map(a => h('div', { class: 'result' }, h('b', {}, label(a.s)), ' ',
      h('span', { class: a.state === 'failed' || a.state === 'paused' ? 'bad' : a.state === 'done' ? 'good' : 'muted' }, WORD[a.state]),
      h('span', { class: 'muted' }, ` · step ${Math.min(a.step, j.steps)} of ${j.steps} · ${a.found} comments${a.words ? ' · ' + a.words : ''}`), h('div', {}, a.now),
      a.log?.length > 0 && h('details', { ontoggle: e => { a.open = e.target.open; }, open: !!a.open }, h('summary', { class: 'muted' }, 'Steps'), h('pre', {}, a.log.join('\n'))),
      a.state === 'paused' && h('div', { class: 'row' }, btn('Open the phone', () => { d.close(); openFocus(a.s); }), btn('Continue', () => a.go(), 'btn-primary')),
      /^(waiting|running|paused)$/.test(a.state) && btn('Stop', () => { a.stop.abort(); if (a.state === 'waiting') a.state = 'stopped'; tell(j); }))));
    bar.replaceChildren(...[working(j) && btn('Stop all', () => { j.agents.forEach(a => a.stop.abort()); }, 'btn-danger'),
      !working(j) && !writing(j) && btn('New task', () => { d.close(); agentDialog(j.agents.map(a => a.s).filter(isOn)); }, 'btn-primary'),
      !working(j) && !j.report && j.comments.length > 0 && !writing(j) && btn('Write the report again', () => writeReport(j)), h('span', { class: 'muted' }, j.note)].filter(Boolean));
    // what is being edited in a draft stays
    if (shownReport !== (j.report || j.comments.length)) { shownReport = j.report || j.comments.length; out.replaceChildren(...(j.comments.length ? reportView(j) : [])); }
  };
  const d = dialog(`Agent: ${j.topic}`, [bar, rows, out], { wide: true, onclose: () => { j.changed = () => {}; } });
  j.changed = draw; draw();
}

function actionsDialog() {
  const go = fn => () => { d.close(); fn(); };
  const one = fn => go(() => { const s = firstPhone(); s ? fn(s) : toast('No phone is online', true); });
  const d = dialog('Actions', [
    h('div', { class: 'row' }, btn('● Record actions', go(startRecording), 'btn-primary'), h('span', { class: 'muted' }, 'Records what you do in the focus window. Recordings are saved as scripts.')),
    h('b', {}, 'On the selected phones'),
    h('div', { class: 'quick' }, btn('Open URL', go(() => withSel(openUrl))), btn('Rotate', go(() => withSel(l => runAll('Rotate', l, s => act(s, 'rotate'))))),
      btn('Close app', go(() => withSel(l => runAll('Close app', l, s => act(s, 'close'))))), btn('Close all apps', go(() => withSel(l => runAll('Close all apps', l, s => act(s, 'close-all'))))),
      btn('Set test IMEI', go(() => withSel(setImei))), btn('Delete Droids', go(() => withSel(l => deletePhones(l.filter(x => vpns.has(x)).map(x => vpns.get(x).name)))), 'btn-danger')),
    h('b', {}, 'On one phone'),
    h('div', { class: 'quick' }, btn('Device info', one(infoDialog)), btn('Logcat', one(s => logDialog(s))), btn('Crashes', one(s => logDialog(s, true)))),
    scripts().length > 0 && h('b', {}, 'Saved scripts and recordings'),
    h('div', { class: 'list' }, scripts().map(x => h('button', { class: 'group-item', onclick: go(() => scriptsDialog(x.name)) }, x.name)))], { wide: true });
}
async function openUrl(list) {
  let u = await askText('Open URL', { placeholder: 'https://...', yes: 'Open' });
  if (!u) return;
  if (!/^[a-z][\w+.-]*:/i.test(u)) u = 'https://' + u;
  runAll('Open URL', list, s => act(s, 'url', { url: u }));
}
async function setImei(list) {
  const v = await askText('Test IMEI', { placeholder: '15 digits', yes: 'Set' });
  if (v) runAll('Test IMEI', list, s => act(s, 'test-imei', v));
}

// ── Info, log ──
async function infoDialog(s) {
  const box = h('div', {}, 'Loading…');
  dialog(`Device info ${label(s)}`, [box, h('div', { class: 'row' }, btn('Logcat', () => logDialog(s)), btn('Crashes', () => logDialog(s, true)))]);
  try { box.replaceChildren(h('table', { class: 'info-tbl' }, h('tbody', {}, Object.entries({ serial: s, ...await act(s, 'info') }).map(([k, v]) => h('tr', {}, h('td', {}, k.replaceAll('_', ' ')), h('td', {}, v)))))); }
  catch (e) { box.replaceChildren(h('p', { class: 'bad' }, e.message)); }
}
function logDialog(s, crashes = false) {
  let text = '';
  const out = h('div', { class: 'logcat-out', style: 'height:55vh;flex:none' }), find = h('input', { class: 'dlg-input', placeholder: 'Filter lines' });
  const draw = () => { const f = find.value.toLowerCase(), lines = text.split('\n').filter(l => l.toLowerCase().includes(f)); out.textContent = lines.slice(-3000).join('\n') || (crashes ? 'No crashes in the log' : 'No lines'); out.scrollTop = out.scrollHeight; };
  const load = async () => { out.textContent = 'Loading…'; try { const r = await act(s, crashes ? 'crashes' : 'logcat'); text = Array.isArray(r) ? r.join('\n') : r; draw(); } catch (e) { out.textContent = e.message; } };
  find.oninput = draw;
  dialog(`${crashes ? 'Crashes' : 'Logcat'} ${label(s)}`, [h('div', { class: 'row' }, find, btn('Refresh', load), btn('Save', () => save(`logcat-${num(s)}.txt`, new Blob([text])))), out], { wide: true });
  load();
}
async function screenshots(list) {
  const at = new Date().toISOString().slice(0, 19).replaceAll(':', '-');
  await runAll('Screenshot', list, async s => {
    const r = await fetch('/screen/' + dev(s).transport, { cache: 'no-store' });
    if (!r.ok) throw new Error((await r.json()).error);
    save(`phone-${num(s)}-${at}.png`, await r.blob());
  });
}

// ── Connect ──
const connect = async address => { await post('/connect', { address, code: '' }); await refreshDevices(); };
function addUsbDialog() {
  const list = h('div', { class: 'results' });
  const scan = async () => {
    await refreshDevices();
    const usb = devices.filter(d => !d.serial.includes(':'));
    list.replaceChildren(...usb.map(d => h('div', { class: 'result' }, h('b', {}, d.model), ` ${d.serial} — `, h('span', { class: d.state === 'device' ? 'good' : 'bad' }, d.state === 'device' ? 'ready' : d.state === 'unauthorized' ? 'tap Allow on the phone' : d.state))));
    if (!usb.length) list.replaceChildren(h('p', { class: 'muted' }, 'No USB phone found yet.'));
  };
  const field = (placeholder, name) => h('input', { class: 'dlg-input', placeholder, 'aria-label': name || placeholder });
  const addr = field('192.168.1.20:5555', 'Address'), pairAddr = field('Pairing address'), code = field('6-digit code');
  const attempt = (what, fn) => async () => { try { await fn(); toast(`${what}: done`); scan(); } catch (e) { toast(`${what}: ${e.message}`, true); } };
  dialog('Add phones', [h('ol', { style: 'padding-left:18px' }, h('li', {}, 'On the phone, open Settings › About phone and tap Build number seven times.'), h('li', {}, 'In Developer options, switch on USB debugging.'), h('li', {}, 'Plug in the cable and tap Allow on the phone.')),
    h('div', { class: 'row' }, btn('Look for phones', scan, 'btn-primary')), list,
    h('b', {}, 'Over Wi-Fi'), h('div', { class: 'row' }, addr, btn('Connect', attempt('Connect', () => connect(addr.value.trim())))),
    h('div', { class: 'row' }, pairAddr, code, btn('Pair', attempt('Pair', () => post('/pair', { address: pairAddr.value.trim(), code: code.value.trim() }))))]);
  scan();
}
const SIZES = [['480x854x213', '480 × 854 (light)'], ['540x960x240', '540 × 960'], ['720x1280x320', '720 × 1280 (sharp)'], ['1080x1920x480', '1080 × 1920 (heavy)'], ['800x1280x213', '800 × 1280 (tablet)']];
/** Makes new Tinydroids in Docker. What was chosen is there the next time, except the proxy, which can have a password in it. */
// ── A page that is closed while it makes phones: the server still finishes those it was asked for, and they belong in the group too ──
const makingHere = new Set();
function adoptPhones() {
  const left = (readPrefs().adding || []).filter(a => !makingHere.has(a.id));
  if (!left.length) return;
  const assign = { ...readPrefs().assign };
  let some = false;
  for (const a of left.reverse()) for (const s of vpns.keys()) if (!a.had.includes(s) && !(s in assign) && groups().some(g => g.id === a.into)) { assign[s] = a.into; some = true; }
  // another window may still be making them, so this counts from its last phone
  const old = a => Date.now() - a.at > 600000 && !makingHere.has(a.id), over = left.some(old);
  if (some || over) savePrefs({ ...(some ? { assign } : {}), ...(over ? { adding: (readPrefs().adding || []).filter(a => !old(a)) } : {}) });
  if (some) render();
}
/** Phones that are on and were never connected to adb have no tile, and nobody would know of them. One that was here and was disconnected by hand stays so. */
const connectedOnce = new Set();
function connectLeft() {
  devices.forEach(d => connectedOnce.add(d.serial));
  if (!devicesKnown || makingHere.size || turning) return;
  const left = [...vpns.values()].filter(v => v.on && !v.to && !busy(v.serial) && !connectedOnce.has(v.serial));
  left.forEach(v => connectedOnce.add(v.serial));
  if (left.length) few(left, 8, v => reconnect(v.serial, 20));
}
addEventListener('beforeunload', e => { if (makingHere.size || jobs.some(j => working(j) || writing(j))) e.preventDefault(); });
async function addTinyDialog(into = 'ungrouped') {
  let apps = [];
  try { apps = await api('/apps'); } catch {}
  const was = { kind: 'arm64', size: SIZES[0][0], fps: '60', locale: '', sim: '', budget: '', net: true, landscape: false, safe: false, auto: false, ...prefs.newPhone };
  const pick = (value, list) => h('select', { class: 'app-sel' }, list.map(([v, t]) => h('option', { value: v, selected: v === value }, t)));
  const text = (value, placeholder, more) => h('input', { class: 'dlg-input', value, placeholder, ...more });
  const check = on => h('input', { type: 'checkbox', checked: on });
  const kind = (v, name, what) => h('label', { class: 'kind' }, h('input', { type: 'radio', name: 'kind', value: v, checked: was.kind === v }), h('b', {}, name), h('p', {}, what));
  const kinds = h('div', { class: 'kinds', role: 'radiogroup', 'aria-label': 'Type' }, kind('arm64', 'ARM64', 'Fast on this Mac: video at 25–31 fps. New, tested for a short time only.'), kind('x86', 'x86', 'Through Rosetta: video at 6–12 fps. The type of your first phones.'));
  const count = text(1, '', { type: 'number', min: 1 }), size = pick(was.size, SIZES), fps = pick(was.fps, [['20', '20'], ['30', '30'], ['60', '60'], ['dynamic', 'Dynamic, up to 60']]);
  const group = pick(into, [['ungrouped', 'Ungrouped'], ...groups().map(g => [g.id, g.name])]);
  const vpn = pick('none', [['none', 'No VPN'], ...vpnCountries.map(c => [c, countryName(c)]).sort((a, b) => a[1].localeCompare(b[1]))]);
  const locale = pick(was.locale, [['', 'Default'], ['id-ID', 'Indonesia'], ['en-US', 'English (US)'], ['en-AU', 'English (Australia)'], ['en-GB', 'English (UK)'], ['ms-MY', 'Melayu'], ['zh-CN', '中文'], ['ja-JP', '日本語'], ['ko-KR', '한국어'], ['th-TH', 'ไทย'], ['vi-VN', 'Tiếng Việt']]);
  const sim = text(was.sim, 'None, or id, my, au…', { maxLength: 2 }), proxy = text('', 'http://user:password@host:3128'), budget = text(was.budget, '50', { type: 'number', min: 20, max: 8192 }), apk = h('input', { class: 'dlg-input', type: 'file', multiple: true, accept: '.apk,application/vnd.android.package-archive' });
  const few10 = check(was.few === true), share = check(was.share !== false), net = check(was.net), landscape = check(was.landscape), safe = check(was.safe), auto = check(was.auto);
  const ready = apps.map(name => [name, check(!(was.without || []).includes(name))]);
  const field = (name, el) => h('label', {}, name, el), box = (el, name) => h('label', { class: 'app-chk' }, el, name);
  const log = h('div', { class: 'results', role: 'status' });
  const create = btn('Create', async () => {
    const [width, height, dpi] = size.value.split('x').map(Number), n = Math.round(+count.value), files = [...apk.files], into = group.value;
    const set = { kind: kinds.querySelector(':checked').value, fps: fps.value, locale: locale.value, sim: sim.value.trim().toLowerCase(), net: net.checked, landscape: landscape.checked, safe: safe.checked, auto: auto.checked };
    if (!(n >= 1)) { log.replaceChildren(h('p', { class: 'bad' }, 'Choose how many phones.')); return; }
    const why = noRoom(into, n);
    if (why) { log.replaceChildren(h('p', { class: 'bad' }, why + ' Choose fewer phones or another group.')); return; }
    // measured with 62 and 145 phones: 11 MB each on the home screen (4 in the phone, 7 for Docker around it), 40 for a VPN connection;
    // Docker and its Linux take 1400 themselves, which the numbers of the containers do not show
    const now = loads.at(-1)?.all, need = n * 11 + (vpn.value === 'none' ? 0 : share.checked ? Math.ceil(n / 25) : n) * 40, free = now?.length ? (Math.max(...now.map(c => c.limit)) - now.reduce((a, c) => a + c.used, 0)) / 2 ** 20 - now.length * 7 - 1400 : Infinity;
    if (n > 10 && !await ask(`Create ${n} phones?`, `Several are made at a time${vpn.value === 'none' ? '' : share.checked ? ', and up to 25 have one VPN connection together' : ', and each that is on takes one of the connections that your Proton plan allows'}. ${few10.checked ? `No more than ${turnSize()} stay on: when a group of ${turnSize()} is full, it goes off, also the phones that are on now. ` : ''}Keep this page open until it is done. Only some of them can play video at the same time.\n\nThey take about ${gb(need * 2 ** 20)} of RAM before you open apps.${need > free * .7 ? ` That is too much: Docker has ${gb(free * 2 ** 20)} left.` : ''}`, 'Create')) return;
    const shares = vpn.value !== 'none' && share.checked;
    const install = ready.filter(([, on]) => on.checked).map(([name]) => name);
    savePrefs({ newPhone: { ...set, few: few10.checked, share: share.checked, without: apps.filter(a => !install.includes(a)), size: size.value, budget: budget.value } });
    create.disabled = true;
    let halt = false;
    const stop = btn('Stop after these', () => { halt = true; stop.disabled = true; }), total = h('b', {}, `0 of ${n} ready`);
    log.replaceChildren(h('div', { class: 'row' }, total, n > 1 && stop));
    // Before a group is more than full: waits for the phones that are being made, then switches off all of other groups
    let on = [...vpns.values()].filter(v => v.on).length, making = 0, gate = Promise.resolve();
    const room = line => gate = gate.then(async () => {
      if (on >= turnSize()) {
        line.textContent = 'Waiting for the other phones…';
        while (making > 0) await sleep(100);
        await refreshDevices(); await refreshVpn();
        const mine = Math.ceil(nextNumber(shares) / turnSize()), all = [...vpns.values()].filter(v => v.on), rest = all.filter(v => turnOf(v.serial) !== mine);
        if (all.length >= turnSize() && rest.length) {
          line.textContent = `Switching off ${rest.length} phones first…`;
          const bad = await switchOff(rest);
          await refreshDevices(); await refreshVpn();
          if (bad.length) throw new Error(bad[0]);
        }
        on = [...vpns.values()].filter(v => v.on).length;
      }
      on++; making++;
    });
    const id = Date.now();
    makingHere.add(id);
    if (into !== 'ungrouped') savePrefs({ adding: [...(readPrefs().adding || []), { id, at: id, into, had: [...vpns.keys()] }] });
    // eight at a time
    let next = 0, done = 0;
    const work = async () => { while (next < n && !halt) {
      const i = next++;
      const line = h('span', {}, 'Creating…'), row = h('div', { class: 'result' }, h('b', {}, `Phone ${i + 1} of ${n} `), line);
      log.firstChild.after(row);
      try {
        if (few10.checked) await room(line);
        line.textContent = 'Creating…';
        const made = await post('/instances', { ...set, share: shares ? vpn.value : '', width, height, dpi, budget: +budget.value || 0, proxy: proxy.value.trim() });
        savePrefs({ assign: { ...readPrefs().assign, [made.serial]: into }, adding: (readPrefs().adding || []).map(a => a.id === id ? { ...a, at: Date.now() } : a) });
        render();
        line.textContent = `${droid(made.name)} is starting…`;
        await reconnect(made.serial);
        if (vpn.value !== 'none' && !shares) { line.textContent = `${droid(made.name)}: connecting to ${countryName(vpn.value)}…`; await refreshVpn(); await changeVpn(made.serial, vpn.value); }
        for (const name of install) { line.textContent = `${droid(made.name)}: installing ${name}…`; await act(made.serial, 'default-app', { name }); }
        for (const f of files) { line.textContent = `${droid(made.name)}: installing ${f.name}…`; await api(url(made.serial, 'apk'), { method: 'POST', body: f }); }
        total.textContent = `${++done} of ${n} ready`;
        line.className = 'good';
        line.textContent = `Ready: ${droid(made.name)}`;
      } catch (e) { line.className = 'bad'; line.textContent = e.message; halt = true; }
      finally { if (few10.checked) making--; }
    } };
    await Promise.all(Array.from({ length: 8 }, work));
    makingHere.delete(id);
    savePrefs({ adding: (readPrefs().adding || []).filter(a => a.id !== id) });
    stop.remove();
    create.disabled = false;
  }, 'btn-primary');
  const dlg = dialog('Add Droid', [kinds,
    h('div', { class: 'new-grid' }, field('How many', count), field('Group', group), field('Screen', size), field('Frames per second', fps), field('Language', locale), field('SIM card country', sim), field('Proton VPN', vpn)),
    h('div', { class: 'new-grid', style: 'grid-template-columns:1fr' }, ready.length > 0 && h('div', { class: 'row' }, ready.map(([name, on]) => box(on, `Install ${name}`))), field('Install more APKs', apk)),
    h('div', { class: 'row' }, box(share, 'With a VPN: up to 25 phones share one connection and its IP address')),
    h('div', { class: 'row' }, box(few10, `Keep no more than ${turnSize()} phones on. Full groups go off, with their VPN`)),
    h('details', {}, h('summary', {}, 'More options'), h('div', { class: 'new-grid' }, field('HTTP proxy', proxy), field('Memory goal (MB)', budget),
      box(net, 'Internet access'), box(landscape, 'Hold it lying'), box(auto, 'Start together with Docker'), box(safe, 'Write data to the disk at once'))),
    log, h('div', { class: 'dlg-actions' }, btn('Close', () => dlg.close()), create)]);
}
async function adbKeyDialog() {
  const area = h('textarea', { class: 'dlg-input', readOnly: true, value: 'Loading…', 'aria-label': 'Public key' });
  const waiting = devices.filter(d => d.state === 'unauthorized');
  dialog('ADB key & access', [h('p', {}, 'Phones trust this computer by its public key. A phone asks once; tap Always allow. To take access away, use Revoke USB debugging authorizations on the phone.'), area,
    h('div', { class: 'row' }, btn('Copy key', async () => { try { await navigator.clipboard.writeText(area.value); toast('Key copied'); } catch { area.select(); } }, 'btn-primary')),
    h('p', { class: waiting.length ? 'bad' : 'muted' }, waiting.length ? `Waiting for permission: ${waiting.map(d => d.serial).join(', ')}` : 'No phone is waiting for permission.')]);
  try { area.value = await api('/adb-key'); } catch { area.value = 'There is no key yet. adb makes one when the first phone is connected.'; }
}
function phonesDialog() {
  const body = h('tbody');
  const attempt = (what, fn) => async e => { e.target.disabled = true; try { await fn(); toast(`${what}: done`); } catch (x) { toast(`${what}: ${x.message}`, true); } draw(); };
  const draw = async () => {
    await refreshDevices();
    let off = [];
    try { off = (await api('/instances')).filter(i => !isOn(i.serial)); } catch {}
    const small = (text, onclick) => h('button', { class: 'app-a', onclick }, text);
    body.replaceChildren(...devices.map(d => h('tr', {}, h('td', {}, `#${num(d.serial)} ${nameOf(d)}`), h('td', {}, d.serial), h('td', { class: d.state === 'device' ? 'good' : 'bad' }, d.state === 'device' ? 'online' : d.state),
      h('td', { class: 'app-acts' }, d.state === 'device' && [small('Focus', () => { dlg.close(); openFocus(d.serial); }), small('Info', () => infoDialog(d.serial)), small('Logcat', () => logDialog(d.serial))],
        vpns.has(d.serial) && small('Delete', async () => { await deletePhones([vpns.get(d.serial).name]); draw(); }),
        d.serial.includes(':') && small('Disconnect', attempt('Disconnect', () => post('/disconnect', { address: d.serial, code: '' })))))),
    ...off.map(i => h('tr', {}, h('td', {}, droid(i.name) + (i.kind && ` (${i.kind})`)), h('td', {}, i.serial), h('td', { class: 'muted' }, i.state === 'running' ? 'not connected' : 'off'),
      h('td', { class: 'app-acts' }, small(i.state === 'running' ? 'Connect' : 'Start', attempt(droid(i.name), async () => { if (i.state !== 'running') await post(`/instances/${i.name}/start`); await reconnect(i.serial); })), small('Delete', async () => { await deletePhones([i.name]); draw(); })))));
    if (!body.children.length) body.append(h('tr', {}, h('td', { class: 'muted' }, 'No phones')));
  };
  const dlg = dialog('Connected phones', [h('table', { class: 'app-tbl' }, h('thead', {}, h('tr', {}, ['Phone', 'Address', 'State', ''].map(x => h('th', {}, x)))), body), h('div', { class: 'row' }, btn('Refresh', draw), btn('Add phones', addUsbDialog))], { wide: true });
  draw();
}

// ── Settings, help ──
function settingsDialog() {
  const auto = h('input', { type: 'checkbox', checked: prefs.autoRefresh !== false, onchange: e => savePrefs({ autoRefresh: e.target.checked }) });
  const rate = h('select', { class: 'app-sel', onchange: e => savePrefs({ wall: +e.target.value }) }, [[0, 'Live'], [500, 'Twice a second'], [1000, 'Every second'], [3000, 'Every 3 seconds']].map(([v, t]) => h('option', { value: v, selected: v === wallMs() }, t)));
  const quality = h('select', { class: 'app-sel', onchange: e => { savePrefs({ quality: e.target.value }); updateSync(); } }, [['live', 'Live 60 fps (Droid)'], ['fast', 'Fast'], ['normal', 'Normal'], ['saver', 'Saver']].map(([v, t]) => h('option', { value: v, selected: v === (prefs.quality || 'live') }, t)));
  const d = dialog('Settings', [h('label', { class: 'row' }, auto, 'Refresh the screens in the wall'), h('label', { class: 'row' }, 'Wall refresh', rate), h('label', { class: 'row' }, 'Focus window', quality),
    h('p', { class: 'muted' }, 'Settings, groups, scripts and the selection are kept in this browser.'),
    h('div', { class: 'row' }, btn('Reset all', async () => { if (await ask('Reset?', 'Groups, scripts, saved commands and settings in this browser are deleted.', 'Reset')) { localStorage.removeItem(PREFS); location.href = '/'; } }, 'btn-danger'), btn('Close', () => d.close()))]);
}
function helpDialog() {
  const rows = [['Click a tile', 'Select the phone. Toolbar buttons act on all selected phones'], ['Double-click a tile', 'Focus window'], ['Double-click the header of a tile', 'Agent of that phone. Its robot is coloured while an agent works'], ['Shift-click a number on the left', 'Select all from the last number you clicked up to this one. If that click took a phone out, the block is taken out'], ['Drag a tile', 'Move it, or all selected, to a group'], ['Right-click a number on the left', 'Restart, VPN, move to a group, install, switch off and more, for this phone or for all selected if it is one of them'], ['Right-click a group', 'Add Droids to it, select its phones, rename or delete it'], ['⌘/Ctrl + A', 'Select all online phones of the open group'], ['Esc', 'Close the dialog or the focus window'],
    ['← ↑ → ↓', 'Swipe the phone'], ['Recent, then ↑', 'Close the app on every synced phone'], ['⌘/Ctrl + V', 'Type the text of the clipboard on the phone'], ['⌘/Ctrl + C', 'Copy text from the phone'], ['Letters, Enter, Backspace', 'Keyboard of the phone'], ['Right-click', 'Back']];
  dialog('Help & shortcuts', [h('table', { class: 'info-tbl' }, h('tbody', {}, rows.map(([k, v]) => h('tr', {}, h('td', {}, h('kbd', {}, k)), h('td', {}, v))))),
    h('p', { class: 'muted' }, 'In Live, the keyboard goes straight to the Droid viewer, where the arrow keys are arrow keys. Sync, scripts, recordings and small screen control send their input through adb, to every app. A phone that says “is not debuggable” still runs an older Droid: reboot it to start the new one.')]);
}

// ── Toolbar and sidebar ──
const DO = {
  home: () => withSel(l => runAll('Home', l, s => key(s, 'home'))), back: () => withSel(l => runAll('Back', l, s => key(s, 'back'))),
  apk: () => withSel(installApk), files: filesDialog, distribute: () => withSel(distributeDialog), text: () => withSel(typeDialog),
  adb: () => withSel(adbDialog), apps: appsDialog, scripts: () => scriptsDialog(), agent: agentMenu, actions: actionsDialog, screenshot: () => withSel(screenshots),
  screenOff: () => withSel(l => screenPower(l, false)), screenOn: () => withSel(l => screenPower(l, true)),
  reboot: () => withSel(l => powerAction(l, 'reboot')), off: () => withSel(l => powerAction(l, 'off')),
  addTiny: addTinyDialog, addUsb: addUsbDialog, adbKey: adbKeyDialog, phones: phonesDialog, settings: settingsDialog, help: helpDialog,
};
document.querySelectorAll('[data-do]').forEach(b => { b.onclick = () => DO[b.dataset.do](); });
$('toggleSync').onclick = () => { syncOn = !syncOn; savePrefs({ sync: syncOn }); updateSync(); };
$('toggleSmall').onclick = () => { smallOn = !smallOn; savePrefs({ small: smallOn }); render(); };
const tileSize = px => $('deviceTiles').style.setProperty('--tile-w', px + 'px');
$('tileSize').oninput = e => { tileSize(e.target.value); savePrefs({ tileSize: +e.target.value }); };
$('searchInput').oninput = $('filterInput').oninput = render;

// ── Keyboard ──
const editing = e => /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName);
const topDialog = () => [...document.querySelectorAll('.dlg-overlay')].pop();
let typed = '', typedTimer = 0;
function flush() { clearTimeout(typedTimer); if (typed) { const t = typed; typed = ''; send(targets(), typeLine(t)); } }
document.addEventListener('keydown', e => {
  const cmd = e.metaKey || e.ctrlKey;
  if (e.key === 'Escape') {
    if (topDialog()) topDialog().close(); else if (!$('fRecents').hidden) $('fRecents').hidden = true; else if (focusS && !solo) closeFocus(); else return;
    return e.preventDefault();
  }
  if (editing(e) || topDialog()) return;
  if (cmd && e.key.toLowerCase() === 'a') { e.preventDefault(); return selectAll(); }
  if (!focusS) return;
  if (cmd && e.key.toLowerCase() === 'c' && !String(getSelection())) { e.preventDefault(); return copyFromPhone(); }
  if (cmd || e.altKey || e.isComposing) return;
  const arrow = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' }[e.key], other = { Enter: 'enter', Backspace: 'delete', Tab: null }[e.key];
  const onButton = e.target.tagName === 'BUTTON';
  if (arrow) { e.preventDefault(); if (arrow === 'up' && !$('fRecents').hidden) return $('fRecents').closeFirst?.(); flush(); send(targets(), `scroll ${arrow}`); }
  else if (other && !(onButton && e.key === 'Enter')) { e.preventDefault(); flush(); send(targets(), `key ${other}`); }
  else if (e.key.length === 1 && !(onButton && e.key === ' ')) { e.preventDefault(); typed += e.key; clearTimeout(typedTimer); typedTimer = setTimeout(flush, 250); }
});
document.addEventListener('paste', e => {
  if (editing(e) || topDialog() || !focusS) return;
  const text = e.clipboardData.getData('text/plain');
  if (text) { e.preventDefault(); flush(); send(targets(), typeLine(text)); }
});
// Another window of this page changed the selection, the groups or sync
addEventListener('storage', e => {
  if (e.key !== PREFS) return;
  prefs = readPrefs(); selected = new Set(prefs.selected || []); syncOn = !!prefs.sync; smallOn = !!prefs.small;
  render();
});

// ── Start ──
if (prefs.tileSize) { $('tileSize').value = prefs.tileSize; tileSize(prefs.tileSize); }
if (solo) document.body.classList.add('solo');
refreshDevices().then(() => { if (solo) openFocus(solo); });
(async () => { for (;;) { await sleep(4000); if (!document.hidden) await refreshDevices(); if (focusS && !dev(focusS) && !solo) closeFocus(); if (solo && !focusS && isOn(solo)) openFocus(solo); } })();

#!/bin/sh
# install.sh [--x86]: makes everything that Farmdroid needs. What is there already is left alone, so it can be run again.
# --x86 also builds the program for x86 Droids. They cannot show web pages.
set -eu
cd "$(dirname "$0")"; root=$PWD
x86=; [ "${1:-}" = --x86 ] && x86=1
PATH="$HOME/.blood/bin:$PATH"; export PATH
say() { printf '\n== %s\n' "$*"; }
sum() { if command -v shasum >/dev/null; then shasum -a 256 "$1"; else sha256sum "$1"; fi | cut -d' ' -f1; }
# fetch URL SHA256 FILE: a file counts only if it is the right one
fetch() {
  [ -f "$3" ] && [ "$(sum "$3")" = "$2" ] && return
  curl -fL --retry 3 -o "$3.part" "$1"
  [ "$(sum "$3.part")" = "$2" ] || { rm -f "$3.part"; echo "$1 is not the file that was expected"; exit 1; }
  mv "$3.part" "$3"
}

say "Programs"
bad=
command -v docker >/dev/null || bad="$bad
  Docker:  https://orbstack.dev/ or https://www.docker.com/products/docker-desktop/"
command -v adb >/dev/null || bad="$bad
  adb:     brew install android-platform-tools   (Linux: sudo apt install adb)"
command -v blood >/dev/null || bad="$bad
  Blood:   curl -fsSL https://blood-lang.org/install.sh | sh"
[ -z "$bad" ] || { echo "Install these first, then run install.sh again:$bad"; exit 1; }
docker info >/dev/null 2>&1 || { echo "Docker is installed but not running. Start it, then run install.sh again."; exit 1; }
echo "Docker, adb and Blood are there"
mkdir -p .build adb_monitor/bin adb_monitor/apps

say "System image of Android 11 (38 MB)"
if [ ! -d src/image/system ]; then
  fetch https://github.com/zhinea/tinydroid/releases/download/v0.11.5/tinydroid-v0.11.5-linux-x86_64.tar.xz \
    ea4dda0ab312f455ba64d6c276074c3736fa8a7643086c8d2b88c5ec30207730 .build/tinydroid.tar.xz
  rm -rf .build/image; mkdir .build/image; tar -xf .build/tinydroid.tar.xz -C .build/image
  found=$(find .build/image -type d -name image -path '*/image/*' | head -1)
  [ -d "$found/system" ] || { echo "There is no system image in the package"; exit 1; }
  mv "$found" src/image; rm -rf .build/image
fi
echo src/image

# build TARGET FILE: in a container, from a copy of src/, so that nothing but Docker is needed
build() {
  docker run --rm -v "$root/src:/src:ro" -v "$root/patches:/patches:ro" -v "$root/adb_monitor/bin:/out" -v farmdroid-cargo:/cache -e T="$1" -e F="$2" rust:1-bookworm sh -ec '
    mkdir /w; cd /src; tar --exclude=./image --exclude=./target --exclude=./.docker-data --exclude=./.git -cf - . | tar -xf - -C /w; cd /w
    git apply /patches/arm64.patch
    if [ "$T" != "$(rustc -vV | sed -n "s/^host: //p")" ]; then
      case $T in x86_64*) p="gcc-x86-64-linux-gnu libc6-dev-amd64-cross"; c=x86_64-linux-gnu-gcc;; *) p="gcc-aarch64-linux-gnu libc6-dev-arm64-cross"; c=aarch64-linux-gnu-gcc;; esac
      apt-get update -qq; apt-get install -y -qq $p >/dev/null; rustup target add $T
      # only for the target: what runs while building is linked for this computer
      t=$(echo $T | tr - _); export CC_$t=$c CARGO_TARGET_$(echo $t | tr a-z A-Z)_LINKER=$c
    fi
    CARGO_HOME=/cache/home cargo build --profile quick -p tinydroid --target $T --target-dir /cache/target
    cp /cache/target/$T/quick/tinydroid /out/$F.new; mv /out/$F.new /out/$F'
}
say "Tinydroid for ARM64 (some minutes the first time)"
[ -f adb_monitor/bin/tinydroid-arm64 ] || build aarch64-unknown-linux-gnu tinydroid-arm64
echo adb_monitor/bin/tinydroid-arm64
if [ -n "$x86" ]; then
  say "Tinydroid for x86"
  [ -f src/target/quick/tinydroid ] || { build x86_64-unknown-linux-gnu tinydroid-x86; mkdir -p src/target/quick; mv adb_monitor/bin/tinydroid-x86 src/target/quick/tinydroid; }
  echo src/target/quick/tinydroid
fi

say "Container for the phones, with Chromium (1.2 GB)"
docker build -q -t farmdroid-phone:1 adb_monitor/image

say "FOSS Browser, from F-Droid"
fetch https://f-droid.org/repo/de.baumann.browser_162.apk d21708690e2e3ccea584e64b628b8f0d162843089eba77b5980f4f1f289a9293 "adb_monitor/apps/FOSS Browser.apk"
echo "adb_monitor/apps/FOSS Browser.apk"

say "Farmdroid"
(cd adb_monitor && blood build)
[ -f "$HOME/.android/adbkey.pub" ] || adb start-server
command -v claude >/dev/null || echo "Claude Code is not installed. Only the agents need it: https://claude.com/claude-code"
printf '\nReady. Start it with ./start.sh\n'

#!/usr/bin/env bash
# Installs bufferd on the shared VM from the CI artifact bufferd-linux-x86_64.
#
#   sudo bash install.sh <artifact directory>
#
# It checks the binary against bufferd.sha256 and refuses to go on when they
# differ. Then it installs the binary as /opt/longtail/buffer/bufferd-<sha8>,
# points the symlink /opt/longtail/buffer/bufferd at it, installs the systemd
# unit and reloads systemd.
#
# It does not start, restart or enable the service, read or write the env
# file or a key file, create the longtail user, or touch Caddy. What is left
# for the operator is printed at the end. Running it again with the same
# artifact changes nothing.
set -euo pipefail

usage="usage: install.sh <artifact directory holding bufferd, bufferd.sha256 and longtail-bufferd.service>"
[ "$#" -eq 1 ] || { echo "$usage" >&2; exit 2; }
src="$(cd "$1" && pwd)"
for file in bufferd bufferd.sha256 longtail-bufferd.service; do
  [ -f "$src/$file" ] || { echo "install.sh: $src/$file is missing" >&2; echo "$usage" >&2; exit 2; }
done

# The checksum the artifact carries for the file named bufferd, against the
# binary's own. Nothing is installed unless they are equal.
expected="$(awk '$2 == "bufferd" || $2 == "*bufferd" { print $1 }' "$src/bufferd.sha256")"
actual="$(sha256sum "$src/bufferd" | cut -d ' ' -f 1)"
if ! [[ "$expected" =~ ^[0-9a-f]{64}$ ]]; then
  echo "install.sh: bufferd.sha256 holds no SHA-256 for bufferd; nothing installed" >&2
  exit 1
fi
if [ "$expected" != "$actual" ]; then
  echo "install.sh: checksum mismatch, nothing installed" >&2
  echo "  bufferd.sha256 says $expected" >&2
  echo "  bufferd is         $actual" >&2
  exit 1
fi
echo "checksum ok: $actual"

[ "$(id -u)" -eq 0 ] || { echo "install.sh: run as root (it writes /opt/longtail/buffer and /etc/systemd/system)" >&2; exit 1; }
id longtail >/dev/null 2>&1 || { echo "install.sh: the user longtail does not exist; this script does not create it" >&2; exit 1; }

home=/opt/longtail/buffer
keys=/etc/longtail/buffer
unit=/etc/systemd/system/longtail-bufferd.service
binary="bufferd-${actual:0:8}"

# mkdir -p leaves a directory that is already there as it is: /opt/longtail
# and /etc/longtail may be shared with other services.
mkdir -p /opt/longtail /etc/longtail
[ -d "$home" ] || install -d -o root -g longtail -m 0750 "$home"
# The unit mounts this directory read-only, so it must exist before the
# unit starts. The operator puts the key files in it; this script does not.
[ -d "$keys" ] || install -d -o root -g longtail -m 0750 "$keys"

if [ -f "$home/$binary" ] && [ "$(sha256sum "$home/$binary" | cut -d ' ' -f 1)" = "$actual" ]; then
  echo "binary already installed: $home/$binary"
else
  # The artifact does not keep the executable bit; -m 0750 sets it.
  install -o root -g longtail -m 0750 "$src/bufferd" "$home/$binary"
  echo "binary installed: $home/$binary"
fi

# A new link moved over the old one: the path always names a whole binary.
ln -sfn "$binary" "$home/bufferd.next"
mv -Tf "$home/bufferd.next" "$home/bufferd"
echo "symlink: $home/bufferd -> $binary"

install -o root -g root -m 0644 "$src/longtail-bufferd.service" "$unit"
systemctl daemon-reload
echo "unit installed: $unit (systemd reloaded; the service was not started or restarted)"

cat <<EOF

Left for the operator:

1. Env file (this script never reads or writes it). First install only:
     install -o root -g longtail -m 0640 $src/buffer.env.example /etc/longtail/buffer.env
   then fill in COINGECKO_API_KEY (and L1_RPC_URL, if a private RPC is used).
   It holds the paths of the key files, never a key.
2. Key files, mode 0600 and owned by longtail (the service refuses a key
   file that group or others can read):
     install -o longtail -g longtail -m 0600 <reporter key file> $keys/reporter.json
     install -o longtail -g longtail -m 0600 <keeper key file> $keys/keeper.json
3. Nothing else may listen on the service's port: ss -ltn | grep 8801 prints nothing before the first start.
4. Start it:
     first install: systemctl enable --now longtail-bufferd
     upgrade:       systemctl restart longtail-bufferd
   then: systemctl status longtail-bufferd && curl -fsS http://127.0.0.1:8801/status
5. Caddy (first install only): paste Caddyfile.buffer inside the existing
   api.ansht.in site block and change nothing else, then
     caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy
     curl -fsS https://api.ansht.in/buffer/healthz

Roll back: ln -sfn bufferd-<older sha8> $home/bufferd && systemctl restart longtail-bufferd
Installed binaries:
EOF
for installed in "$home"/bufferd-*; do
  echo "  ${installed##*/}"
done

#!/usr/bin/env bash
# Installs or updates the AI players of config.json on a Linux machine with systemd, the one the Minecraft server runs on.
#   sudo ./install.sh            install or update, and restart the players
#   sudo ./install.sh --remove   stop them and take the services away (users, memories and passwords stay)
set -euo pipefail
cd "$(dirname "$0")"
DEST=/opt/ai-players
ETC=/etc/ai-players
[ "$(id -u)" = 0 ] || { echo "run it with sudo"; exit 1; }
[ -f config.json ] || { echo "copy config.example.json to config.json and fill it in first"; exit 1; }
cfg() { python3 -I -c 'import json,sys
d=json.load(open("config.json"))
for k in sys.argv[1].split("."): d=d.get(k,"") if isinstance(d,dict) else ""
print(d if not isinstance(d,dict) else " ".join(d))' "$1"; }

IDS=$(cfg players)
for id in $IDS; do [[ $id =~ ^[a-z][a-z0-9]{0,15}$ ]] || { echo "player id '$id': lowercase letters and digits only"; exit 1; }; done
if [ "${1:-}" = --remove ]; then
  for id in $IDS; do systemctl disable --now "ai-player-$id" 2>/dev/null || true; rm -f "/etc/systemd/system/ai-player-$id.service"; done
  systemctl daemon-reload; echo "removed. Left in place: $DEST, $ETC, /var/lib/ai-*, /var/lib/aibody-*"; exit 0
fi

SERVER=$(cfg server.dir)
[ -f "$SERVER/server.properties" ] || { echo "server.dir: no server.properties in '$SERVER'"; exit 1; }
grep -q '^enable-rcon=true' "$SERVER/server.properties" || { echo "turn RCON on in $SERVER/server.properties (enable-rcon=true, a long rcon.password) and restart the server"; exit 1; }
[ -d "$SERVER/logs" ] || { echo "no logs folder in '$SERVER'"; exit 1; }
for c in node npm python3 setpriv; do command -v $c >/dev/null || { echo "$c is missing"; exit 1; }; done
[ -x /usr/local/bin/node ] || ln -s "$(command -v node)" /usr/local/bin/node
python3 -I -m py_compile bridge.py mcp_game.py; rm -rf __pycache__; node --check body/body.js

install -d -m 755 "$DEST" "$DEST/body"; install -d -m 700 "$ETC"
install -m 644 bridge.py mcp_game.py rules.md commands.md reply.schema.json config.json "$DEST/"
[ -f recipes.json ] && install -m 644 recipes.json "$DEST/"
install -m 644 body/body.js body/package.json body/package-lock.json "$DEST/body/"
(cd "$DEST/body" && npm ci --omit=dev --no-audit --no-fund --silent)

AFTER=$(cfg server.service)
# the machine's own DNS servers, when they are at home: everything else private is closed to the players
DNS=$(awk '/^nameserver/{print $2}' /etc/resolv.conf | grep -E '^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|100\.)' | sed 's#$#/32#' | tr '\n' ' ' || true)
HOST=$(cfg server.host); [[ $HOST =~ ^[0-9.]+$ ]] || HOST=127.0.0.1
for id in $IDS; do
  engine=$(cfg "players.$id.engine")
  for u in "ai-$id" "aibody-$id"; do id "$u" >/dev/null 2>&1 || useradd --system --create-home --home-dir "/var/lib/$u" --shell /usr/sbin/nologin "$u"; chmod 700 "/var/lib/$u"; done
  install -d -o "ai-$id" -g "ai-$id" -m 700 "/var/lib/ai-$id/work"
  # the player's own password, for servers with a login plugin such as AuthMe
  [ -s "$ETC/$id.pw" ] || (umask 077; head -c 24 /dev/urandom | base64 | tr -d '/+=\n' > "$ETC/$id.pw")
  if [ "$engine" = codex ]; then
    install -d -o "ai-$id" -g "ai-$id" -m 700 "/var/lib/ai-$id/.codex"
    install -o root -g "ai-$id" -m 640 tools/codex.config.toml "/var/lib/ai-$id/.codex/config.toml"
  fi
  others=""
  for o in $IDS; do [ "$o" = "$id" ] || others="$others -/var/lib/ai-$o -/var/lib/aibody-$o -/var/lib/ai-player-$o"; done
  cat > "/etc/systemd/system/ai-player-$id.service" <<U
[Unit]
Description=AI player $id in Minecraft
After=network-online.target $AFTER
${AFTER:+PartOf=$AFTER}

[Service]
Environment=WHO=$id
ExecStart=/usr/bin/python3 -I $DEST/bridge.py
Restart=always
RestartSec=20
LoadCredential=player.pw:$ETC/$id.pw
LoadCredential=server.properties:$SERVER/server.properties
StateDirectory=ai-player-$id
StateDirectoryMode=0700
RuntimeDirectory=ai-player-$id
ReadWritePaths=/var/lib/ai-$id /var/lib/aibody-$id
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectProc=invisible
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
LockPersonality=yes
SystemCallArchitectures=native
NoNewPrivileges=yes
# root only to become the player's two users (and to stop their processes)
CapabilityBoundingSet=CAP_SETUID CAP_SETGID CAP_SETPCAP CAP_KILL
TemporaryFileSystem=/srv:ro /mnt:ro /media:ro
BindReadOnlyPaths=$SERVER/logs:/run/mclogs
InaccessiblePaths=-$ETC -/run/docker.sock -/var/lib/docker -/etc/ssh$others
# the internet and this machine itself; nothing else on the home network
IPAddressDeny=10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16 fc00::/7 fe80::/10
IPAddressAllow=127.0.0.0/8 ::1/128 $HOST/32 $DNS
MemoryMax=3G
TasksMax=256
CPUWeight=50

[Install]
WantedBy=${AFTER:-multi-user.target}
U
done
systemctl daemon-reload
for id in $IDS; do
  engine=$(cfg "players.$id.engine"); bin=/usr/local/bin/$engine
  if [ ! -x "$bin" ]; then echo "ai-player-$id: put the $engine command at $bin, sign in (README, step 4), and run this again"; continue; fi
  systemctl enable -q "ai-player-$id"; systemctl restart "ai-player-$id"
  echo "ai-player-$id: started. journalctl -fu ai-player-$id"
done

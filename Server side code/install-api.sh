#!/usr/bin/env bash
# Installs/updates launcher, gate, API and Caddy. Run: sudo ./install-api.sh
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "run as root: sudo ./install-api.sh" >&2; exit 1; }
cd "$(dirname "$(readlink -f "$0")")"
for f in mc-world mc-gate mc_api.py mc_backup.py mc_onedrive.py; do
  [ -f "$f" ] || { echo "missing $f" >&2; exit 1; }
done
. /etc/os-release
case "${ID:-}" in ubuntu|ol) ;; *) echo "unsupported distro: ${ID:-unknown}" >&2; exit 1 ;; esac

echo "== java =="
if [ ! -x /usr/bin/java ]; then
  if [ "$ID" = ubuntu ]; then
    apt-get update -y >/dev/null
    apt-get install -y openjdk-25-jre-headless >/dev/null
  else
    dnf install -y java-25-openjdk-headless >/dev/null
  fi
fi
/usr/bin/java -version

echo "== code, user, key, sudoers =="
id mc-api >/dev/null 2>&1 || useradd --system --user-group --no-create-home \
  --shell /usr/sbin/nologin mc-api
install -d -m 0755 -o root -g root /opt/mc-launcher
install -m 0755 -o root -g root mc-world mc-gate /opt/mc-launcher/
install -m 0644 -o root -g root mc_api.py mc_backup.py mc_onedrive.py /opt/mc-launcher/

install -d -m 0750 -o root -g mc-api /etc/mc-api
NEWKEY=""
if [ ! -s /etc/mc-api/key ]; then
  NEWKEY="$(python3 -c 'import secrets; print(secrets.token_urlsafe(48))')"
  printf '%s\n' "$NEWKEY" > /etc/mc-api/key
  chown root:mc-api /etc/mc-api/key
  chmod 0640 /etc/mc-api/key
fi

tmp="$(mktemp)"
cat > "$tmp" <<'EOF'
Defaults:mc-api !requiretty
mc-api ALL=(root) NOPASSWD: /opt/mc-launcher/mc-gate ""
EOF
visudo -cf "$tmp" >/dev/null
install -m 0440 -o root -g root "$tmp" /etc/sudoers.d/mc-api
rm -f "$tmp"

echo "== api service =="
# No ProtectSystem/NoNewPrivileges here: sudo (setuid) and the root gate it starts
# must be able to write /srv/mc, /etc/systemd and the firewall.
cat > /etc/systemd/system/mc-api.service <<'EOF'
[Unit]
Description=mc-api (Minecraft world launcher API)
After=network.target

[Service]
User=mc-api
Group=mc-api
ExecStart=/usr/bin/python3 /opt/mc-launcher/mc_api.py
Restart=always
RestartSec=3
PrivateTmp=true
ProtectHome=true
MemoryMax=512M
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable mc-api >/dev/null 2>&1
systemctl restart mc-api
sleep 1
systemctl is-active --quiet mc-api || { journalctl -u mc-api -n 20 --no-pager; exit 1; }

echo "== automatic backups =="
cat > /etc/systemd/system/mc-backup.service <<'EOF'
[Unit]
Description=Back up Minecraft worlds that are due
[Service]
Type=oneshot
ExecStart=/opt/mc-launcher/mc-world autobackup
EOF
cat > /etc/systemd/system/mc-backup.timer <<'EOF'
[Unit]
Description=Check for due Minecraft backups
[Timer]
OnBootSec=10min
OnUnitActiveSec=10min
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now mc-backup.timer >/dev/null 2>&1
systemctl is-active --quiet mc-backup.timer || { echo "backup timer failed to start" >&2; exit 1; }

echo "== OneDrive backup service =="
install -d -m 0700 -o root -g root /var/lib/mc-backup
cat > /etc/systemd/system/mc-backupd.service <<'EOF'
[Unit]
Description=Minecraft OneDrive backups
After=network-online.target
Wants=network-online.target
[Service]
ExecStart=/opt/mc-launcher/mc-world backupd
Restart=always
RestartSec=5
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable mc-backupd >/dev/null 2>&1
systemctl restart mc-backupd
# existing worlds get their console pipe the next time they restart
/opt/mc-launcher/mc-world upgrade-units

echo "== usage sampling =="
# One reading a minute per running world: players, memory, CPU. Feeds the report and auto mode.
install -d -m 0700 -o root -g root /var/lib/mc-stats
cat > /etc/systemd/system/mc-sample.service <<'EOF'
[Unit]
Description=Sample Minecraft world usage
[Service]
Type=oneshot
ExecStart=/opt/mc-launcher/mc-world sample
EOF
cat > /etc/systemd/system/mc-sample.timer <<'EOF'
[Unit]
Description=Sample Minecraft world usage every minute
[Timer]
OnBootSec=2min
OnUnitActiveSec=60s
AccuracySec=5s
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now mc-sample.timer >/dev/null 2>&1
systemctl is-active --quiet mc-sample.timer || { echo "sample timer failed to start" >&2; exit 1; }

echo "== firewall 80/443 =="
open_port() {
  local port="$1"
  if command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
    firewall-cmd --permanent --add-port="${port}/tcp" >/dev/null
    firewall-cmd --reload >/dev/null
  elif command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
    ufw allow "${port}/tcp" >/dev/null
  elif command -v iptables >/dev/null 2>&1; then
    iptables -C INPUT -p tcp --dport "$port" -j ACCEPT 2>/dev/null \
      || iptables -I INPUT 1 -p tcp --dport "$port" -j ACCEPT
  fi
}
open_port 80
open_port 443
if command -v netfilter-persistent >/dev/null 2>&1; then netfilter-persistent save >/dev/null; fi

echo "== caddy =="
if ! command -v caddy >/dev/null 2>&1; then
  if [ "$ID" = ubuntu ]; then
    apt-get update -y >/dev/null
    apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl gpg >/dev/null
    curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/gpg.key \
      | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt \
      -o /etc/apt/sources.list.d/caddy-stable.list
    chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg \
      /etc/apt/sources.list.d/caddy-stable.list
    apt-get update -y >/dev/null
    apt-get install -y caddy >/dev/null
  else
    dnf install -y 'dnf-command(copr)' >/dev/null
    dnf copr enable -y @caddy/caddy >/dev/null
    dnf install -y caddy >/dev/null
  fi
fi

if [ -z "${HOST:-}" ]; then
  IP="$(curl -fsS --max-time 10 https://api.ipify.org)"
  HOST="${IP//./-}.sslip.io"
fi
[ -f /etc/caddy/Caddyfile ] && { [ -f /etc/caddy/Caddyfile.orig ] || cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.orig; }
cat > /etc/caddy/Caddyfile <<EOF
${HOST} {
	encode zstd gzip
	request_body {
		max_size 16KB
	}
	header {
		Strict-Transport-Security "max-age=31536000"
		X-Content-Type-Options nosniff
		-Server
	}
	reverse_proxy 127.0.0.1:8081
}
EOF
caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1
systemctl enable caddy >/dev/null 2>&1
systemctl restart caddy

echo
echo "API:  https://${HOST}"
if [ -n "$NEWKEY" ]; then
  echo "KEY:  $NEWKEY"
  echo "      copy it into a password manager now; it goes into Vercel in step 2 of the README"
else
  echo "KEY:  unchanged (sudo cat /etc/mc-api/key)"
fi

echo
echo "== link OneDrive =="
if ! /opt/mc-launcher/mc-world onedrive-link; then
  echo "OneDrive not linked. Run later: sudo /opt/mc-launcher/mc-world onedrive-link"
fi

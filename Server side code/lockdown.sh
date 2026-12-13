#!/usr/bin/env bash
# IRREVERSIBLE from inside the VM. Run: sudo ./lockdown.sh
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run as root: sudo ./lockdown.sh" >&2; exit 1; }
cd /

die() { echo "ABORT: $*" >&2; exit 1; }
humans() { awk -F: '$3>=1000 && $3<60000 {print $1}' /etc/passwd; }
safe_root_file() {
  [ "$(stat -c %u "$1")" = 0 ] || return 1
  [ $(( 8#$(stat -c %a "$1") & 8#022 )) -eq 0 ]
}

echo "== preflight (nothing changed yet) =="
systemctl is-active --quiet mc-api || die "mc-api is not running"
systemctl is-active --quiet caddy || die "caddy is not running"
systemctl is-active --quiet mc-backupd || die "mc-backupd (OneDrive backups) is not running"
[ -s /var/lib/mc-backup/token.json ] || die "OneDrive is not linked: sudo /opt/mc-launcher/mc-world onedrive-link"
[ -s /etc/mc-api/key ] || die "/etc/mc-api/key missing"
for p in /opt /opt/mc-launcher /opt/mc-launcher/mc-world /opt/mc-launcher/mc-gate \
         /opt/mc-launcher/mc_api.py /opt/mc-launcher/mc_backup.py /opt/mc-launcher/mc_onedrive.py \
         /etc/sudoers.d/mc-api /usr/local/bin; do
  safe_root_file "$p" || die "$p must be root-owned and not group/other-writable"
done
if grep -E '^[[:space:]]*[A-Za-z0-9_%+-]+[[:space:]]+[A-Za-z0-9_.,*-]+[[:space:]]*=' /etc/sudoers \
   | grep -vE '^[[:space:]]*(root|%sudo|%admin|%wheel|Defaults)' | grep -q .; then
  die "/etc/sudoers grants sudo to someone else; review it first"
fi
echo '{"action":"list"}' | runuser -u mc-api -- /usr/bin/sudo -n /opt/mc-launcher/mc-gate \
  | grep -q '"ok": true' || die "mc-api cannot run mc-gate"
curl -fsS -H "Authorization: Bearer $(cat /etc/mc-api/key)" \
  http://127.0.0.1:8081/v1/health >/dev/null || die "API health check failed"
echo "ok"

echo
echo "This permanently removes admin access from this VM:"
echo " - sudo removed for: $(humans | tr '\n' ' ')"
echo " - root password locked, root SSH disabled"
echo " - Oracle Cloud Agent removed"
echo "Only the Oracle console (rebuild / detach boot volume) can undo it."
read -r -p "Type LOCKDOWN to continue: " ans
[ "$ans" = LOCKDOWN ] || die "cancelled"

B="/root/lockdown-backup-$(date +%s)"
mkdir -p "$B"
cp -a /etc/sudoers.d "$B/" 2>/dev/null || true
cp -a /etc/ssh/sshd_config.d "$B/" 2>/dev/null || true

echo "== ssh: no root login =="
install -d -m 0755 /etc/ssh/sshd_config.d
printf 'PermitRootLogin no\n' > /etc/ssh/sshd_config.d/00-lockdown.conf
if ! grep -qE '^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config.d' /etc/ssh/sshd_config; then
  sed -i '1i PermitRootLogin no' /etc/ssh/sshd_config
fi
sshd -t || die "sshd config invalid"
systemctl reload ssh 2>/dev/null || systemctl reload sshd

echo "== oracle cloud agent =="
for s in oracle-cloud-agent-updater oracle-cloud-agent; do
  if command -v snap >/dev/null 2>&1 && snap list "$s" >/dev/null 2>&1; then
    snap remove --purge "$s" || snap stop --disable "$s" || true
  fi
  if systemctl cat "$s.service" >/dev/null 2>&1; then
    systemctl disable --now "$s.service" || true
    systemctl mask "$s.service" || true
  fi
done

echo "== sudo =="
find /etc/sudoers.d -maxdepth 1 -type f ! -name mc-api ! -name README -delete
if ! visudo -c -q; then
  rm -rf /etc/sudoers.d && cp -a "$B/sudoers.d" /etc/sudoers.d
  die "sudoers invalid after cleanup; restored"
fi

echo "== groups and root =="
for u in $(humans); do usermod -G "" "$u"; done
passwd -l root >/dev/null

echo "== verify =="
fail=0
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fail=1; fi; }
for u in $(humans); do
  check "$u has no sudo" "! runuser -u $u -- sudo -n true 2>/dev/null"
  check "$u in no extra groups" "[ \"\$(id -nG $u)\" = \"\$(id -gn $u)\" ]"
done
check "root password locked" "passwd -S root | awk '{print \$2}' | grep -q '^L'"
check "root ssh disabled" "sshd -T | grep -qi '^permitrootlogin no'"
check "api still reaches gate" "echo '{\"action\":\"list\"}' | runuser -u mc-api -- /usr/bin/sudo -n /opt/mc-launcher/mc-gate | grep -q '\"ok\": true'"
check "api health" "curl -fsS -H \"Authorization: Bearer \$(cat /etc/mc-api/key)\" http://127.0.0.1:8081/v1/health >/dev/null"

echo
if [ "$fail" -ne 0 ]; then echo "SOME CHECKS FAILED, review above"; exit 1; fi
echo "Lockdown complete. Ending login sessions now (your SSH/VS Code will disconnect)."
for u in $(humans); do loginctl terminate-user "$u" 2>/dev/null || true; done

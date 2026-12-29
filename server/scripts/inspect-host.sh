#!/usr/bin/env bash
# Read-only Ubuntu inventory. Run with the expected short hostname.
set -euo pipefail
expected="${1:-}"
actual="$(hostname -s)"
if [[ -z "$expected" || "$expected" != "$actual" ]]; then
  printf 'Usage: %s EXPECTED_HOSTNAME; actual=%s\n' "$0" "$actual" >&2
  exit 64
fi
printf '=== %s | %s ===\n' "$actual" "$(date -Is)"
printf '\n=== OS / CPU ===\n'
grep -E '^(PRETTY_NAME|VERSION_ID)=' /etc/os-release
uname -srmo
printf 'CPU count: '; nproc
uptime
printf '\n=== RAM and swap ===\n'
free -h
printf '\n=== Filesystems ===\n'
df -hPT -x tmpfs -x devtmpfs
printf '\n=== Listening TCP ===\n'
ss -lnt
printf '\n=== Failed systemd units ===\n'
systemctl --failed --no-pager --plain || true
printf '\n=== Restart required ===\n'
if [[ -f /var/run/reboot-required ]]; then echo yes; else echo no; fi
printf '\n=== Nginx syntax (only as root) ===\n'
if [[ "$(id -u)" == 0 ]] && command -v nginx >/dev/null; then nginx -t; else echo 'not checked'; fi

#!/usr/bin/env bash
# Explicit one-host staging. Does not enable/start services, alter Nginx, nor overwrite existing files.
set -Eeuo pipefail
umask 077
if [[ $# != 3 ]]; then echo "Usage: sudo bash deploy/install-ops.sh agent|collector EXPECTED_HOST CONFIG_FILE" >&2; exit 64; fi
role="$1"; expected="$2"; config="$(realpath "$3")"
[[ "$role" == agent || "$role" == collector ]]
[[ "$(id -u)" == 0 && "$(hostname -s)" == "$expected" ]]
[[ -f "$config" && -x /usr/bin/node ]]
/usr/bin/node -e 'if(Number(process.versions.node.split(".")[0])!==24) process.exit(1)'
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
target=/opt/alazab-ops/server
config_target="/etc/alazab/ops-${role}.json"
unitdir=/etc/systemd/system
units=("alazab-ops-${role}.service")
[[ "$role" != agent ]] || units+=(alazab-ops-agent.timer)
# Check configuration against actual imported source without printing secrets.
if [[ "$role" == agent ]]; then
  /usr/bin/node -e 'const fs=require("node:fs"),os=require("node:os");const c=require(process.argv[1]).validateAgent(JSON.parse(fs.readFileSync(process.argv[2],"utf8")));if(c.expected_hostname!==os.hostname().split(".")[0])process.exit(1)' "$root/ops/agent.js" "$config"
else
  /usr/bin/node -e 'require(process.argv[1]).validateConfig(JSON.parse(require("node:fs").readFileSync(process.argv[2],"utf8")))' "$root/ops/protocol.js" "$config"
fi
[[ ! -e "$config_target" ]] || { echo "Existing configuration; stop without overwrite"; exit 1; }
reuse_runtime=false
if [[ -e "$target" ]]; then
  # The collector host may also run its own agent. Only reuse byte-identical code.
  for part in ops/agent.js ops/collector.js ops/protocol.js ops/dashboard.html lib/runtime.js; do
    cmp -s "$root/$part" "$target/$part" || { echo "Existing runtime differs; stop without overwrite"; exit 1; }
  done
  reuse_runtime=true
fi
for unit in "${units[@]}"; do
 [[ ! -e "$unitdir/$unit" && ! -L "$unitdir/$unit" ]] || { echo "Existing unit $unit; stop"; exit 1; }
 [[ -f "$root/deploy/systemd/$unit" ]]
done
if ! id alazab-ops >/dev/null 2>&1; then
  useradd --system --user-group --no-create-home --shell /usr/sbin/nologin alazab-ops
fi
[[ "$(id -gn alazab-ops)" == alazab-ops ]]
if [[ "$reuse_runtime" == false ]]; then
  install -d -m 0755 "$target/ops" "$target/lib"
  install -m 0644 "$root"/ops/{agent,collector,protocol}.js "$root/ops/dashboard.html" "$target/ops/"
  install -m 0644 "$root/lib/runtime.js" "$target/lib/runtime.js"
fi
if [[ ! -d /etc/alazab ]]; then install -d -m 0755 /etc/alazab; fi
install -o root -g alazab-ops -m 0640 "$config" "$config_target"
runuser -u alazab-ops -- test -r "$config_target" || { echo "Service account cannot read config; review parent-directory access before activation"; exit 1; }
for unit in "${units[@]}"; do install -m 0644 "$root/deploy/systemd/$unit" "$unitdir/$unit"; done
systemctl daemon-reload
echo "Staged $role on $expected. No services started. Verify configuration access and enable explicitly."

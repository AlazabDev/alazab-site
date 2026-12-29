#!/usr/bin/env bash
# mcp — administration of the ALAZAB Knowledge MCP agents (OAuth clients). Works from any directory.
#
# Install:  install -m 755 /var/www/core/alazab-site/server/deploy/mcp-admin.sh /usr/local/sbin/mcp
#
#   mcp aa <name> [redirect-uri] [--read]   add agent      (claude / chatgpt use their documented callback)
#   mcp ac [name]                           check agents   (service, public endpoints, a real read per agent)
#   mcp an <name> [-y]                      renew the agent's client secret
#   mcp ar <name> <redirect-uri>            add a redirect URI to an agent
#   mcp ad <name> [-y]                      delete an agent
#   mcp ls                                  list agents (no secrets)
#   mcp ap [-y]                             renew the administrator password (revokes every token)
#   mcp ax [-y]                             revoke every token of every agent
#
# Secrets are printed once and never stored. Do not pipe the output of aa / an / ap into a log file.
set -Eeuo pipefail

REPO_DIR="${ALAZAB_REPO:-/var/www/core/alazab-site}"
ADMIN_JS="$REPO_DIR/server/mcp/knowledge/oauth-admin.js"
export KNOWLEDGE_MCP_STATE_DIR="${KNOWLEDGE_MCP_STATE_DIR:-/var/lib/alazab-knowledge-mcp}"
ORIGIN="${KNOWLEDGE_MCP_PUBLIC_ORIGIN:-https://api.alazab.com}"
LOCAL_PORT="${KNOWLEDGE_MCP_PORT:-4018}"
APP=alazab-knowledge-mcp
MCP_URL="$ORIGIN/knowledge/mcp"

declare -A PRESET=(
  [claude]="https://claude.ai/api/mcp/auth_callback"
  [chatgpt]="https://chatgpt.com/connector_platform_oauth_redirect"
)

red()   { printf '\033[31m%s\033[0m\n' "$*"; }
green() { printf '\033[32m%s\033[0m\n' "$*"; }
die()   { red "mcp: $*" >&2; exit 1; }
pass()  { printf '  \033[32mPASS\033[0m  %s\n' "$*"; }
fail()  { printf '  \033[31mFAIL\033[0m  %s\n' "$*"; FAILS=$((FAILS+1)); }
admin() { node "$ADMIN_JS" "$@"; }

[ -f "$ADMIN_JS" ] || die "oauth-admin.js not found under $REPO_DIR (set ALAZAB_REPO)"
command -v node >/dev/null || die "node is required"
[ -f "$KNOWLEDGE_MCP_STATE_DIR/oauth.json" ] || die "no OAuth state in $KNOWLEDGE_MCP_STATE_DIR (run the deploy script first)"
if [ "$(id -u)" -ne 0 ] && [ "$(id -un)" != "$(stat -c %U "$KNOWLEDGE_MCP_STATE_DIR")" ]; then
  die "run as root or as $(stat -c %U "$KNOWLEDGE_MCP_STATE_DIR")"
fi

valid_name() { [[ "$1" =~ ^[a-z0-9][a-z0-9._-]{2,40}$ ]]; }
need_name()  { [ -n "${1:-}" ] || die "agent name required (see: mcp ls)"; valid_name "$1" || die "invalid agent name: $1"; }
agent_exists() { admin status | node -e 'const s=JSON.parse(require("fs").readFileSync(0,"utf8"));process.exit(Object.hasOwn(s.clients,process.argv[1])?0:1)' "$1"; }
need_agent() { need_name "${1:-}"; agent_exists "$1" || die "unknown agent: $1 (see: mcp ls)"; }
confirm() { [ "${YES:-0}" = 1 ] && return 0; read -r -p "$1 [y/N] " a; [[ "$a" =~ ^[Yy]$ ]] || die "cancelled"; }

# curl with the bearer token passed through a file descriptor so it never shows in `ps`.
rpc() { # rpc <url> <token> <json>
  curl -sS --max-time 15 -X POST "$1" -H @<(printf 'Authorization: Bearer %s' "$2") \
    -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
    -H 'mcp-protocol-version: 2025-06-18' -d "$3" 2>/dev/null || true
}
jget() { node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const v=eval("(j)=>"+process.argv[1])(JSON.parse(d));process.stdout.write(String(v??""))}catch{process.stdout.write("")}})' "$1"; }

cmd_aa() {
  local name="${1:-}"; shift || true
  local scope=rw uri=""
  while [ $# -gt 0 ]; do case "$1" in --read) scope=read ;; *) uri="$1" ;; esac; shift; done
  need_name "$name"
  [ -n "$uri" ] || uri="${PRESET[$name]:-}"
  if [ -z "$uri" ]; then read -r -p "Exact redirect URI shown by the agent: " uri; fi
  [ -n "$uri" ] || die "redirect URI required"
  admin add-client --client "$name" --name "$name" --redirect "$uri" --scope "$scope"
  echo; green "Agent '$name' added. In its connector enter: URL $MCP_URL, the Client ID and the Client Secret above."
}

cmd_ls() {
  admin status | node -e '
    const s=JSON.parse(require("fs").readFileSync(0,"utf8"));
    console.log("state:", s.state_dir, "| admin:", s.admin, "| refresh tokens:", s.refresh_tokens);
    for (const [id,c] of Object.entries(s.clients)) {
      console.log("\n● "+id+"  ("+c.name+")");
      console.log("  scopes   :", c.scopes.join(" "));
      for (const u of c.redirect_uris) console.log("  redirect :", u);
    }'
}

cmd_an() { need_agent "${1:-}"; confirm "Renew the secret of '$1'? The old secret stops working and its refresh tokens are revoked."
  admin rotate-secret --client "$1"; echo; green "Update the secret in the '$1' connector now."; }
cmd_ar() { need_agent "${1:-}"; [ -n "${2:-}" ] || die "usage: mcp ar <name> <redirect-uri>"; admin add-redirect "$2" --client "$1"; }
cmd_ad() { need_agent "${1:-}"; confirm "Delete agent '$1'? Its tokens stop working immediately."; admin remove-client --client "$1"; }
cmd_ap() { confirm "Renew the administrator password? Every issued token is revoked."; admin rotate-password; }
cmd_ax() { confirm "Revoke every token of every agent?"; admin revoke-all; }

cmd_ac() {
  FAILS=0
  local only="${1:-}"
  [ -z "$only" ] || need_agent "$only"
  echo "== Service"
  if command -v pm2 >/dev/null && pm2 describe "$APP" >/dev/null 2>&1; then
    local st; st="$(pm2 jlist 2>/dev/null | node -e 'const a=JSON.parse(require("fs").readFileSync(0,"utf8")).find(x=>x.name===process.argv[1]);process.stdout.write(a?a.pm2_env.status+" restarts="+a.pm2_env.restart_time:"missing")' "$APP")"
    [[ "$st" == online* ]] && pass "pm2 $APP: $st" || fail "pm2 $APP: $st"
  fi
  local health; health="$(curl -sS --max-time 5 "http://127.0.0.1:$LOCAL_PORT/health" 2>/dev/null || true)"
  [ "$(printf '%s' "$health" | jget 'j.auth')" = "oauth2-local" ] && pass "local :$LOCAL_PORT health ($(printf '%s' "$health" | jget 'j.tools') tools, write=$(printf '%s' "$health" | jget 'j.write'))" || fail "local :$LOCAL_PORT health"
  local expected; expected="$(printf '%s' "$health" | jget 'j.tools')"; expected="${expected:-9}"

  local base="$ORIGIN/knowledge" mcp="$MCP_URL" wk="$ORIGIN"
  if [ "${MCP_SKIP_PUBLIC:-0}" = 1 ]; then base="http://127.0.0.1:$LOCAL_PORT"; mcp="$base/mcp"; wk="$base"; fi

  echo "== Public endpoints (${MCP_SKIP_PUBLIC:+local mode, }$ORIGIN)"
  local p code
  if [ "${MCP_SKIP_PUBLIC:-0}" = 1 ]; then
    for p in "$base/health" "$wk/.well-known/oauth-protected-resource" "$wk/.well-known/oauth-authorization-server"; do
      code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 "$p" || true)"; [ "$code" = 200 ] && pass "$code $p" || fail "$code $p"
    done
  else
    for p in /knowledge/health /.well-known/oauth-protected-resource/knowledge/mcp /.well-known/oauth-authorization-server/knowledge /.well-known/openid-configuration/knowledge; do
      code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 "$ORIGIN$p" || true)"; [ "$code" = 200 ] && pass "$code $p" || fail "$code $p"
    done
  fi
  local hdr; hdr="$(curl -sS --max-time 8 -D - -o /dev/null -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"initialize"}' "$mcp" 2>/dev/null | tr -d '\r' || true)"
  if printf '%s' "$hdr" | head -1 | grep -q ' 401' && printf '%s' "$hdr" | grep -qi '^www-authenticate: Bearer .*resource_metadata='; then pass "POST /mcp without a token -> 401 + resource_metadata"; else fail "POST /mcp without a token must answer 401 + resource_metadata"; fi
  local meta; meta="$(curl -sS --max-time 8 "$wk/.well-known/oauth-authorization-server$([ "${MCP_SKIP_PUBLIC:-0}" = 1 ] || echo /knowledge)" || true)"
  [ "$(printf '%s' "$meta" | jget 'JSON.stringify([j.code_challenge_methods_supported,j.token_endpoint_auth_methods_supported,j.authorization_response_iss_parameter_supported])')" = '[["S256"],["client_secret_basic"],true]' ] && pass "metadata: PKCE S256, client_secret_basic, RFC 9207" || fail "metadata does not advertise S256 / client_secret_basic / iss"

  echo "== Agents"
  local ids id scopes tok r
  ids="$(admin status | node -e 'const s=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(Object.keys(s.clients).join("\n"))')"
  while IFS= read -r id; do
    [ -z "$only" ] || [ "$id" = "$only" ] || continue
    echo "● $id"
    scopes="$(admin status | jget "j.clients['$id'].scopes.join(' ')")"
    [ -n "$(admin status | jget "j.clients['$id'].redirect_uris[0]")" ] && pass "redirect URI registered: $(admin status | jget "j.clients['$id'].redirect_uris.length") (exact match enforced)" || fail "no redirect URI registered"
    if tok="$(admin mint-token --client "$id" --scope knowledge:read --ttl 60 2>/dev/null)"; then
      r="$(rpc "$mcp" "$tok" '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')"
      [ "$(printf '%s' "$r" | jget 'j.result.tools.length')" = "$expected" ] && pass "authenticated tools/list -> $expected tools" || fail "authenticated tools/list failed: ${r:0:120}"
      r="$(rpc "$mcp" "$tok" '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"knowledge_list","arguments":{"limit":1}}}')"
      [ "$(printf '%s' "$r" | jget 'j.result.isError===false||j.result.isError===undefined')" = "true" ] && pass "read knowledge_list" || fail "read knowledge_list failed: ${r:0:120}"
      if [[ " $scopes " == *" knowledge:write "* ]]; then pass "write scope granted (write tools verified by the deploy tests, not probed here)"; else
        r="$(rpc "$mcp" "$tok" '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"knowledge_mkdir","arguments":{"relative_path":"x-probe","publish_safe":true}}}')"
        [ "$(printf '%s' "$r" | jget 'j.result.isError')" = "true" ] && pass "read-only agent cannot write" || fail "read-only agent could reach a write tool"
      fi
    else fail "could not mint a test token for $id"; fi
  done <<<"$ids"
  r="$(rpc "$mcp" "forged.token.value" '{"jsonrpc":"2.0","id":9,"method":"tools/list"}' || true)"
  [ "$(printf '%s' "$r" | jget 'j.error.code')" = "-32001" ] && pass "forged token rejected" || fail "forged token was not rejected"
  echo
  if [ "$FAILS" -eq 0 ]; then green "All checks passed"; else red "$FAILS check(s) failed"; return 1; fi
}

usage() { sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; }

YES=0
args=(); for a in "$@"; do if [ "$a" = "-y" ]; then YES=1; else args+=("$a"); fi; done
set -- "${args[@]:-}"
sub="${1:-help}"; shift || true
case "$sub" in
  aa|add)   cmd_aa "$@" ;;
  ac|check) cmd_ac "$@" ;;
  an|renew) cmd_an "$@" ;;
  ar)       cmd_ar "$@" ;;
  ad|del)   cmd_ad "$@" ;;
  ls|list)  cmd_ls ;;
  ap)       cmd_ap ;;
  ax)       cmd_ax ;;
  help|-h|--help|"") usage ;;
  *) usage; exit 2 ;;
esac

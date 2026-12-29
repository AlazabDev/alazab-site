#!/usr/bin/env bash
# Rebuild and deploy ONLY the ALAZAB Knowledge MCP (PM2 app alazab-knowledge-mcp, port 4018).
#
#   cd /var/www/core/alazab-site && bash server/deploy/deploy-knowledge-mcp.sh [options]
#
# Options
#   --ref REF        git ref to deploy (default: origin/main)
#   --skip-git       deploy the current checkout as it is (no fetch / merge)
#   --install-deps   run `npm ci --omit=dev` in server/ (off by default: other services share node_modules)
#   --skip-nginx     do not touch nginx (you then own the route configuration)
#   --test-only      run checks, tests and the staging smoke test, change nothing else
#
# Order of work (each step must pass before the next one runs):
#   1 preflight -> 2 git fast-forward -> 3 syntax + automated tests (temp storage, real reads/writes)
#   -> 4 OAuth state init (first run only) -> 5 staging instance on :4118 against the real state and
#   real storage (read-only) + writability probe -> 6 nginx snippet + `nginx -t`
#   -> 7 pm2 reload of alazab-knowledge-mcp only -> 8 live smoke on :4018 -> 9 nginx reload + public checks.
# Any failure after step 2 rolls back git, nginx and the PM2 process.
set -Eeuo pipefail

APP=alazab-knowledge-mcp
PORT=4018
STAGE_PORT=4118
REF=origin/main
SKIP_GIT=0; INSTALL_DEPS=0; SKIP_NGINX=0; TEST_ONLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --ref) REF="$2"; shift 2 ;;
    --skip-git) SKIP_GIT=1; shift ;;
    --install-deps) INSTALL_DEPS=1; shift ;;
    --skip-nginx) SKIP_NGINX=1; shift ;;
    --test-only) TEST_ONLY=1; SKIP_GIT=1; shift ;;
    -h|--help) sed -n '2,22p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

REPO_DIR="${REPO_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
SERVER_DIR="$REPO_DIR/server"
export KNOWLEDGE_MCP_STATE_DIR="${KNOWLEDGE_MCP_STATE_DIR:-/var/lib/alazab-knowledge-mcp}"
KNOWLEDGE_ROOT="${AZ_KNOWLEDGE_ROOT:-/var/www/core/alazab-site/public/az}"
PUBLIC_ORIGIN="${KNOWLEDGE_MCP_PUBLIC_ORIGIN:-https://api.alazab.com}"
SNIPPET_SRC="$SERVER_DIR/deploy/nginx/api-alazab-knowledge-mcp.locations.conf"
BACKUP_DIR="$(mktemp -d /tmp/knowledge-mcp-deploy.XXXXXX)"
NGINX_TARGET=""; NGINX_CHANGED=0; GIT_CHANGED=0; PM2_TOUCHED=0; PREV_SHA=""; STAGE_PID=""; INIT_JSON=""

log()  { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
ok()   { printf '    ok: %s\n' "$*"; }
die()  { printf '\n\033[31mFAILED: %s\033[0m\n' "$*" >&2; exit 1; }
sudo_() { if [ "$(id -u)" -eq 0 ]; then "$@"; else sudo "$@"; fi; }

stop_stage() { [ -n "$STAGE_PID" ] && kill "$STAGE_PID" 2>/dev/null && wait "$STAGE_PID" 2>/dev/null || true; STAGE_PID=""; }

rollback() {
  set +e
  echo; echo "Rolling back..." >&2
  if [ "$NGINX_CHANGED" -eq 1 ] && [ -f "$BACKUP_DIR/nginx.bak" ]; then
    sudo_ cp "$BACKUP_DIR/nginx.bak" "$NGINX_TARGET" && sudo_ nginx -t && sudo_ nginx -s reload && echo "  nginx restored"
  fi
  if [ "$GIT_CHANGED" -eq 1 ] && [ -n "$PREV_SHA" ]; then
    git -C "$REPO_DIR" reset --hard "$PREV_SHA" >/dev/null && echo "  git restored to $PREV_SHA"
  fi
  if [ "$PM2_TOUCHED" -eq 1 ]; then
    (cd "$SERVER_DIR" && pm2 reload ecosystem.config.js --only "$APP" --env production --update-env >/dev/null) && echo "  $APP reloaded on previous code"
  fi
}
on_error() { local code=$?; stop_stage; rollback; echo "Deployment aborted (exit $code). Nothing else was modified." >&2; exit "$code"; }
trap on_error ERR
trap 'stop_stage' EXIT

health_ok() { curl -fsS --max-time 3 "http://127.0.0.1:$1/health" 2>/dev/null | grep -q '"auth":"oauth2-local"'; }
wait_health() { for _ in $(seq 1 40); do health_ok "$1" && return 0; sleep 0.5; done; return 1; }
admin() { (cd "$SERVER_DIR" && node mcp/knowledge/oauth-admin.js "$@"); }

# ------------------------------------------------------------------ 1 preflight
log "1/9 Preflight"
for c in node git curl pm2; do command -v "$c" >/dev/null || die "$c is required"; done
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 20 ] || die "Node 20+ required"
[ -d "$SERVER_DIR/mcp/knowledge" ] || die "Run this from the repository (server/mcp/knowledge not found in $REPO_DIR)"
pm2 describe "$APP" >/dev/null 2>&1 || die "PM2 app $APP does not exist; refusing to create another MCP server"
PM2_PID="$(pm2 pid "$APP" | head -n1)"
if [ -n "$PM2_PID" ] && [ "$PM2_PID" != "0" ]; then
  PM2_USER="$(ps -o user= -p "$PM2_PID" | tr -d ' ')"
  [ "$PM2_USER" = "$(id -un)" ] || die "Run as '$PM2_USER' (the owner of PM2 app $APP), not '$(id -un)'"
fi
[ -d "$KNOWLEDGE_ROOT" ] || die "Storage $KNOWLEDGE_ROOT does not exist"
if command -v ss >/dev/null && ss -ltn "sport = :$STAGE_PORT" | grep -q LISTEN; then die "Staging port $STAGE_PORT is busy"; fi
ok "app, owner, storage and ports"

# ------------------------------------------------------------------ 2 git
if [ "$SKIP_GIT" -eq 0 ]; then
  log "2/9 Update code ($REF, fast-forward only)"
  git -C "$REPO_DIR" diff --quiet && git -C "$REPO_DIR" diff --cached --quiet || die "Tracked files have local changes; commit or stash them first"
  git -C "$REPO_DIR" fetch --quiet origin
  PREV_SHA="$(git -C "$REPO_DIR" rev-parse HEAD)"
  git -C "$REPO_DIR" merge --ff-only "$REF" >/dev/null
  GIT_CHANGED=1
  ok "$PREV_SHA -> $(git -C "$REPO_DIR" rev-parse HEAD)"
else
  log "2/9 Update code (skipped)"
fi

if [ "$INSTALL_DEPS" -eq 1 ]; then
  log "    Installing locked dependencies"
  (cd "$SERVER_DIR" && npm ci --omit=dev)
fi
(cd "$SERVER_DIR" && node -e "require.resolve('express');require.resolve('dotenv')") || die "express/dotenv missing in server/node_modules (use --install-deps)"

# ------------------------------------------------------------------ 3 tests
log "3/9 Syntax checks and automated tests (temporary storage; real OAuth flow, reads and writes)"
(cd "$SERVER_DIR" && for f in mcp/knowledge/oauth.js mcp/knowledge/server.js mcp/knowledge/oauth-admin.js mcp/knowledge/live-smoke.js mcp/knowledge/tools.js; do node --check "$f"; done)
(cd "$SERVER_DIR" && node --test mcp/knowledge/knowledge.test.js mcp/knowledge/oauth.test.js)
ok "all tests passed"

# ------------------------------------------------------------------ 4 oauth state
log "4/9 OAuth state ($KNOWLEDGE_MCP_STATE_DIR)"
if [ ! -f "$KNOWLEDGE_MCP_STATE_DIR/oauth.json" ]; then
  if [ "$TEST_ONLY" -eq 1 ]; then die "No OAuth state yet; run once without --test-only to create it"; fi
  mkdir -p "$KNOWLEDGE_MCP_STATE_DIR" 2>/dev/null || sudo_ install -d -m 700 -o "$(id -un)" "$KNOWLEDGE_MCP_STATE_DIR"
  INIT_JSON="$(admin init)"
  ok "created (credentials are printed once at the end)"
else
  ok "existing state kept (credentials unchanged)"
fi
chmod 700 "$KNOWLEDGE_MCP_STATE_DIR"; chmod 600 "$KNOWLEDGE_MCP_STATE_DIR/oauth.json"

# ------------------------------------------------------------------ 5 staging
log "5/9 Staging instance on 127.0.0.1:$STAGE_PORT with real state and real storage"
(cd "$SERVER_DIR" && NODE_ENV=production KNOWLEDGE_MCP_PORT="$STAGE_PORT" AZ_KNOWLEDGE_ROOT="$KNOWLEDGE_ROOT" AZ_KNOWLEDGE_WRITE_ENABLED=false \
  node mcp/knowledge/server.js >"$BACKUP_DIR/stage.log" 2>&1) &
STAGE_PID=$!
wait_health "$STAGE_PORT" || { cat "$BACKUP_DIR/stage.log" >&2; die "staging instance did not start"; }
TOKEN="$(admin mint-token --scope knowledge:read --ttl 120)"
(cd "$SERVER_DIR" && SMOKE_TOKEN="$TOKEN" node mcp/knowledge/live-smoke.js --url "http://127.0.0.1:$STAGE_PORT" --tools 5)
stop_stage
(cd "$SERVER_DIR" && node -e '
  const fs=require("fs"),p=require("path").join(process.argv[1],".selftest-"+require("crypto").randomUUID());
  fs.writeFileSync(p,"",{flag:"wx"});fs.unlinkSync(p);console.log("    ok: storage is writable by this user");' "$KNOWLEDGE_ROOT") \
  || die "Storage is not writable by $(id -un); write tools would fail in production"
[ "$TEST_ONLY" -eq 1 ] && { log "Test-only run finished: everything passed, nothing was deployed"; exit 0; }

# ------------------------------------------------------------------ 6 nginx
if [ "$SKIP_NGINX" -eq 0 ]; then
  log "6/9 nginx snippet"
  command -v nginx >/dev/null || die "nginx not found (use --skip-nginx to manage it yourself)"
  NGINX_TARGET="$(sudo_ nginx -T 2>/dev/null | awk '/^# configuration file /{f=$4; sub(/:$/,"",f)} /location = \/knowledge\/mcp/{print f; exit}')"
  if [ -z "$NGINX_TARGET" ]; then
    die "No nginx file defines /knowledge/mcp. Copy $SNIPPET_SRC into /etc/nginx/snippets/, include it in the api.alazab.com TLS server block, then re-run."
  fi
  case "$(basename "$NGINX_TARGET")" in
    *knowledge*) ;;
    *) die "/knowledge/mcp is defined inline in $NGINX_TARGET. Merge $SNIPPET_SRC into it by hand (or use --skip-nginx)." ;;
  esac
  if sudo_ cmp -s "$SNIPPET_SRC" "$NGINX_TARGET"; then
    ok "$NGINX_TARGET already up to date"
  else
    sudo_ cp "$NGINX_TARGET" "$BACKUP_DIR/nginx.bak"
    sudo_ cp "$SNIPPET_SRC" "$NGINX_TARGET"
    NGINX_CHANGED=1
    sudo_ nginx -t
    ok "$NGINX_TARGET updated and nginx -t passed (reload happens after the service is healthy)"
  fi
else
  log "6/9 nginx (skipped)"
fi

# ------------------------------------------------------------------ 7 pm2
log "7/9 Reload PM2 app $APP only"
PM2_TOUCHED=1
(cd "$SERVER_DIR" && pm2 reload ecosystem.config.js --only "$APP" --env production --update-env >/dev/null)
wait_health "$PORT" || { pm2 logs "$APP" --lines 30 --nostream >&2 || true; die "$APP did not become healthy on :$PORT"; }
ok "healthy on 127.0.0.1:$PORT"

# ------------------------------------------------------------------ 8 live smoke
log "8/9 Live smoke on the production process"
TOKEN="$(admin mint-token --scope knowledge:read --ttl 120)"
(cd "$SERVER_DIR" && SMOKE_TOKEN="$TOKEN" node mcp/knowledge/live-smoke.js --url "http://127.0.0.1:$PORT" --tools 9)

# ------------------------------------------------------------------ 9 public
log "9/9 nginx reload and public checks"
if [ "$NGINX_CHANGED" -eq 1 ]; then sudo_ nginx -t && sudo_ nginx -s reload; fi
if [ "$SKIP_NGINX" -eq 0 ]; then
  curl -fsS "$PUBLIC_ORIGIN/knowledge/health" | grep -q '"auth":"oauth2-local"' || die "public /knowledge/health failed"
  CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"initialize"}' "$PUBLIC_ORIGIN/knowledge/mcp")"
  [ "$CODE" = "401" ] || die "public /knowledge/mcp must answer 401 without a token (got $CODE)"
  curl -sSI -X POST "$PUBLIC_ORIGIN/knowledge/mcp" | grep -qi '^www-authenticate: Bearer .*resource_metadata=' || die "public 401 lacks resource_metadata"
  for p in /.well-known/oauth-protected-resource/knowledge/mcp /.well-known/oauth-authorization-server/knowledge /.well-known/openid-configuration/knowledge; do
    curl -fsS "$PUBLIC_ORIGIN$p" >/dev/null || die "discovery $p not reachable"
  done
  ok "public discovery and 401 challenge"
fi
pm2 save >/dev/null
trap - ERR

log "Deployment complete"
if [ -n "$INIT_JSON" ]; then
  cat <<EOF

*** ONE-TIME CREDENTIALS (not stored anywhere in plaintext; do not paste into logs) ***
$INIT_JSON
EOF
fi
echo "Add another agent callback:  node server/mcp/knowledge/oauth-admin.js add-redirect <exact-uri>"
echo "Rotate the client secret:    node server/mcp/knowledge/oauth-admin.js rotate-secret"
echo "Previous revision:           ${PREV_SHA:-n/a}"

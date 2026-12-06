# Alazab Knowledge MCP

Single MCP process (PM2 app `alazab-knowledge-mcp`, loopback port 4018) with its **own local OAuth 2.1 server**.
Supabase and AzAuth are not used. Nine tools, unchanged: `knowledge_context`, `knowledge_list`, `knowledge_read`,
`search`, `fetch` (scope `knowledge:read`) and `knowledge_save_session`, `knowledge_write`, `knowledge_mkdir`,
`knowledge_move` (scope `knowledge:write`, only when `AZ_KNOWLEDGE_WRITE_ENABLED=true`).

| Item | Value |
|---|---|
| MCP URL / resource | `https://api.alazab.com/knowledge/mcp` |
| Issuer | `https://api.alazab.com/knowledge` |
| Authorize / token / revoke | `<issuer>/oauth/authorize`, `/oauth/token`, `/oauth/revoke` |
| Discovery | `/.well-known/oauth-protected-resource/knowledge/mcp`, `/.well-known/oauth-authorization-server/knowledge` (+ openid-configuration fallback) |
| Grant | Authorization Code, PKCE `S256` only, refresh-token rotation |
| Client auth | `client_secret_basic` only |
| RFC 9207 | `iss` is returned on every authorization response (success and error) |
| Resource binding | tokens carry `aud` = the MCP URL; a different `resource` is `invalid_target` |
| Redirect URI | literal string match against the registered list |
| Admin check | the administrator password is verified before any code is issued |

## Configuration

No new required environment variable. Existing: `KNOWLEDGE_MCP_PORT`, `AZ_KNOWLEDGE_ROOT`, `AZ_KNOWLEDGE_WRITE_ENABLED`.
Optional: `KNOWLEDGE_MCP_STATE_DIR` (default `/var/lib/alazab-knowledge-mcp`, mode 700), `KNOWLEDGE_MCP_PUBLIC_ORIGIN`,
`KNOWLEDGE_MCP_RESOURCE`. `KNOWLEDGE_MCP_AUTH_MODE` is obsolete and ignored; there is no unauthenticated mode.

All secrets live in `<state dir>/oauth.json` (mode 600): the signing key, the scrypt hash of the admin password and the
SHA-256 of each client secret. Plaintext secrets are shown once by `oauth-admin.js` and never stored.

## Operations

    node mcp/knowledge/oauth-admin.js init                 # first run: prints client id/secret + admin password once
    node mcp/knowledge/oauth-admin.js status
    node mcp/knowledge/oauth-admin.js add-redirect <exact-uri> [--client ID]
    node mcp/knowledge/oauth-admin.js rotate-secret | rotate-password | revoke-all
    node mcp/knowledge/oauth-admin.js mint-token --scope knowledge:read --ttl 120   # smoke tests

Registered by default: `https://claude.ai/api/mcp/auth_callback` (Claude) and
`https://chatgpt.com/connector_platform_oauth_redirect` (ChatGPT, RFC 9207 variant). Any other client (DeepSeek,
Claude Code loopback with a fixed `--callback-port`, ...) needs its exact callback added with `add-redirect`.

## Deploy

    cd /var/www/core/alazab-site && bash server/deploy/deploy-knowledge-mcp.sh [--ref origin/<branch>] [--test-only]

The script fast-forwards git, runs the automated tests (real OAuth flow and all nine tools on a temporary storage),
starts a staging instance on :4118 against the real state and storage (read-only), installs the nginx snippet with
`nginx -t`, reloads only `alazab-knowledge-mcp`, smoke-tests :4018 and the public URL, and rolls back on any failure.

## `mcp` command (agents)

    install -m 755 /var/www/core/alazab-site/server/deploy/mcp-admin.sh /usr/local/sbin/mcp

    mcp aa <name> [redirect-uri] [--read]   add an agent (OAuth client); `claude` and `chatgpt` use their documented callback
    mcp ac [name]                           check: service, public endpoints, a real authenticated read per agent
    mcp an <name>                           renew the agent's client secret
    mcp ar <name> <uri> | ad <name> | ls    add redirect URI / delete agent / list agents
    mcp ap | ax                             renew admin password / revoke every token

Each agent gets its own Client ID and Secret, so one can be renewed or removed without touching the others.
`bash server/ts-links.sh` also runs the Knowledge MCP checks.

## Tests

    pnpm run mcp:knowledge:test     # or: node --test mcp/knowledge/knowledge.test.js mcp/knowledge/oauth.test.js

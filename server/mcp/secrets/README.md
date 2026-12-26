# AZ-Secrets isolated MCP gateway (candidate)
Derived from the existing Knowledge MCP at bacbe4a72ce733104fb8ee63204d84a392be122b. Separate OAuth issuer, signing key, clients, password, CSRF cookie, scopes and state; no access to the knowledge directory. No change to Knowledge MCP or its existing agents.

- MCP: https://api.alazab.com/secrets/mcp
- Issuer: https://api.alazab.com/secrets
- Proposed loopback port: 4192 (verify availability).
- Existing secret vault remains on az-oci-2. Only the fixed upstream MCP URL https://mcp.alazab.com/secrets can be called, using its dedicated agent bearer from a private file. No vault values are migrated or returned by this gateway.
- Authorization: secrets:read, secrets:use. Every client also needs explicit exact-name grants. New clients have zero secret grants by default; no wildcard. Client credentials grant disabled.
- Initial supported operation: read-only UberFix status probe. Add/update/revoke vault entries remain with the existing admin service.
- Validated locally with Express 4.22.2 and Node 24; upstream is mocked in automated tests. Production endpoint and actual ChatGPT connection not yet tested.

## Preflight (az-oci1)
From the candidate branch checkout, validate the live config and port. Do not replace existing files.
```bash
hostname -s
cd /var/www/core/alazab-site/server
node --test mcp/secrets/route.test.js
ss -lntp | grep -E ':(4018|4192)\b' || true
nginx -t
grep -RnF 'api-alazab-knowledge-mcp.locations.conf' /etc/nginx/sites-enabled /etc/nginx/conf.d
```

## Independent owner setup (run under same service account as the new process)
```bash
umask 077
install -d -m 0700 /etc/alazab-secrets-mcp /var/lib/alazab-secrets-mcp
node mcp/secrets/oauth-admin.js init --client-id az-secrets-chatgpt --scope use --redirect 'EXACT_REDIRECT_FROM_CHATGPT'
node mcp/secrets/grants-admin.js grant az-secrets-chatgpt uberfix/ELEVENLABS_UBERFIX_API_KEY --use
```
Provide the existing az-oci-2 agent token to /etc/alazab-secrets-mcp/upstream.token using a private server-side transfer or terminal input (mode 600). Never add it to Git or OAuth client config. Keep the client secret and admin password separate. Do not reuse the knowledge OAuth state.

Start only the new app after preflight, configure the separate Nginx snippet in the actual api.alazab.com TLS server block, and verify metadata, 401 challenge, and authenticated tools. Do not reload or replace the knowledge app.
```bash
pm2 start mcp/secrets/server.js --name alazab-secrets-mcp
curl -fsS http://127.0.0.1:4192/health
```
The Nginx snippet is a candidate, not automatically deployed.

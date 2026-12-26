#!/usr/bin/env node
'use strict';

/**
 * Administration of the local OAuth state of the AZ-Secrets MCP.
 * Run it on the server as the user that owns the PM2 process.
 *
 *   node mcp/secrets/oauth-admin.js init [--client-id ID] [--name NAME] [--redirect URI]...
 *   node mcp/secrets/oauth-admin.js status
 *   node mcp/secrets/oauth-admin.js add-client --client ID [--name NAME] [--redirect URI]... [--scope read|use]
 *   node mcp/secrets/oauth-admin.js remove-client --client ID
 *   node mcp/secrets/oauth-admin.js add-redirect URI [--client ID]
 *   node mcp/secrets/oauth-admin.js remove-redirect URI [--client ID]
 *   node mcp/secrets/oauth-admin.js rotate-secret [--client ID]
 *   node mcp/secrets/oauth-admin.js rotate-password
 *   node mcp/secrets/oauth-admin.js revoke-all
 *   node mcp/secrets/oauth-admin.js mint-token [--scope "secrets:read"] [--ttl 300]   (smoke tests)
 *
 * Plaintext secrets are printed once, to stdout, and are never stored.
 */

const {
  PERMISSION_SCOPES, createStateStore, initState, mintAccessToken, hashClientSecret, generateClientSecret,
  generatePassword, hashPassword, validateRedirectUri,
} = require('./oauth');

const DEFAULT_CLIENT_ID = 'alazab-secrets-agents';
// Documented callbacks: Claude (claude.ai, Desktop, mobile) and ChatGPT (RFC 9207 stable redirect).
const DEFAULT_REDIRECTS = [
  'https://claude.ai/api/mcp/auth_callback',
  'https://chatgpt.com/connector_platform_oauth_redirect',
];

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const value = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
      (flags[key] ||= []).push(value);
    } else positional.push(arg);
  }
  return { flags, positional };
}

const last = (flags, key, fallback) => (flags[key] ? flags[key][flags[key].length - 1] : fallback);

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { flags, positional } = parseArgs(rest);
  const stateDir = process.env.SECRETS_MCP_STATE_DIR || '/var/lib/alazab-secrets-mcp';
  const issuer = `${String(process.env.SECRETS_MCP_PUBLIC_ORIGIN || 'https://api.alazab.com').replace(/\/$/, '')}/secrets`;
  const resource = String(process.env.SECRETS_MCP_RESOURCE || `${issuer}/mcp`).replace(/\/$/, '');
  const store = createStateStore(stateDir);
  const clientId = last(flags, 'client', DEFAULT_CLIENT_ID);

  const requireClient = (state) => {
    if (!Object.hasOwn(state.clients, clientId)) throw new Error(`Unknown client: ${clientId}`);
  };

  switch (command) {
    case 'init': {
      if (store.exists()) {
        console.log(`OAuth state already exists in ${stateDir}; nothing changed.`);
        return;
      }
      const redirects = flags.redirect || [];
      if (!redirects.length) throw Error('At least one exact --redirect URI required');
      const mode = last(flags, 'scope', 'read');
      if (!['read','use'].includes(mode)) throw Error('--scope must be read or use');
      const out = await initState(stateDir, { clientId: last(flags, 'client-id', DEFAULT_CLIENT_ID), clientName: last(flags, 'name', 'AZ-Secrets client'), redirectUris: redirects, scopes: mode === 'use' ? PERMISSION_SCOPES : ['secrets:read'] });
      console.log(JSON.stringify({
        mcp_url: resource, issuer, client_id: out.clientId, client_secret: out.clientSecret,
        token_endpoint_auth_method: 'client_secret_basic', admin_id: out.adminId, admin_password: out.adminPassword,
        redirect_uris: redirects, note: 'Shown once. Store the client secret in the agent connector and the admin password in a password manager.',
      }, null, 2));
      return;
    }
    case 'status': {
      const state = store.read();
      console.log(JSON.stringify({
        state_dir: stateDir, epoch: state.epoch, admin: state.admin.id, refresh_tokens: Object.keys(state.refresh).length,
        clients: Object.fromEntries(Object.entries(state.clients).map(([id, c]) => [id, { name: c.name, scopes: c.scopes, redirect_uris: c.redirect_uris }])),
      }, null, 2));
      return;
    }
    case 'add-client': {
      if (!/^[A-Za-z0-9._-]{3,64}$/.test(clientId) || !flags.client) throw new Error('--client must be 3-64 characters of A-Z a-z 0-9 . _ -');
      const redirects = (flags.redirect || []).map(validateRedirectUri);
      if (!redirects.length) throw new Error('At least one --redirect URI is required');
      const mode = last(flags, 'scope', 'read');
      if (!['read', 'use'].includes(mode)) throw new Error('--scope must be read or use');
      const scopes = mode === 'read' ? ['secrets:read'] : [...PERMISSION_SCOPES];
      const secret = generateClientSecret();
      store.mutate((s) => {
        if (Object.hasOwn(s.clients, clientId)) throw new Error(`Client already exists: ${clientId}`);
        s.clients[clientId] = { name: last(flags, 'name', clientId), secret_hash: hashClientSecret(secret), redirect_uris: [...new Set(redirects)], scopes };
      });
      console.log(JSON.stringify({
        mcp_url: resource, client_id: clientId, client_secret: secret, token_endpoint_auth_method: 'client_secret_basic',
        scopes, redirect_uris: redirects, note: 'Shown once. Store the secret in the agent connector.',
      }, null, 2));
      return;
    }
    case 'remove-client': {
      store.mutate((s) => {
        requireClient(s);
        delete s.clients[clientId];
        s.refresh = Object.fromEntries(Object.entries(s.refresh).filter(([, r]) => r.client_id !== clientId));
      });
      console.log(`Removed client ${clientId}; its tokens stop working immediately.`);
      return;
    }
    case 'add-redirect': {
      const uri = validateRedirectUri(positional[0]);
      store.mutate((s) => {
        requireClient(s);
        if (!s.clients[clientId].redirect_uris.includes(uri)) s.clients[clientId].redirect_uris.push(uri);
      });
      console.log(`Registered for ${clientId}: ${uri}`);
      return;
    }
    case 'remove-redirect': {
      store.mutate((s) => {
        requireClient(s);
        s.clients[clientId].redirect_uris = s.clients[clientId].redirect_uris.filter((u) => u !== positional[0]);
      });
      console.log(`Removed from ${clientId}: ${positional[0]}`);
      return;
    }
    case 'rotate-secret': {
      const secret = generateClientSecret();
      store.mutate((s) => {
        requireClient(s);
        s.clients[clientId].secret_hash = hashClientSecret(secret);
        s.refresh = Object.fromEntries(Object.entries(s.refresh).filter(([, r]) => r.client_id !== clientId));
      });
      console.log(JSON.stringify({ client_id: clientId, client_secret: secret, note: 'Shown once; refresh tokens of this client were revoked.' }, null, 2));
      return;
    }
    case 'rotate-password': {
      const password = generatePassword();
      const hash = await hashPassword(password);
      store.mutate((s) => { s.admin.password_hash = hash; s.epoch += 1; s.refresh = {}; });
      console.log(JSON.stringify({ admin_password: password, note: 'Shown once; every issued token was revoked.' }, null, 2));
      return;
    }
    case 'revoke-all': {
      store.mutate((s) => { s.epoch += 1; s.refresh = {}; });
      console.log('All access and refresh tokens revoked.');
      return;
    }
    case 'mint-token': {
      const scope = last(flags, 'scope', PERMISSION_SCOPES.join(' '));
      const ttl = Number(last(flags, 'ttl', '300'));
      if (!Number.isInteger(ttl) || ttl < 10 || ttl > 3600) throw new Error('--ttl must be 10..3600 seconds');
      const state = store.read();
      requireClient(state);
      process.stdout.write(mintAccessToken(state, { issuer, resource, clientId, scope, ttl }) + '\n');
      return;
    }
    default:
      console.error('Usage: oauth-admin.js <init|status|add-redirect|remove-redirect|rotate-secret|rotate-password|revoke-all|mint-token> [options]');
      process.exitCode = 2;
  }
}

main().catch((error) => {
  console.error(`oauth-admin: ${error.message}`);
  process.exitCode = 1;
});


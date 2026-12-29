'use strict';
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { createServer } = require('./bootstrap');

async function main() {
  // Isolated loopback smoke test: never use production credentials or call Daftra.
  const previous = process.env.MCP_DAFTRA_API_KEY;
  const key = randomBytes(32).toString('hex');
  process.env.MCP_DAFTRA_API_KEY = key;
  let server;
  try {
    server = createServer();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const url = 'http://127.0.0.1:' + server.address().port + '/mcp';
    const rpc = (method, params, auth = key) => fetch(url, {
      method: 'POST', headers: {'content-type': 'application/json', 'x-mcp-key': auth},
      body: JSON.stringify({jsonrpc:'2.0', id:1, method, params}),
      signal: AbortSignal.timeout(5000)
    });
    assert.equal((await rpc('tools/list', {}, 'invalid')).status, 401);
    const list = await rpc('tools/list', {});
    assert.equal(list.status, 200);
    assert.ok((await list.json()).result.tools.some(t => t.name === 'daftra_call'));
    const { expandSearchTerms } = require('./source/arabic-aliases.ts');
    for (const term of ['فاتورة', 'الفاتورة', 'فَاتُورَة']) {
      assert.ok(expandSearchTerms(term).includes('invoice'), 'Arabic invoice alias: ' + term);
    }
    const search = await rpc('tools/call', {name:'daftra_search_operations', arguments:{query:'فاتورة'}});
    assert.equal(search.status, 200);
    const data = await search.json();
    assert.ok(!data.error && !data.result.isError);
    assert.ok(JSON.parse(data.result.content[0].text).length > 0);
    console.log('PASS MCP authentication, tools/list and Arabic intent; no provider requests');
  } finally {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    if (previous === undefined) delete process.env.MCP_DAFTRA_API_KEY;
    else process.env.MCP_DAFTRA_API_KEY = previous;
  }
}
if (require.main === module) main().catch(e => { console.error(e.message); process.exitCode = 1; });
module.exports = {main};

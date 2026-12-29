'use strict';
const IDS = Object.freeze({
  products: 'get_products_format',
  clients: 'get_clients_format',
  invoices: 'get_invoices_format',
  expenses: 'get_expenses_format',
  work_orders: 'get_work_orders_format',
});
const bounded = (v, min, max, fallback) => v === undefined ? fallback : Number.isSafeInteger(v) && v >= min && v <= max ? v : (() => { throw Object.assign(new Error('Invalid pagination'), { statusCode: 400 }); })();
async function list(entity, payload = {}) {
  const operation = IDS[entity];
  if (!operation) throw new Error('Unknown Daftra entity');
  const port = Number(process.env.MCP_DAFTRA_PORT || 4007);
  const key = process.env.MCP_DAFTRA_API_KEY || process.env.MCP_ACCESS_KEY;
  if (!key) throw Object.assign(new Error('Daftra gateway is not configured'), { statusCode: 503 });
  const query = { page: bounded(payload.page, 1, 100000, 1), limit: bounded(payload.limit, 1, 100, 25) };
  if (payload.search !== undefined && payload.search !== '') {
    if (!['products','clients','invoices'].includes(entity) || typeof payload.search !== 'string' || payload.search.length > 200) throw Object.assign(new Error('Unsupported search'), { statusCode: 400 });
    query.keywords = payload.search;
  }
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-mcp-key': key },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'daftra_call', arguments: { operation_id: operation, query } } }),
    signal: AbortSignal.timeout(60000), redirect: 'error',
  });
  if (!response.ok) throw Object.assign(new Error('Daftra MCP unavailable'), { statusCode: 502 });
  const data = await response.json();
  if (data.error || data.result?.isError || !data.result?.content) throw Object.assign(new Error('Daftra read operation failed'), { statusCode: 502 });
  return data.result;
}
module.exports = { list, IDS };

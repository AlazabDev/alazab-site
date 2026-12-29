'use strict';
async function main(){
 const port=Number(process.env.MCP_DAFTRA_PORT||4007);
 const key=process.env.MCP_DAFTRA_API_KEY||process.env.MCP_ACCESS_KEY;
 if(!key)throw Error('MCP key missing');
 const r=await fetch(`http://127.0.0.1:${port}/mcp`,{method:'POST',headers:{'content-type':'application/json','x-mcp-key':key},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'}),signal:AbortSignal.timeout(5000)});
 const data=await r.json();
 if(r.status!==200||!data.result?.tools?.some(t=>t.name==='daftra_call'))throw Error('Daftra MCP smoke failed');
 console.log('PASS MCP tools/list, no provider requests');
}
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1;});
module.exports={main};

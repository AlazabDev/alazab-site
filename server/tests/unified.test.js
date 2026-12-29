'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {once}=require('node:events');
const {createServer,verifyCatalog}=require('../mcp/daftra/bootstrap');
const {createCollector}=require('../ops/collector');
const {hash}=require('../ops/protocol');
const {validateAgent,sample}=require('../ops/agent');
const realFetch=global.fetch;
async function start(server){server.listen(0,'127.0.0.1');await once(server,'listening');return 'http://127.0.0.1:'+server.address().port;}
const stop=server=>new Promise(resolve=>{server.close(resolve);server.closeIdleConnections();});
const key='test_'+ 'a'.repeat(40);
const other='test_'+ 'b'.repeat(40);
const admin='test_'+ 'c'.repeat(40);
const auth=k=>({authorization:'Bearer '+k});
const withJson=k=>({...auth(k),'content-type':'application/json'});
test('actual Daftra source covers every catalog operation',()=>{
 const c=verifyCatalog();assert.equal(c.operations,301);assert.equal(c.modules,70);
});
test('local HTTP Daftra gateway: auth, catalog, real source read via mock provider, write prevention, OAuth secret protection',async()=>{
 const vars={MCP_DAFTRA_API_KEY:key,DAFTRA_API_KEY:'test-provider-key',DAFTRA_BASE_URL:'https://unit-test.daftra.com',DAFTRA_AUTH_MODE:'apikey',ENABLE_WRITE_TOOLS:'false'};
 const before=Object.fromEntries(Object.keys(vars).map(k=>[k,process.env[k]]));Object.assign(process.env,vars);
 let providerCalls=0;
 global.fetch=async(url,opts)=>{
   const u=new URL(url);
   if(u.hostname==='unit-test.daftra.com'){
    providerCalls++;assert.equal(opts.method,'GET');assert.equal(opts.headers.APIKEY,'test-provider-key');
    assert.equal(u.pathname,'/api2/products.json');assert.equal(u.searchParams.get('keywords'),'test');
    return new Response(JSON.stringify({data:[{id:123,name:'TEST',extra:null}]}),{headers:{'content-type':'application/json'}});
   }
   return realFetch(url,opts);
 };
 const server=createServer();const base=await start(server);
 const request=async(method,params,token=key)=>realFetch(base+'/mcp',{method:'POST',headers:withJson(token),body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
 const call=async(operation_id,args={})=>(await (await request('tools/call',{name:'daftra_call',arguments:{operation_id,...args}})).json()).result;
 try{
  assert.equal((await request('tools/list',{},other)).status,401);
  assert.equal((await (await request('tools/list',{})).json()).result.tools.length,4);
  const read=await call('get_products_format',{query:{keywords:'test'}});
  assert.equal(read.isError,false);assert.deepEqual(JSON.parse(read.content[0].text).data.data,[{id:123,name:'TEST'}]);
  assert.equal((await call('get_staff_send_login_details_id_format',{path_params:{id:1}})).isError,true);
  assert.equal((await call('get_bookings_change_status_bookingId_bookingStatus',{path_params:{bookingId:1,bookingStatus:2}})).isError,true);
  assert.equal((await call('post_v2_oauth_token')).isError,true);
  const post=require('../mcp/daftra/source/catalog.json').find(x=>x.m==='POST'&&!x.p.includes('oauth'));
  assert.equal((await call(post.id)).isError,true);
  assert.equal(providerCalls,1);
  const oldPort=process.env.MCP_DAFTRA_PORT;process.env.MCP_DAFTRA_PORT=String(server.address().port);
  try{
    const result=await require('../mcp/daftra/gateway').list('products',{search:'test',page:1,limit:10});
    assert.equal(result.isError,false);assert.equal(providerCalls,2);
    await assert.rejects(require('../mcp/daftra/gateway').list('products',{page:0}));
  }finally{if(oldPort===undefined)delete process.env.MCP_DAFTRA_PORT;else process.env.MCP_DAFTRA_PORT=oldPort;}
 }finally{await stop(server);global.fetch=realFetch;for(const[k,v]of Object.entries(before))if(v===undefined)delete process.env[k];else process.env[k]=v;}
});
test('collector distinguishes unseen, online, degraded and stale hosts and restricts per-node writes',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'azops-'));
 const state=path.join(dir,'state.json');
 const config={admin_token_hash:hash(admin),hosts:[{id:'a',hostname:'host-a',token_hash:hash(key)},{id:'b',hostname:'host-b',token_hash:hash(other)}]};
 let now=Date.now();
 const make=()=>createCollector(config,state,{clock:()=>now,staleMs:180000});
 let server=make(),base=await start(server);
 const status=async(k=admin)=>realFetch(base+'/v1/status',{headers:auth(k)});
 const report=(id='a',host='host-a',ok=true)=>({schema:1,host_id:id,hostname:host,sampled_at:new Date(now).toISOString(),metrics:{cpu_count:4,memory_total_bytes:100,memory_available_bytes:40,disk_total_bytes:100,disk_available_bytes:50,load_1m:0.5,uptime_seconds:10,reboot_required:false},services:[{name:'api',ok,status:ok?200:503,elapsed_ms:10}],ignored:'never persist'});
 const send=(id,k,s)=>realFetch(base+'/v1/heartbeat/'+id,{method:'POST',headers:withJson(k),body:JSON.stringify(s)});
 try{
  assert.equal((await status(key)).status,401);
  assert.equal((await (await status()).json()).hosts[0].status,'unseen');
  assert.equal((await send('a',other,report())).status,401);
  assert.equal((await send('a',key,report('a','wrong'))).status,400);
  assert.equal((await send('a',key,report())).status,202);
  assert.equal((await send('a',key,report())).status,409);
  assert.equal((await send('b',other,report('b','host-b',false))).status,202);
  let data=await (await status()).json();assert.deepEqual(data.hosts.map(x=>x.status),['online','degraded']);
  assert.equal(fs.readFileSync(state,'utf8').includes('never persist'),false);
  await stop(server);server=make();base=await start(server);
  assert.equal((await (await status()).json()).hosts[0].status,'online');
  now+=181000;
  assert.equal((await (await status()).json()).hosts[0].status,'stale');
  const stale=report();stale.sampled_at=new Date(now-130000).toISOString();assert.equal((await send('a',key,stale)).status,400);
  assert.equal((await realFetch(base+'/')).status,200);
  const rpc=async(k,method,params={})=>realFetch(base+'/mcp',{method:'POST',headers:withJson(k),body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
  assert.equal((await rpc(key,'tools/list')).status,401);
  const list=await (await rpc(admin,'tools/list')).json();
  assert.deepEqual(list.result.tools.map(x=>x.name),['ops_status']);
  const read=await (await rpc(admin,'tools/call',{name:'ops_status'})).json();
  assert.equal(JSON.parse(read.result.content[0].text).hosts[0].status,'stale');
  assert.equal((await (await rpc(admin,'tools/call',{name:'restart'})).json()).error.code,-32601);
 }finally{await stop(server);fs.rmSync(dir,{recursive:true,force:true});}
});
test('agent only permits HTTPS collector and loopback service checks; checks actual host identity',async()=>{
 const c={collector_url:'https://ops.example.invalid/ops',host_id:'node',expected_hostname:os.hostname().split('.')[0],token:key,services:[]};
 assert.equal(validateAgent(c),c);
 assert.throws(()=>validateAgent({...c,collector_url:'http://ops.example.invalid'}));
 assert.throws(()=>validateAgent({...c,services:[{name:'bad',url:'http://169.254.169.254/latest'}]}));
 await assert.rejects(sample({...c,expected_hostname:'wrong-host'}));
 const data=await sample(c);assert.equal(data.host_id,'node');assert.ok(data.metrics.memory_total_bytes>0);
});
test('provisioning generates independent node keys and refuses an existing directory',()=>{
 const {spawnSync}=require('node:child_process');
 const {validateConfig}=require('../ops/protocol');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'az-provision-')),dir=path.join(root,'new');
 const args=[path.join(__dirname,'../ops/provision.js'),dir,'https://ops.example.invalid/ops','a=host-a','b=host-b','c=host-c','d=host-d'];
 try{
   let run=spawnSync(process.execPath,args,{encoding:'utf8'});assert.equal(run.status,0);
   const config=validateConfig(JSON.parse(fs.readFileSync(path.join(dir,'ops-collector.json'),'utf8')));
   const secrets=config.hosts.map(h=>JSON.parse(fs.readFileSync(path.join(dir,h.id+'.agent.json'),'utf8')));
   assert.equal(new Set(secrets.map(s=>s.token)).size,4);
   for(const s of secrets){assert.ok(!run.stdout.includes(s.token));assert.equal(hash(s.token),config.hosts.find(h=>h.id===s.host_id).token_hash);}
   assert.equal(fs.statSync(path.join(dir,'a.agent.json')).mode&0o777,0o600);
   run=spawnSync(process.execPath,args,{encoding:'utf8'});assert.notEqual(run.status,0);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

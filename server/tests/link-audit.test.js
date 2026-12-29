'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const {once}=require('node:events');
const {buildRegistry,runAudit,probe,files}=require('../scripts/link-audit');
test('registry includes real service/alias paths, arrays, unmounted sources, frontend and source catalogs',()=>{
 const r=buildRegistry();
 for(const [svc,p,scope]of [['core','/api/telemetry/health','local'],['core','/api/v1/elevenlabs/health','local'],['core','/admin/dashboard','local'],['daftra','/daftra/healthz','public'],['ops','/ops/mcp','public'],['events','/events/paytabs','public'],['meta','/meta/mcp','public'],['frontend','/services/smart-light','public']])assert.ok(r.some(x=>x.service===svc&&x.path===p&&x.scope===scope),svc+p);
 assert.ok(r.some(x=>x.state==='not-mounted'&&x.source==='routes/firebase.js'));
 assert.equal(r.filter(x=>x.service==='daftra-provider').length,301);
 assert.equal(r.filter(x=>x.probe==='GET'&&x.method!=='GET').length,0);
 assert.ok(r.filter(x=>x.state==='dynamic'||x.state==='provider-catalog'||x.state==='optional-config').every(x=>x.probe!=='GET'));
 assert.ok(files().some(x=>x.path==='ops/dashboard.html'));
 assert.ok(files().some(x=>x.path==='scripts/maintenance/test-db.js'));
 assert.ok(files().some(x=>x.path==='database/postgres.js'));
});
test('audit differentiates protected, redirects, missing, SPA fallback, failing readiness and valid health',async()=>{
 let hits=0;
 const server=http.createServer((req,res)=>{
  hits++;assert.equal(req.method,'GET');assert.equal(req.headers.authorization,undefined);
  const p=req.url;
  if(p==='/protected'){res.writeHead(401);return res.end();}
  if(p==='/redirect'){res.writeHead(302,{location:'/side-effect'});return res.end();}
  if(p==='/missing'){res.writeHead(404);return res.end();}
  if(p==='/spa'){res.writeHead(200,{'content-type':'text/html'});return res.end('<html>app</html>');}
  res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({ok:p!=='/bad'}));
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const base='http://127.0.0.1:'+server.address().port;
 const r=(path,method='GET',mode='GET')=>({path,method,base_url:base,service:'core',probe:mode});
 try{
  for(const [path,expected]of [['/health','OK'],['/protected','PROTECTED'],['/redirect','REDIRECT'],['/missing','MISSING'],['/spa','UNEXPECTED_CONTENT'],['/bad','NOT_READY']])assert.equal((await probe(r(path))).outcome,expected);
  assert.equal((await probe(r('/delete','DELETE'))).outcome,'INVENTORY_ONLY');
  assert.equal((await probe(r('/send','GET','inventory'))).outcome,'INVENTORY_ONLY');
  assert.equal(hits,6);
 }finally{await new Promise(resolve=>{server.close(resolve);server.closeIdleConnections();});}
});
test('server API audit cannot redirect requests to unregistered origins',async()=>{
 await assert.rejects(runAudit({baseUrls:['https://example.invalid']}),/not registered/);
 await assert.rejects(runAudit({baseUrls:['https://alazab.com/private']}),/not registered/);
});

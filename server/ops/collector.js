'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { authorized,validateConfig,validateSample } = require('./protocol');
const { makeShutdown } = require('../lib/runtime');

function createCollector(config,stateFile,{clock=Date.now,staleMs=180000}={}) {
  validateConfig(config);
  fs.mkdirSync(path.dirname(stateFile),{recursive:true,mode:0o700});
  let state = Object.create(null);
  if (fs.existsSync(stateFile)) {
    const saved=JSON.parse(fs.readFileSync(stateFile,'utf8'));
    for(const h of config.hosts) if (Object.hasOwn(saved,h.id)) state[h.id]=saved[h.id];
  }
  const hosts=new Map(config.hosts.map(h=>[h.id,h]));
  const commit=(id,record)=>{
    const next=Object.assign(Object.create(null),state,{[id]:record});
    const tmp=stateFile+'.tmp';
    fs.writeFileSync(tmp,JSON.stringify(next),{mode:0o600});
    fs.renameSync(tmp,stateFile); state=next;
  };
  const dashboard=fs.readFileSync(path.join(__dirname,'dashboard.html'));
  return http.createServer({requestTimeout:10000,headersTimeout:5000},async(req,res)=>{
    const json=(code,data)=>{res.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(data));};
    const route=(req.url||'').split('?')[0];
    if(req.method==='GET'&&route==='/health')return json(200,{ok:true,service:'alazab-ops'});
    if(req.method==='GET'&&route==='/'){
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Frame-Options':'DENY','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"});
      return res.end(dashboard);
    }
    const snapshot=()=>({checked_at:new Date(clock()).toISOString(),hosts:config.hosts.map(h=>{
        const r=state[h.id]; if(!r)return {id:h.id,hostname:h.hostname,status:'unseen'};
        const age=Math.max(0,clock()-r.received_ms);
        const status=age>staleMs?'stale':r.sample.services.some(s=>!s.ok)?'degraded':'online';
        return {id:h.id,hostname:h.hostname,status,age_ms:age,...r.sample};
      })});
    if(req.method==='GET'&&route==='/v1/status'){
      if(!authorized(req.headers.authorization,config.admin_token_hash))return json(401,{error:'Unauthorized'});
      return json(200,snapshot());
    }
    // Stateless MCP endpoint: the same private admin credential, one read-only tool.
    if(req.method==='POST'&&route==='/mcp'){
      if(!authorized(req.headers.authorization,config.admin_token_hash))return json(401,{error:'Unauthorized'});
      if(Number(req.headers['content-length'])>65536)return json(413,{error:'Payload too large'});
      try{
        let n=0;const chunks=[];
        for await(const chunk of req){n+=chunk.length;if(n>65536){json(413,{error:'Payload too large'});req.destroy();return;}chunks.push(chunk);}
        let m;
        try{m=JSON.parse(Buffer.concat(chunks).toString());}catch{return json(400,{jsonrpc:'2.0',id:null,error:{code:-32700,message:'Parse error'}});}
        const rpcError=(code,message)=>json(200,{jsonrpc:'2.0',id:m?.id??null,error:{code,message}});
        if(!m||Array.isArray(m)||m.jsonrpc!=='2.0'||typeof m.method!=='string')return rpcError(-32600,'Invalid Request');
        if(m.id===undefined){res.writeHead(202);return res.end();}
        const result=data=>json(200,{jsonrpc:'2.0',id:m.id,result:data});
        if(m.method==='initialize'){
          const supported=['2025-03-26','2025-06-18','2025-11-25'];
          return result({protocolVersion:supported.includes(m.params?.protocolVersion)?m.params.protocolVersion:supported.at(-1),capabilities:{tools:{listChanged:false}},serverInfo:{name:'alazab-ops',version:'1.0.0'}});
        }
        if(m.method==='ping')return result({});
        if(m.method==='tools/list')return result({tools:[{name:'ops_status',description:'Read the latest authenticated ALAZAB host and service reports. Does not execute commands.',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:{readOnlyHint:true,destructiveHint:false}}]});
        if(m.method==='tools/call'&&m.params?.name==='ops_status')return result({content:[{type:'text',text:JSON.stringify(snapshot())}],isError:false});
        return rpcError(-32601,'Method not found');
      }catch{if(!res.headersSent)json(500,{error:'Internal error'});else res.end();}
    }
    const match=/^\/v1\/heartbeat\/([A-Za-z0-9_.-]+)$/.exec(route);
    if(req.method!=='POST'||!match)return json(404,{error:'Not found'});
    const host=hosts.get(match[1]);
    if(!host||!authorized(req.headers.authorization,host.token_hash))return json(401,{error:'Unauthorized'});
    if(Number(req.headers['content-length'])>65536)return json(413,{error:'Payload too large'});
    let bytes=0;const chunks=[];
    try{
      for await(const chunk of req){bytes+=chunk.length;if(bytes>65536){json(413,{error:'Payload too large'});req.destroy();return;}chunks.push(chunk);}
      let sample;
      try{sample=validateSample(JSON.parse(Buffer.concat(chunks).toString()),host,clock());}catch{return json(400,{error:'Invalid sample'});}
      if(state[host.id]&&Date.parse(sample.sampled_at)<=Date.parse(state[host.id].sample.sampled_at))return json(409,{error:'Duplicate or out-of-order sample'});
      commit(host.id,{received_ms:clock(),sample});
      return json(202,{accepted:true});
    }catch{if(!res.headersSent)json(503,{error:'State unavailable'});else res.end();}
  });
}
if(require.main===module){
  try{
    const config=JSON.parse(fs.readFileSync(process.env.AZ_OPS_CONFIG||'/etc/alazab/ops-collector.json','utf8'));
    const port=Number(process.env.AZ_OPS_PORT||4020);
    if(!Number.isInteger(port)||port<1||port>65535)throw Error('Invalid port');
    const server=createCollector(config,process.env.AZ_OPS_STATE||'/var/lib/alazab-ops/state.json');
    const {shutdown}=makeShutdown(server);
    server.on('error',e=>{console.error('[ops]',e.code);process.exit(78);});
    process.on('SIGTERM',()=>shutdown('SIGTERM'));process.on('SIGINT',()=>shutdown('SIGINT'));
    server.listen(port,'127.0.0.1',()=>console.log('ALAZAB Ops collector listening',port));
  }catch(e){console.error('[ops] startup:',e.message);process.exitCode=78;}
}
module.exports={createCollector};

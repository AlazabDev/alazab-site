'use strict';
const fs = require('node:fs');
const UPSTREAM = 'https://mcp.alazab.com/secrets';
const PROBE = 'uberfix/ELEVENLABS_UBERFIX_API_KEY';
const valid = name => typeof name === 'string' && /^[a-z][a-z0-9-]{0,31}\/[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(name);
function privateFile(file) {
  const stat=fs.lstatSync(file);
  if(!stat.isFile() || (stat.mode & 0o077)) throw Error('Private configuration required');
  return fs.readFileSync(file,'utf8');
}
function createTools(config,{fetcher=globalThis.fetch}={}) {
  function rights(client) {
    try {
      const p=JSON.parse(privateFile(config.grantsFile));
      const entry=p.clients && Object.hasOwn(p.clients,client)?p.clients[client]:null;
      if(!entry || !Array.isArray(entry.read) || !Array.isArray(entry.use)) return {read:[],use:[]};
      if(!entry.read.every(valid)||!entry.use.every(x=>valid(x)&&entry.read.includes(x)))return {read:[],use:[]};
      return entry;
    } catch { return {read:[],use:[]}; }
  }
  async function upstream(name,args) {
    const token=privateFile(config.upstreamTokenFile).trim();
    if(!/^[a-f0-9]{64}$/.test(token))throw Error('Backend unavailable');
    const r=await fetcher(UPSTREAM,{method:'POST',redirect:'error',signal:AbortSignal.timeout(20000),headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
    if(!r.ok)throw Error('Backend unavailable');
    const b=await r.json(),result=b.result;
    if(!result || result.isError || typeof result.content?.[0]?.text!=='string')throw Error('Backend operation failed');
    return JSON.parse(result.content[0].text);
  }
  function meta(m) {
    if(!m||!valid(m.name))throw Error('Invalid metadata');
    return {name:m.name,backend:['local','azure'].includes(m.backend)?m.backend:'unknown',enabled:m.enabled===true,updated_at:typeof m.updated_at==='string'&&/^\d{4}-\d{2}-\d{2}T/.test(m.updated_at)?m.updated_at.slice(0,32):null};
  }
  const allow=(id,name,kind)=>valid(name)&&rights(id)[kind].includes(name);
  const schema=(props={},required=[])=>({type:'object',properties:props,required,additionalProperties:false});
  const named=schema({name:{type:'string'}},['name']);
  const tool=(name,description,inputSchema,kind,handler)=>({name,title:name,description,inputSchema,annotations:{readOnlyHint:kind==='read',destructiveHint:false,openWorldHint:false},allowed:id=>rights(id)[kind].length>0,handler});
  const readGuard=(id,name)=>{if(!allow(id,name,'read'))throw Error('Access denied');};
  const run=async(id,name)=>{
    if(!allow(id,name,'use')||name!==PROBE)throw Error('Access denied or unsupported operation');
    const r=await upstream('secrets_test',{name});
    return {ok:r.ok===true,http_status:Number.isInteger(r.http_status)?r.http_status:null,operation:'uberfix_status_probe'};
  };
  return [
    tool('secrets_list','List only explicitly authorized secret names and metadata.',schema(),'read',async(_,{client_id:id})=>{
      const grant=rights(id).read;
      const data=await upstream('secrets_list',{});
      if(!Array.isArray(data))throw Error('Invalid metadata');
      return data.filter(m=>grant.includes(m?.name)).map(meta);
    }),
    tool('secrets_metadata','Read metadata for one authorized secret; never its value.',named,'read',async({name},{client_id:id})=>{readGuard(id,name);const m=await upstream('secrets_metadata',{name});if(m.name!==name)throw Error('Invalid metadata');return meta(m);}),
    tool('secrets_test','Read-only UberFix probe using an explicitly authorized key.',named,'use',async({name},{client_id:id})=>run(id,name)),
    tool('secrets_use','Execute the approved UberFix status probe.',schema({name:{type:'string'},operation:{type:'string',enum:['uberfix_status_probe']}},['name','operation']),'use',async({name,operation},{client_id:id})=>{if(operation!=='uberfix_status_probe')throw Error('Operation not allowed');return run(id,name);}),
    tool('secrets_audit','List audit events for explicitly authorized secret names.',schema(),'read',async(_,{client_id:id})=>{
      const grant=rights(id).read;const data=await upstream('secrets_audit',{});
      if(!Array.isArray(data))throw Error('Invalid audit');
      return data.filter(m=>grant.includes(m?.name)).map(m=>({name:m.name,at:typeof m.at==='string'&&/^\d{4}-\d{2}-\d{2}T/.test(m.at)?m.at.slice(0,32):null,action:['add','update','rename','renamed_to','revoke_access','test'].includes(m.action)?m.action:'other',result:['ok','failed'].includes(m.result)?m.result:'other'}));
    })
  ];
}
module.exports={createTools,privateFile};

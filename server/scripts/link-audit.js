#!/usr/bin/env node
'use strict';
// One registry for local services, public reverse-proxies, UI and project paths.
// Never sign webhooks, execute mutation routes, forward credentials or disable TLS validation.
const fs=require('node:fs');
const path=require('node:path');
const {ROOT,services,buildRegistry,files,verifyFiles}=require('./link-audit/registry');
function loadEnv(file=path.join(ROOT,'.env')){
  // Retain the old exported helper for callers; auditor deliberately does not use secrets.
  const env={...process.env};
  if(fs.existsSync(file)) for(const line of fs.readFileSync(file,'utf8').split(/\r?\n/)){
    const m=/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);if(m&&!(m[1] in env))env[m[1]]=m[2].replace(/^(['"])(.*)\1$/,'$2');
  }
  return env;
}
function bounded(value,min,max,fallback){if(value===undefined)return fallback;const n=Number(value);if(!Number.isInteger(n)||n<min||n>max)throw Error('Invalid numeric option');return n;}
async function probe(route,timeoutMs=8000){
  const result={...route,url:route.base_url?route.base_url+route.path:null,method:route.method,status:null,ok:null,ms:0,outcome:'INVENTORY_ONLY'};
  if(route.probe!=='GET'||route.method!=='GET')return result;
  const started=Date.now();
  try{
    const u=new URL(route.path,route.base_url);
    if(u.origin!==route.base_url||!['https:','http:'].includes(u.protocol)||u.username||u.password||u.search||u.hash)throw Error('Invalid target');
    const res=await fetch(u,{method:'GET',redirect:'manual',signal:AbortSignal.timeout(timeoutMs),headers:{Accept:'application/json,text/html;q=0.8','User-Agent':'ALAZAB-Link-Audit/3'}});
    result.status=res.status;result.content_type=res.headers.get('content-type')||'';
    const isApi=route.service!=='frontend'&&route.path!=='/'&&(!route.path.startsWith('/az/')||route.path.endsWith('.json'));
    let state;
    if([401,403].includes(res.status)){state='PROTECTED';}
    else if([301,302,303,307,308].includes(res.status)){state='REDIRECT';}
    else if(res.status===404||res.status===410){state='MISSING';}
    else if(res.status===405){state='METHOD_MISMATCH';}
    else if(res.status>=500){state='BROKEN';}
    else if(res.ok){
      if(isApi&&!result.content_type.includes('json'))state='UNEXPECTED_CONTENT';
      else if(isApi){
        const reader=res.body?.getReader();let total=0;const chunks=[];
        if(reader){try{while(true){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>65536){await reader.cancel();state='RESPONSE_LIMIT';break;}chunks.push(value);}}finally{reader.releaseLock();}}
        if(!state){try{const body=JSON.parse(Buffer.concat(chunks).toString());state=body?.ok===false||body?.ready===false||body?.alive===false?'NOT_READY':'OK';}catch{state='INVALID_JSON';}}
      }else state='OK';
    }else state='CHECK';
    await res.body?.cancel().catch(()=>{});
    result.outcome=state;result.ok=state==='OK'?true:['PROTECTED','REDIRECT','CHECK'].includes(state)?null:false;
  }catch(e){result.outcome=e.name==='TimeoutError'||e.name==='AbortError'?'TIMEOUT':'UNREACHABLE';result.ok=false;}
  result.ms=Date.now()-started;return result;
}
function oRoute(r,options){return options.includeOptional&&r.probe==='optional-GET'?{...r,probe:'GET'}:r;}
async function runAudit(options={}){
 const registry=buildRegistry();
 const known=new Set(registry.map(r=>r.base_url).filter(Boolean));
 const requested=(options.baseUrls|| (options.baseUrl?[options.baseUrl]:[])).flatMap(v=>String(v).split(/[\s,]+/)).filter(Boolean).map(v=>{const u=new URL(v);if(u.username||u.password||u.pathname!=='/'||u.search||u.hash||!known.has(u.origin))throw Error('Base URL not registered');return u.origin;});
 const scope=options.scope||'public';
 if(!['public','local','all'].includes(scope))throw Error('Invalid scope');
 const rows=registry.filter(r=>requested.length?requested.includes(r.base_url):scope==='all'?true:r.scope===scope);
 const timeout=bounded(options.timeoutMs??options.timeout,100,30000,8000);
 const concurrency=bounded(options.concurrency,1,12,4);
 const results=new Array(rows.length);let next=0;
 await Promise.all(Array.from({length:Math.min(concurrency,rows.length)},async()=>{while(next<rows.length){const i=next++;const r=rows[i];results[i]=await probe(oRoute(r,options),timeout);}}));
 const counts={};for(const r of results)counts[r.outcome]=(counts[r.outcome]||0)+1;
 const summary={ok:results.filter(r=>r.ok===true).length,failed:results.filter(r=>r.ok===false).length,unverified:results.filter(r=>r.ok===null&&r.outcome!=='INVENTORY_ONLY').length,skipped:counts.INVENTORY_ONLY||0,total:results.length,route_count:rows.length,base_urls:[...new Set(rows.map(r=>r.base_url).filter(Boolean))],checked_at:new Date().toISOString(),counts};
 return {ok:summary.failed===0&&summary.unverified===0&&summary.ok>0,summary,routes:rows,results};
}
function parseArgs(argv){
 const o={baseUrls:[]};
 for(let i=0;i<argv.length;i++){
 const a=argv[i];if(a==='--base'||a==='--base-url')o.baseUrls.push(argv[++i]);else if(a.startsWith('--base='))o.baseUrls.push(a.slice(7));
 else if(a==='--local')o.scope='local';else if(a==='--all')o.scope='all';else if(a==='--public-only')o.scope='public';
 else if(a==='--include-optional')o.includeOptional=true;else if(a==='--inventory')o.inventory=true;else if(a==='--files')o.files=true;else if(a==='--verify-files')o.verifyFiles=true;else if(a==='--json')o.json=true;
 else if(a==='--timeout')o.timeoutMs=argv[++i];else if(a.startsWith('--timeout='))o.timeoutMs=a.slice(10);else if(a==='--concurrency')o.concurrency=argv[++i];else if(a.startsWith('--concurrency='))o.concurrency=a.slice(14);
 else if(a==='--missing'){if(argv[i+1]&&!argv[i+1].startsWith('--'))o.baseUrls.push(argv[++i]);}
 else if(a==='--help'||a==='-h')o.help=true;else throw Error('Unknown argument: '+a);
 }
 if(!o.baseUrls.length&&process.env.LINK_BASE_URLS)o.baseUrls=String(process.env.LINK_BASE_URLS).split(/[\s,]+/).filter(Boolean);
 return o;
}
function table(rows){for(const r of rows)console.log([r.outcome||r.probe,r.status??'-',r.method,r.base_url||'(unmounted)',r.path,r.service,r.source].join('\t'));}
async function main(){
 const o=parseArgs(process.argv.slice(2));
 if(o.help){console.log('bash ts-links.sh [--inventory | --files | --verify-files | --local | --all | --base URL | --missing [URL]] [--include-optional] [--json] [--timeout MS] [--concurrency N]');return;}
 if(o.verifyFiles){const result=verifyFiles();console.log(JSON.stringify(result,null,2));process.exitCode=result.ok?0:1;return;}
 if(o.files){const entries=files();if(o.json)console.log(JSON.stringify(entries,null,2));else for(const e of entries)console.log(e.kind+'\t'+e.path);return;}
 if(o.inventory){const routes=buildRegistry();if(o.json)console.log(JSON.stringify({services,routes},null,2));else{table(routes);console.log('Inventory:',routes.length,'entries');}return;}
 const report=await runAudit(o);
 if(o.json)console.log(JSON.stringify(report,null,2));else{table(report.results);console.log(JSON.stringify(report.summary,null,2));}
 process.exitCode=report.ok?0:1;
}
if(require.main===module)main().catch(e=>{console.error('LINK_AUDIT_FAILED:',e.message);process.exitCode=2;});
module.exports={buildRegistry,runAudit,loadEnv,probe,files,verifyFiles};

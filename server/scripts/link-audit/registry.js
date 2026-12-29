'use strict';
const fs=require('node:fs');
const path=require('node:path');
const ROOT=path.resolve(__dirname,'../..');
const read=f=>fs.readFileSync(path.join(ROOT,f),'utf8');
const json=f=>JSON.parse(read(f));
const port=(key,fallback)=>{const n=Number(process.env[key]||fallback);if(!Number.isInteger(n)||n<1||n>65535)throw Error('Invalid port: '+key);return n;};
const local=(key,p)=>'http://127.0.0.1:'+port(key,p);
const services={
  core:local('PORT',3004),mcp:local('MCP_PORT',4005),daftra:local('MCP_DAFTRA_PORT',4007),
  events:local('CENTRAL_WEBHOOK_PORT',4010),openai:local('OPENAI_MCP_PORT',4015),knowledge:local('KNOWLEDGE_MCP_PORT',4018),
  ops:local('AZ_OPS_PORT',4020),meta:local('META_MCP_PORT',8187),mail:local('MAIL_GATEWAY_PORT',8877)
};
const site='https://alazab.com', api='https://api.alazab.com';
const join=(a,b)=>((a==='/'?'':a.replace(/\/$/,''))+'/'+b.replace(/^\//,'')).replace(/\/$/,'')||'/';
const parameterized=p=>/[:*{}\[\]?#]/.test(p);
const SAFE_CORE=new Set(['/health','/ready','/api/health','/api/tiktok/health','/api/telemetry/health','/api/ionic/health','/api/elevenlabs/health','/api/v1/elevenlabs/health','/api/cal/webhook/health','/api/mcp/health','/api/v1/status','/auth/v1/status','/api/admin/status','/api/admin/routes']);
const SAFE_SERVICE={mcp:new Set(['/health']),daftra:new Set(['/health','/healthz']),events:new Set(['/health','/ready']),openai:new Set(['/health','/.well-known/oauth-protected-resource']),knowledge:new Set(['/health']),ops:new Set(['/','/health']),meta:new Set(['/health','/.well-known/oauth-protected-resource','/.well-known/oauth-authorization-server']),mail:new Set(['/health'])};
function scan(file,prefix='',names='app|router'){
  const src=read(file), result=[];
  // Static literal routes and literal arrays; never import a service or execute source.
  const re=new RegExp('^\\s*(?:'+names+')\\.(get|post|put|patch|delete|all|head|options)\\(\\s*(\\[[^\\]\\n]*\\]|["\'](?:[^"\'\\n]*)["\'])','gmi');
  for(const match of src.matchAll(re)){
    const paths=[...match[2].matchAll(/["']([^"']*)["']/g)].map(x=>x[1]);
    for(const p of paths)result.push({method:match[1].toUpperCase(),path:join(prefix,p),declared_path:p,mount:prefix||'/',source:file,line:src.slice(0,match.index).split('\n').length});
  }
  return result;
}
function files(){
  const out=[];
  function walk(dir=''){
    for(const e of fs.readdirSync(path.join(ROOT,dir),{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
      const p=dir?dir+'/'+e.name:e.name;
      if(['node_modules','.git','logs','coverage','.cache'].includes(e.name)||(/^\.env(?:\.|$)/.test(e.name)&&!e.name.endsWith('.example'))||/\.(?:pem|key|p12|pfx)$/i.test(e.name))continue;
      const kind=e.isDirectory()?'directory':e.isFile()?'file':e.isSymbolicLink()?'symlink':'other';
      out.push({path:p,kind,group:dir.split('/')[0]||'root'});
      if(e.isDirectory())walk(p);
    }
  }walk();return out;
}
function buildRegistry(){
  const all=[];
  function add(r,{service,origin=services[service]||site,scope='local',state='source',safe=false,group=service}={}){
    const probe=safe&&r.method==='GET'&&!parameterized(r.path)?(state==='optional-config'?'optional-GET':'GET'):'inventory';
    all.push({...r,service,base_url:origin,scope,state,group,auth:'unknown',probe,note:probe==='GET'?'read-only approved probe':'inventory only'});
  }
  function source(r,service){add(r,{service,safe:service==='core'?SAFE_CORE.has(r.path):SAFE_SERVICE[service]?.has(r.path)});}
  for(const r of scan('index.js'))source(r,'core');
  const index=read('index.js');
  const requires=new Map([...index.matchAll(/const\s+(\w+)\s*=\s*require\(['"]\.\/routes\/([^'"]+)['"]\)/g)].map(m=>[m[1],'routes/'+m[2]+'.js']));
  const mounted=new Set();
  for(const m of index.matchAll(/app\.use\(\s*(['"])([^'"]+)\1\s*,\s*(?:\w+(?:\.\w+)?\s*,\s*)*(\w+(?:\.\w+)?)\s*\)/g)){
    const f=requires.get(m[3].split('.')[0]);if(!f)continue;mounted.add(f);for(const r of scan(f,m[2],'router'))source(r,'core');
  }
  for(const file of fs.readdirSync(path.join(ROOT,'routes')).filter(f=>f.endsWith('.js'))){
    const f='routes/'+file;if(mounted.has(f))continue;
    for(const r of scan(f,'','router'))add(r,{service:'unmounted',origin:null,scope:'inventory',state:'not-mounted'});
  }
  // Runtime dynamic routes are inventory only; their target URLs are never loaded into the report.
  for(const r of json('config/dynamic-endpoints.json'))if(typeof r.path==='string'&&r.path.startsWith('/')&&!r.path.startsWith('//'))add({method:String(r.method||'ALL').toUpperCase(),path:r.path,source:'config/dynamic-endpoints.json'},{service:'core',state:'dynamic'});
  for(const [f,svc,prefix] of [
    ['mcp/server.js','mcp',''],['central-webhook/server.js','events',''],['central-webhook/router.js','events',''],['central-webhook/paytabs.js','events','/paytabs'],
    ['mcp/openai/server.js','openai',''],['mcp/knowledge/server.js','knowledge',''],['mcp/knowledge/oauth.js','knowledge','/oauth'],
    ['mcp/meta/src/server.mjs','meta',''],['mcp/meta/src/oauth.mjs','meta',''],['mail-gateway/index.mjs','mail','']
  ])for(const r of scan(f,prefix))source(r,svc);
  for(const [svc,f,entries] of [
     ['daftra','mcp/daftra/bootstrap.js',[['GET','/health'],['GET','/healthz'],['GET','/mcp'],['POST','/mcp'],['OPTIONS','/mcp']]],
     ['ops','ops/collector.js',[['GET','/'],['GET','/health'],['GET','/v1/status'],['POST','/v1/heartbeat/:hostId'],['POST','/mcp']]],
     ['knowledge','mcp/knowledge/oauth.js',[['GET','/.well-known/oauth-protected-resource/knowledge/mcp'],['GET','/.well-known/oauth-authorization-server/knowledge'],['GET','/.well-known/openid-configuration/knowledge'],['GET','/.well-known/oauth-authorization-server'],['GET','/.well-known/openid-configuration']]]
  ])for(const [method,p]of entries)source({method,path:p,source:f},svc);
  // All public proxy mappings from supplied Nginx configuration. Regex/prefix entries remain inventory only
  // unless a known upstream route has an explicit safe probe.
  const configs=[['config/alazab.com',site],...fs.readdirSync(path.join(ROOT,'deploy/nginx')).filter(n=>n.endsWith('.conf')&&n!=='alazab-bootstrap-http.conf').map(n=>['deploy/nginx/'+n,api]),['mcp/meta/deploy/nginx-location.conf',api]];
  const originals=all.slice();
  const byPort={3004:'core',4005:'mcp',4007:'daftra',4010:'events',4015:'openai',4018:'knowledge',4020:'ops',8187:'meta',8877:'mail'};
  for(const [f,origin]of configs){
    const src=read(f);
    for(const m of src.matchAll(/^\s*location\s+(?:(=|\^~|~\*|~)\s+)?([^\s{]+)\s*\{([^}]*?)\}/gm)){
      const [,mode='',loc,body]=m;
      const upstream=/proxy_pass\s+http:\/\/127\.0\.0\.1:(\d+)([^;\s]*)\s*;/.exec(body);
      const svc=upstream?byPort[upstream[1]]:null;
      const state=f.includes('alazab-ops')?'optional-config':'nginx-config';
      add({method:'ALL',path:loc,source:f},{service:'nginx',origin,scope:'public',state});
      if(svc&&!mode.startsWith('~')){
        const target=upstream[2]||loc, matches=originals.filter(r=>r.service===svc&&(mode==='='?r.path===target:r.path===target.replace(/\/$/,'')||r.path.startsWith(target.endsWith('/')?target:target+'/')));
        for(const r of matches){
          const suffix=mode==='='?'':r.path.slice(target.replace(/\/$/,'').length);
          const alias=mode==='='?loc:(loc.replace(/\/$/,'')+suffix||'/');
          add({...r,path:alias,source:r.source+' + '+f},{service:svc,origin,scope:'public',state,safe:r.probe==='GET'});
        }
        if(!matches.length)add({method:'ALL',path:loc,source:f},{service:svc,origin,scope:'public',state});
      }else add({method:'ALL',path:loc,source:f},{service:'nginx',origin,scope:'public',state});
    }
  }
  // Known public UI routes are from a pinned frontend file, not runtime claims.
  const frontend=json('scripts/link-audit/frontend.routes.json');
  const guarded=/^\/(?:admin(?:[-/]|$)|dashboard|profile|settings|messages|maintenance(?:\/|$)|maintenance-list|project-management|receipts|whatsapp-setup|whatsapp-management|chatbot-training|quotation-management|webhook-monitor|meta-accounts|internal-webhook)/;
  for(const p of frontend.paths)add({method:'GET',path:p,source:frontend.source},{service:'frontend',origin:site,scope:'public',state:'pinned-frontend',safe:!guarded.test(p)&&!parameterized(p)});
  for(const p of ['/az/','/az/manifest.json'])add({method:'GET',path:p,source:'config/alazab.com'},{service:'knowledge-portal',origin:site,scope:'public',state:'nginx-config',safe:true});
  for(const [origin,p,svc]of [['https://ollama.alazab.com','/api/version','ollama'],['https://ollama.alazab.com','/api/tags','ollama'],['https://n8n.alazab.com','/healthz/readiness','n8n'],['https://cloud.alazab.com','/','cloud'],['https://erp.alazab.com','/','erp'],['https://uberfix.alazab.com','/','uberfix']])add({method:'GET',path:p,source:'previous user-provided deployment context'},{service:svc,origin,scope:'public',state:'historical-unverified',safe:false});
  // Preserve legacy but unverified paths without performing side-effecting probes.
  for(const [method,p]of [['GET','/webhook/wauf/whatsapp'],['POST','/webhook/wauf/whatsapp'],['GET','/api/v1/webhook/wauf/whatsapp'],['POST','/api/v1/webhook/wauf/whatsapp']])add({method,path:p,source:'legacy ts-links.sh'},{service:'legacy',origin:site,scope:'public',state:'legacy-unverified'});
  // Provider catalogs are method/path inventory, never send live financial operations.
  for(const op of json('mcp/daftra/source/catalog.json'))add({method:op.m,path:op.p,source:'mcp/daftra/source/catalog.json',operation_id:op.id},{service:'daftra-provider',origin:null,scope:'inventory',state:'provider-catalog'});
  for(const op of json('mcp/catalog/daftra-operations.json').operations)add({method:op.method,path:op.path,source:'mcp/catalog/daftra-operations.json',operation_id:op.operation_id||op.key},{service:'daftra-legacy-catalog',origin:null,scope:'inventory',state:'legacy-provider-catalog'});
  const unique=new Map();
  for(const r of all){const k=[r.base_url,r.service,r.method,r.path,r.operation_id||''].join('|');const old=unique.get(k);if(!old||r.probe==='GET')unique.set(k,r);}
  return [...unique.values()].sort((a,b)=>[a.base_url,a.path,a.method].join('|').localeCompare([b.base_url,b.path,b.method].join('|')));
}
function verifyFiles(){
  const entries=files(),references=[];
  const resolve=(from,spec)=>{
    const abs=path.resolve(ROOT,path.dirname(from),spec);
    const candidates=[abs,...['.js','.mjs','.cjs','.ts','.json'].map(e=>abs+e),...['index.js','index.ts','index.mjs'].map(e=>path.join(abs,e))];
    const resolved=candidates.find(p=>p.startsWith(ROOT+path.sep)&&fs.existsSync(p)&&fs.statSync(p).isFile());
    references.push({from,specifier:spec,resolved:resolved?path.relative(ROOT,resolved):null,ok:Boolean(resolved)});
  };
  for(const f of entries.filter(x=>x.kind==='file'&&/\.(?:js|mjs|cjs|ts)$/.test(x.path))){
    // Ignore commented examples, strings containing arbitrary text, and nonrelative packages.
    const src=read(f.path);
    const re=/(?:\brequire\(\s*|\bfrom\s+|\bimport\s*\(\s*)['"]((?:\.\.?\/)[^'"\n]+)['"]/g;
    for(const m of src.matchAll(re))resolve(f.path,m[1]);
  }
  for(const app of require('../../ecosystem.config').apps)resolve('ecosystem.config.js',app.script);
  const failures=references.filter(r=>!r.ok);
  return {ok:failures.length===0,files:entries.filter(e=>e.kind==='file').length,directories:entries.filter(e=>e.kind==='directory').length,reference_count:references.length,failures};
}
module.exports={ROOT,services,buildRegistry,files,scan,verifyFiles};

'use strict';
const fs=require('node:fs');
const os=require('node:os');
const {ID}=require('./protocol');
function validateAgent(c){
  const url=new URL(c.collector_url);
  if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash)throw Error('Collector must use HTTPS');
  if(!ID.test(c.host_id)||!ID.test(c.expected_hostname)||!(/^[A-Za-z0-9_-]{32,160}$/).test(c.token||''))throw Error('Invalid agent identity');
  if(!Array.isArray(c.services)||c.services.length>50)throw Error('Invalid services');
  const names=new Set();
  for(const s of c.services){
    const u=new URL(s.url);
    if(!ID.test(s.name)||names.has(s.name)||u.protocol!=='http:'||u.hostname!=='127.0.0.1'||u.username||u.password||u.search||u.hash)throw Error('Service checks must be unique and loopback HTTP');
    names.add(s.name);
  }
  return c;
}
async function probe(s){
  const start=Date.now();
  try{
    const r=await fetch(s.url,{signal:AbortSignal.timeout(3000),redirect:'error'});
    let ok=r.ok;
    if(r.headers.get('content-type')?.includes('application/json')){
      const reader=r.body.getReader();let n=0;const chunks=[];
      try{while(true){const {done,value}=await reader.read();if(done)break;n+=value.length;if(n>65536){await reader.cancel();throw Error('Response too large');}chunks.push(value);}}finally{reader.releaseLock();}
      const body=JSON.parse(Buffer.concat(chunks).toString());ok=ok&&body.ok!==false&&body.ready!==false&&body.alive!==false;
    }else await r.body?.cancel();
    return {name:s.name,ok,status:r.status,elapsed_ms:Date.now()-start};
  }catch{return {name:s.name,ok:false,status:null,elapsed_ms:Date.now()-start};}
}
async function sample(c){
  const actual=os.hostname().split('.')[0];
  if(actual!==c.expected_hostname)throw Error('Wrong host identity');
  const mem=fs.readFileSync('/proc/meminfo','utf8').match(/^MemAvailable:\s+(\d+) kB/m);
  const disk=fs.statfsSync('/');
  return {schema:1,host_id:c.host_id,hostname:actual,sampled_at:new Date().toISOString(),metrics:{
    cpu_count:os.cpus().length,memory_total_bytes:os.totalmem(),memory_available_bytes:mem?Math.min(os.totalmem(),Number(mem[1])*1024):os.freemem(),
    disk_total_bytes:disk.blocks*disk.bsize,disk_available_bytes:disk.bavail*disk.bsize,load_1m:os.loadavg()[0],uptime_seconds:os.uptime(),reboot_required:fs.existsSync('/var/run/reboot-required')
  },services:await Promise.all(c.services.map(probe))};
}
async function main(){
  const c=validateAgent(JSON.parse(fs.readFileSync(process.env.AZ_OPS_AGENT_CONFIG||'/etc/alazab/ops-agent.json','utf8')));
  const body=await sample(c);
  const target=c.collector_url.replace(/\/+$/,'')+'/v1/heartbeat/'+encodeURIComponent(c.host_id);
  const r=await fetch(target,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+c.token},body:JSON.stringify(body),signal:AbortSignal.timeout(10000),redirect:'error'});
  if(r.status!==202)throw Error('Heartbeat rejected: HTTP '+r.status);
  await r.body?.cancel();console.log('Heartbeat accepted for',c.host_id);
}
if(require.main===module)main().catch(e=>{console.error('[ops-agent]',e.message);process.exitCode=1;});
module.exports={validateAgent,sample,probe};

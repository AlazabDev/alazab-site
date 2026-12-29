'use strict';
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {ID,hash}=require('./protocol');
const [dir,url,...entries]=process.argv.slice(2);
if(!dir||!url||!entries.length)throw Error('Usage: node ops/provision.js NEW_DIRECTORY https://HOST/ops id=actual-hostname ...');
const target=new URL(url);if(target.protocol!=='https:'||target.username||target.password||target.query||target.search||target.hash)throw Error('HTTPS collector URL required');
const pairs=entries.map(x=>x.split('='));
if(pairs.some(x=>x.length!==2||!ID.test(x[0])||!ID.test(x[1]))||new Set(pairs.map(x=>x[0])).size!==pairs.length)throw Error('Invalid or duplicate host identity');
const token=()=>crypto.randomBytes(32).toString('base64url');
const admin=token(),hosts=[],agents=[];
for(const [id,hostname] of pairs){const key=token();hosts.push({id,hostname,token_hash:hash(key)});agents.push({host_id:id,expected_hostname:hostname,collector_url:url,token:key,services:[]});}
fs.mkdirSync(dir,{mode:0o700});
const write=(name,data)=>fs.writeFileSync(path.join(dir,name),JSON.stringify(data,null,2)+'\n',{mode:0o600,flag:'wx'});
write('ops-collector.json',{admin_token_hash:hash(admin),hosts});
write('ops-admin.json',{token:admin});
for(const a of agents)write(a.host_id+'.agent.json',a);
console.log('Created private configuration directory for',hosts.length,'registered hosts. No tokens printed.');

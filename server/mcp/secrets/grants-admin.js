'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {createStateStore}=require('./oauth');
const {privateFile}=require('./tools');
const file=process.env.SECRETS_MCP_GRANTS_FILE||'/etc/alazab-secrets-mcp/grants.json';
const state=process.env.SECRETS_MCP_STATE_DIR||'/var/lib/alazab-secrets-mcp';
const [cmd,id,name,flag]=process.argv.slice(2);
const validName=s=>typeof s==='string'&&/^[a-z][a-z0-9-]{0,31}\/[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(s);
function main(){
  const p=fs.existsSync(file)?JSON.parse(privateFile(file)):{clients:{}};
  if(!p.clients || Array.isArray(p.clients)||typeof p.clients!=='object')throw Error('Invalid grant registry');
  if(cmd==='ls'){console.log(JSON.stringify(p,null,2));return;}
  if(!['grant','deny'].includes(cmd)||!id||!validName(name)||!['','--use'].includes(flag||''))throw Error('Usage: grants-admin.js ls | grant CLIENT NAME [--use] | deny CLIENT NAME');
  const clients=createStateStore(state).read().clients;
  if(!Object.hasOwn(clients,id))throw Error('Unknown secrets client');
  const e=Object.hasOwn(p.clients,id)?p.clients[id]:{read:[],use:[]};
  if(cmd==='grant'){
    if(flag==='--use'&&!clients[id].scopes.includes('secrets:use'))throw Error('Client lacks secrets:use scope');
    e.read=[...new Set([...e.read,name])];if(flag==='--use')e.use=[...new Set([...e.use,name])];
  }else{e.read=e.read.filter(x=>x!==name);e.use=e.use.filter(x=>x!==name);}
  p.clients[id]=e;fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  const tmp=file+'.'+crypto.randomUUID()+'.tmp';
  fs.writeFileSync(tmp,JSON.stringify(p,null,2)+'\n',{flag:'wx',mode:0o600});fs.renameSync(tmp,file);
  console.log(JSON.stringify({client:id,...e},null,2));
}
try{main()}catch(e){console.error(e.message);process.exitCode=1}

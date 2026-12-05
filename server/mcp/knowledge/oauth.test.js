'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const express=require('express');
const {createOAuth,CLIENT_ID,REDIRECT}=require('./oauth');
test('OAuth discovery, consent, PKCE, resource, replay and refresh',async()=>{
 const origin='https://api.alazab.com', resource=origin+'/knowledge/mcp', scope='knowledge';
 const clientSecret='a'.repeat(64), adminSecret='b'.repeat(64);
 const oauth=createOAuth({origin,resource,scope,clientSecret,adminSecret});
 const app=express();oauth.mount(app);
 const server=app.listen(0,'127.0.0.1');
 try {
  await new Promise((resolve,reject)=>{server.once('listening',resolve);server.once('error',reject);});
  const base='http://127.0.0.1:'+server.address().port;
  const meta=await (await fetch(base+'/.well-known/oauth-authorization-server/knowledge')).json();
  assert.equal(meta.issuer,oauth.resourceMetadata.authorization_servers[0]);
  const verifier='x'.repeat(64);
  const challenge=crypto.createHash('sha256').update(verifier).digest('base64url');
  const params=new URLSearchParams({client_id:CLIENT_ID,redirect_uri:REDIRECT,response_type:'code',resource,scope,state:'test',code_challenge:challenge,code_challenge_method:'S256'});
  const authorize=async()=> {
   const response=await fetch(base+'/knowledge/oauth/authorize?'+params);
   assert.equal(response.status,200);
   const ticket=(await response.text()).match(/name="ticket" value="([^"]+)"/)[1];
   const approved=await fetch(base+'/knowledge/oauth/authorize',{method:'POST',redirect:'manual',body:new URLSearchParams({ticket,secret:adminSecret,decision:'approve'})});
   assert.equal(approved.status,303);
   const u=new URL(approved.headers.get('location'));assert.equal(u.searchParams.get('iss'),meta.issuer);assert.equal(u.searchParams.get('state'),'test');
   return u.searchParams.get('code');
  };
  const token=async(data)=>fetch(base+'/knowledge/oauth/token',{method:'POST',headers:{Authorization:'Basic '+Buffer.from(CLIENT_ID+':'+clientSecret).toString('base64')},body:new URLSearchParams(data)});
  const code=await authorize();
  const body={grant_type:'authorization_code',code,redirect_uri:REDIRECT,resource,code_verifier:verifier};
  const response=await token(body);assert.equal(response.status,200);
  const grant=await response.json();
  assert.equal(oauth.authenticate({headers:{authorization:'Bearer '+grant.access_token}}).claims.aud,resource);
  assert.throws(()=>oauth.authenticate({headers:{}}));
  assert.equal((await token(body)).status,400);
  assert.equal((await token({...body,code:await authorize(),code_verifier:'y'.repeat(64)})).status,400);
  assert.equal((await token({...body,code:await authorize(),resource:origin})).status,400);
  const refreshBody={grant_type:'refresh_token',refresh_token:grant.refresh_token,resource};
  assert.equal((await token(refreshBody)).status,200);
  assert.equal((await token(refreshBody)).status,400);
 }finally{await new Promise(resolve=>server.close(resolve));}
});

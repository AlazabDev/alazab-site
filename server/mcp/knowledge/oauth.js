'use strict';
const crypto = require('node:crypto');
const express = require('express');

const CLIENT_ID = 'alazab-knowledge';
const REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';
const random = () => crypto.randomBytes(32).toString('base64url');
const digest = value => crypto.createHash('sha256').update(value).digest('base64url');
const same = (a,b) => typeof a === 'string' && typeof b === 'string' &&
  crypto.timingSafeEqual(Buffer.from(digest(a)), Buffer.from(digest(b)));

function createOAuth({origin, resource, scope, clientSecret = process.env.KNOWLEDGE_OAUTH_CLIENT_SECRET,
  adminSecret = process.env.KNOWLEDGE_OAUTH_ADMIN_SECRET}) {
  if (!clientSecret || !adminSecret || clientSecret.length < 32 || adminSecret.length < 32 || same(clientSecret, adminSecret))
    throw Error('Knowledge OAuth requires two distinct secrets of at least 32 characters');
  const issuer = origin + '/knowledge';
  const authorizePath = '/knowledge/oauth/authorize';
  const tokenPath = '/knowledge/oauth/token';
  const metadata = {
    issuer, authorization_endpoint: origin + authorizePath, token_endpoint: origin + tokenPath,
    response_types_supported: ['code'], grant_types_supported: ['authorization_code','refresh_token'],
    token_endpoint_auth_methods_supported: ['client_secret_basic'],
    code_challenge_methods_supported: ['S256'], scopes_supported: [scope],
    authorization_response_iss_parameter_supported: true
  };
  const resourceMetadata = {resource, authorization_servers:[issuer], scopes_supported:[scope],
    resource_documentation:'https://alazab.com/az/'};
  // Single PM2 instance. Tokens are intentionally revoked on process restart.
  const pending = new Map(), codes = new Map(), access = new Map(), refresh = new Map();
  const maps = [pending,codes,access,refresh];
  function prune() {
    for (const m of maps) for (const [k,v] of m) if (v.expires <= Date.now()) m.delete(k);
  }
  function put(map,value,ttl) {
    prune();
    if (map.size >= 2048) throw Error('OAuth capacity exceeded');
    const key = random();
    map.set(digest(key), {...value,expires:Date.now()+ttl});
    return key;
  }
  function get(map,key,consume=false) {
    if (typeof key !== 'string' || key.length > 256) return null;
    const hash=digest(key), value=map.get(hash);
    if (!value || value.expires <= Date.now()) { map.delete(hash); return null; }
    if (consume) map.delete(hash);
    return value;
  }
  function redirect(res,tx,fields) {
    const url = new URL(REDIRECT);
    for (const [k,v] of Object.entries({...fields,iss:issuer,state:tx.state})) if (v !== undefined) url.searchParams.set(k,v);
    return res.redirect(303,url.toString());
  }
  function oauthError(res,error,status=400) { return res.status(status).json({error}); }
  function authenticate(req) {
    const match = /^Bearer ([^\s]+)$/i.exec(String(req.headers.authorization || ''));
    const grant = match && get(access,match[1]);
    if (!grant || grant.resource !== resource || grant.scope !== scope || grant.clientId !== CLIENT_ID)
      throw Error('Invalid or expired Knowledge access token');
    return {user:{id:'alazab-admin'},claims:{client_id:CLIENT_ID,iss:issuer,aud:resource,scope},roles:['admin']};
  }
  function issue(res,grant) {
    const a=put(access,grant,3600000);
    const r=put(refresh,grant,30*86400000);
    return res.json({access_token:a,token_type:'Bearer',expires_in:3600,refresh_token:r,scope});
  }
  let failures=0, blockedUntil=0, windowStart=0;
  function mount(app) {
    const form=express.urlencoded({extended:false,limit:'8kb',parameterLimit:20});
    const headers=(_req,res,next)=>{
      res.set({'Cache-Control':'no-store','Pragma':'no-cache','Referrer-Policy':'no-referrer',
        'X-Frame-Options':'DENY','Content-Security-Policy':"default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"});
      next();
    };
    app.get('/.well-known/oauth-authorization-server/knowledge',(_req,res)=>res.json(metadata));
    app.get(authorizePath,headers,(req,res)=>{
      const q=req.query;
      if(q.client_id!==CLIENT_ID || q.redirect_uri!==REDIRECT) return oauthError(res,'invalid_request');
      const tx={state:typeof q.state==='string'?q.state:undefined,clientId:CLIENT_ID,resource,scope,challenge:q.code_challenge};
      if(q.response_type!=='code' || q.resource!==resource || (q.scope!==undefined && q.scope!==scope) ||
         q.code_challenge_method!=='S256' || typeof q.code_challenge!=='string' || !/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge) ||
         (q.state!==undefined && (typeof q.state!=='string' || q.state.length>2048)))
        return redirect(res,tx,{error:'invalid_request'});
      if (Date.now()<blockedUntil) return res.status(429).send('Try again later');
      const ticket=put(pending,tx,5*60000);
      res.type('html').send('<!doctype html><html lang="en"><meta charset="utf-8"><title>ALAZAB Knowledge</title><h1>ALAZAB Knowledge</h1><p>Authorize ChatGPT to read and write the knowledge directory.</p><form method="post" action="'+authorizePath+'"><input type="hidden" name="ticket" value="'+ticket+'"><label>Administrator secret <input type="password" name="secret" required autocomplete="current-password"></label><button name="decision" value="approve">Approve</button><button name="decision" value="deny" formnovalidate>Deny</button></form></html>');
    });
    app.post(authorizePath,headers,form,(req,res)=>{
      if(req.headers.origin && req.headers.origin!==origin) return oauthError(res,'invalid_request');
      const tx=get(pending,req.body.ticket,true);
      if(!tx) return oauthError(res,'invalid_request');
      if(req.body.decision==='deny') return redirect(res,tx,{error:'access_denied'});
      if(Date.now()<blockedUntil) return res.status(429).send('Try again later');
      if(Date.now()-windowStart>60000){windowStart=Date.now();failures=0;}
      if(req.body.decision!=='approve' || !same(req.body.secret,adminSecret)){
        if(++failures>=5) blockedUntil=Date.now()+60000;
        return redirect(res,tx,{error:'access_denied'});
      }
      failures=0;
      const code=put(codes,tx,120000);
      return redirect(res,tx,{code});
    });
    app.post(tokenPath,headers,form,(req,res)=>{
      const b=req.body || {};
      const auth=/^Basic ([A-Za-z0-9+/=]+)$/i.exec(String(req.headers.authorization||''));
      let valid=false;
      if(auth) {
        try {
          const decoded=Buffer.from(auth[1],'base64').toString('utf8');
          const i=decoded.indexOf(':');
          valid=i>0 && decodeURIComponent(decoded.slice(0,i).replace(/\+/g,' '))===CLIENT_ID &&
            same(decodeURIComponent(decoded.slice(i+1).replace(/\+/g,' ')),clientSecret);
        } catch (_) {}
      }
      if(!valid){res.set('WWW-Authenticate','Basic realm="knowledge"');return oauthError(res,'invalid_client',401);}
      if(b.client_id!==undefined && b.client_id!==CLIENT_ID) return oauthError(res,'invalid_client');
      if(b.grant_type==='authorization_code'){
        const tx=get(codes,b.code,true);
        if(!tx || b.redirect_uri!==REDIRECT || b.resource!==resource || typeof b.code_verifier!=='string' ||
          !/^[A-Za-z0-9._~-]{43,128}$/.test(b.code_verifier) || !same(digest(b.code_verifier),tx.challenge))
          return oauthError(res,'invalid_grant');
        return issue(res,{clientId:CLIENT_ID,resource,scope});
      }
      if(b.grant_type==='refresh_token'){
        const grant=get(refresh,b.refresh_token,true);
        if(!grant || (b.resource!==undefined && b.resource!==resource) || (b.scope!==undefined && b.scope!==scope))
          return oauthError(res,'invalid_grant');
        return issue(res,{clientId:CLIENT_ID,resource,scope});
      }
      return oauthError(res,'unsupported_grant_type');
    });
  }
  return {mount,authenticate,metadata,resourceMetadata};
}
module.exports={createOAuth,CLIENT_ID,REDIRECT};

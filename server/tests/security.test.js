'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const {safeEqual,bearer,verifySha256,requireConfiguredKey,allowedWebhookUrl}=require('../lib/request-security');
const admin=require('../middleware/requireAdminKey');
function invoke(fn,headers={}) {
  let status=200, next=false;
  const res={status(n){status=n;return this;},json(){return this;}};
  fn({headers},res,()=>{next=true;});
  return {status,next};
}
test('HMAC requires exact original bytes, nonempty secret and signature',()=>{
  const body=Buffer.from('{ "hello": "مرحبا" }');
  const sig='sha256='+crypto.createHmac('sha256','test-key').update(body).digest('hex');
  assert.equal(verifySha256(body,sig,'test-key'),true);
  for(const args of [[body,sig,''],[body,'','test-key'],[Buffer.from(JSON.stringify(JSON.parse(body))),sig,'test-key'],[body,sig.slice(0,-1),'test-key'],[null,sig,'test-key']]) assert.equal(verifySha256(...args),false);
});
test('keys are strict and fail closed',()=>{
  assert.equal(safeEqual('',''),false);
  assert.equal(bearer('secret'),'');
  assert.equal(bearer('Basic secret'),'');
  assert.equal(bearer('Bearer secret extra'),'');
  const fn=requireConfiguredKey(()=> 'secret');
  assert.deepEqual(invoke(fn,{authorization:'Bearer secret'}),{status:200,next:true});
  assert.deepEqual(invoke(fn,{'x-api-key':'secret'}),{status:200,next:true});
  assert.deepEqual(invoke(fn,{authorization:'secret'}),{status:401,next:false});
  assert.equal(invoke(requireConfiguredKey(()=>''),{'x-api-key':'secret'}).status,503);
  const old=process.env.ADMIN_API_KEY;
  try {
    process.env.ADMIN_API_KEY='admin-test';
    assert.equal(invoke(admin,{authorization:'admin-test'}).status,401);
    assert.equal(invoke(admin,{'x-admin-key':'admin-test'}).next,true);
    delete process.env.ADMIN_API_KEY;
    assert.equal(invoke(admin).status,503);
  } finally {if(old===undefined)delete process.env.ADMIN_API_KEY;else process.env.ADMIN_API_KEY=old;}
});
test('outbound webhook target requires explicit HTTPS hostname',()=>{
  const hosts='api.example.com, hook.example.com';
  assert.equal(allowedWebhookUrl('https://api.example.com/a',hosts),true);
  for(const url of ['http://api.example.com/a','https://api.example.com.evil.test/','https://api.example.com@evil.test/','https://api.example.com:8443/','http://127.0.0.1/','file:///etc/passwd','https://evil.test/']) assert.equal(allowedWebhookUrl(url,hosts),false,url);
  assert.equal(allowedWebhookUrl('https://api.example.com',''),false);
});
test('sensitive route declarations preserve access boundaries (static wiring)',()=>{
  const read=p=>fs.readFileSync(require('node:path').join(__dirname,'..',p),'utf8');
  const meta=read('routes/webhook.js');
  for(const [method,path] of [['get','events'],['delete','events'],['post','test'],['post','retry-mcp'],['get','config']])
    assert.ok(meta.includes("router."+method+"('/"+path+"', requireAdminKey"));
  assert.ok(meta.includes('verifySha256(rawBody,'));
  assert.ok(meta.includes('const rawBody = req.rawBody'));
  const app=read('index.js');assert.ok(app.includes("app.post('/api/webhook/whatsapp'"));assert.ok(!app.includes("app.use('/api/webhook', verifyMetaSignature)"));
  const v1=read('routes/elevenlabs-v1.js'); assert.ok(!v1.includes('config.adminApiKey || config.chatbotApiKey'));
  assert.ok(!read('routes/elevenlabs.js').includes('signature validation is disabled'));
  for(const route of ['create-payment-intent','create-checkout-session','create-subscription-session'])
    assert.ok(read('routes/stripe.js').includes("router.post('/"+route+"', requireAdminKey"));
});

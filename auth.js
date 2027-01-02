// Cloudflare Worker. The provider generates, delivers and validates codes.
const headers = {'cache-control':'no-store','x-content-type-options':'nosniff'};
const result = (data,status=200)=>Response.json(data,{status,headers});
const fail = (error,status=400)=>result({success:false,error},status);
const ok = (data={})=>result({success:true,...data});
const enc = new TextEncoder();
const hex = a=>Array.from(new Uint8Array(a),x=>x.toString(16).padStart(2,'0')).join('');
const random = ()=>hex(crypto.getRandomValues(new Uint8Array(32)));
const digest = async s=>hex(await crypto.subtle.digest('SHA-256',enc.encode(s)));
const canonical=(kind,s)=>{
 if(typeof s!=='string')return '';
 s=s.trim();
 if(kind==='sms')return /^\+[1-9]\d{6,14}$/.test(s)?s:'';
 if(kind!=='email'||s.length>160||!/^[-a-z0-9.!#$%&'*+/=?^_\x60{|}~]+@[a-z0-9.-]+\.[a-z]{2,63}$/i.test(s))return '';
 const [local,host]=s.split('@');
 if(local.length>64||local.startsWith('.')||local.endsWith('.')||s.includes('..')||host.split('.').some(part=>!part||part.length>63||part.startsWith('-')||part.endsWith('-')))return '';
 return s.toLowerCase();
};
const profile=row=>({channel:row.channel,destination:row.destination});
async function count(db,bucket,limit,window,now){
 const row=await db.prepare('INSERT INTO customer_throttles(bucket,n,expires) VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET n=CASE WHEN expires<=? THEN 1 ELSE n+1 END, expires=CASE WHEN expires<=? THEN excluded.expires ELSE expires END RETURNING n')
 .bind(bucket,now+window,now,now).first();
 return row.n<=limit;
}
// Limited trial accounts can use their account credentials with the trial Verify service.
// Prefer the API key pair for production. Credentials are bound as Worker secrets.
function credentials(env){
 if(/^SK[0-9a-f]{32}$/i.test(env.TWILIO_API_KEY||'')&&env.TWILIO_API_SECRET)
  return [env.TWILIO_API_KEY,env.TWILIO_API_SECRET];
 if(/^AC[0-9a-f]{32}$/i.test(env.TWILIO_ACCOUNT_SID||'')&&env.TWILIO_AUTH_TOKEN)
  return [env.TWILIO_ACCOUNT_SID,env.TWILIO_AUTH_TOKEN.trim()];
 return null;
}
const deliveredVia=(requested,actual)=>requested===actual||(requested==='sms'&&actual==='rcs');
async function provider(env,path,form){
 const controller=new AbortController();
 const timer=setTimeout(()=>controller.abort(),12000);
 try{
 const res=await fetch('https://verify.twilio.com/v2/Services/'+env.VERIFY_SERVICE_SID+'/'+path,{
  method:'POST',redirect:'manual',headers:{Authorization:'Basic '+btoa(credentials(env).join(':')),
  'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(form).toString(),signal:controller.signal
 });
 if(!res.ok){
  const http=res.status;
  if(http>=300&&http<400)return {http,problem:'provider_access'};
  if(http===401)return {http,problem:'provider_auth'};
  if(http===403)return {http,problem:'provider_access'};
  if(http===404&&path==='Verifications')return {http,problem:'provider_service'};
  if(http>=500)return {http,problem:'provider_unavailable'};
  return {http};
 }
 return await res.json();
 }catch{return {problem:controller.signal.aborted?'provider_timeout':'provider_connection'}}
 finally{clearTimeout(timer)}
}
async function chargeLimit(db,kind,ip,address,now,env){
 if(kind==='start'){
  const cap=Number(env.OTP_DAILY_LIMIT||10);
  if(!Number.isInteger(cap)||cap<1)return false;
  return await count(db,'wait:'+address,1,60,now) &&
   await count(db,'recipient:'+address,5,3600,now)&&
   await count(db,'sender:'+ip,15,3600,now)&&
   await count(db,'day',cap,86400,now);
 }
 return await count(db,'checks:'+ip,40,600,now);
}
// Initialize only after configuration and input checks.
const customerSchema=[
  "CREATE TABLE IF NOT EXISTS customer_identities ( id TEXT PRIMARY KEY, channel TEXT NOT NULL, destination TEXT NOT NULL, created INTEGER NOT NULL, UNIQUE(channel,destination) )",
  "CREATE TABLE IF NOT EXISTS customer_sessions ( digest TEXT PRIMARY KEY, customer_id TEXT NOT NULL REFERENCES customer_identities(id) ON DELETE CASCADE, expires INTEGER NOT NULL )",
  "CREATE INDEX IF NOT EXISTS session_owner ON customer_sessions(customer_id)",
  "CREATE INDEX IF NOT EXISTS session_exp ON customer_sessions(expires)",
  "CREATE TABLE IF NOT EXISTS customer_challenges ( id TEXT PRIMARY KEY, recipient TEXT NOT NULL UNIQUE, sid TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, expires INTEGER NOT NULL )",
  "CREATE INDEX IF NOT EXISTS challenge_exp ON customer_challenges(expires)",
  "CREATE TABLE IF NOT EXISTS customer_throttles ( bucket TEXT PRIMARY KEY, n INTEGER NOT NULL, expires INTEGER NOT NULL )",
  "CREATE INDEX IF NOT EXISTS throttle_exp ON customer_throttles(expires)"
];
let schemaReady=false, nextCleanup=0;
async function prepareAuth(env,ctx,now){
 const db=env.VAROMA_DB;
 if(!schemaReady){
  for(const prefix of ['CREATE TABLE','CREATE INDEX']){
   await db.batch(customerSchema.filter(q=>q.startsWith(prefix)).map(q=>db.prepare(q)));
  }
  schemaReady=true;
 }
 if(now>=nextCleanup && typeof ctx?.waitUntil==='function'){
  nextCleanup=now+3600;
  ctx.waitUntil(cleanupAuth(env).catch(()=>{nextCleanup=0;}));
 }
}
export async function cleanupAuth(env){
 const db=env.VAROMA_DB,now=Math.floor(Date.now()/1000);
 await db.batch(['customer_throttles','customer_sessions','customer_challenges'].map(t=>db.prepare('DELETE FROM '+t+' WHERE expires<=?').bind(now)));
}
export async function handleAuth(request,env,ctx){
 try{
  const action=new URL(request.url).pathname.slice('/api/auth/'.length);
  if(request.method!=='POST')return fail('method',405);
  if(!['start','verify','session','logout','delete'].includes(action))return fail('unknown',404);
  if(!/^application\/json(?:;|$)/i.test(request.headers.get('content-type')||''))return fail('format',415);
  const db=env.VAROMA_DB;
  if(!db||!env.AUTH_PEPPER||env.AUTH_PEPPER.length<32)return fail('not_configured',503);
  const now=Math.floor(Date.now()/1000);
  const key=await crypto.subtle.importKey('raw',enc.encode(env.AUTH_PEPPER),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const tag=async s=>hex(await crypto.subtle.sign('HMAC',key,enc.encode(s)));
  if(['session','logout','delete'].includes(action)){
   const token=/^Bearer ([a-f0-9]{64})$/.exec(request.headers.get('authorization')||'');
   if(!token)return fail('expired',401);
   await prepareAuth(env,ctx,now);
   const hash=await digest(token[1]);
   const row=await db.prepare('SELECT i.id,i.channel,i.destination FROM customer_sessions s JOIN customer_identities i ON i.id=s.customer_id WHERE s.digest=? AND s.expires>?').bind(hash,now).first();
   if(!row)return fail('expired',401);
   if(action==='session')return ok({user:profile(row)});
   if(action==='logout')await db.prepare('DELETE FROM customer_sessions WHERE digest=?').bind(hash).run();
   if(action==='delete'){
    const recipient=await tag(row.channel+':'+row.destination);
    await db.batch([
     db.prepare('DELETE FROM customer_challenges WHERE recipient=?').bind(recipient),
     db.prepare('DELETE FROM customer_sessions WHERE customer_id=?').bind(row.id),
     db.prepare('DELETE FROM customer_identities WHERE id=?').bind(row.id)
    ]);
   }
   return ok();
  }
  if(!env.TWILIO_API_KEY&&env.TWILIO_AUTH_TOKEN&&/[^\x21-\x7e]/.test(env.TWILIO_AUTH_TOKEN.trim()))return fail('provider_auth',503);
  if(!/^VA[0-9a-f]{32}$/i.test(env.VERIFY_SERVICE_SID||'')||!credentials(env))return fail('not_configured',503);
  const size=Number(request.headers.get('content-length')||0);
  if(size>2048)return fail('format',413);
  const reader=request.body?.getReader();
  if(!reader)return fail('format');
  let raw=new Uint8Array(2048),offset=0;
  while(true){
   const {value,done}=await reader.read();
   if(done)break;
   if(offset+value.length>raw.length){await reader.cancel();return fail('format',413)}
   raw.set(value,offset);offset+=value.length;
  }
  let body;try{body=JSON.parse(new TextDecoder().decode(raw.subarray(0,offset)))}catch{return fail('format')}
  const channel=body?.channel,destination=canonical(channel,body?.destination);
  if(!destination)return fail('invalid_address');
  await prepareAuth(env,ctx,now);
  const ip=await tag('ip:'+(request.headers.get('CF-Connecting-IP')||'local')),recipient=await tag(channel+':'+destination);
  if(!await chargeLimit(db,action,ip,recipient,now,env))return fail('rate_limited',429);
  if(action==='start'){
   const v=await provider(env,'Verifications',{To:destination,Channel:channel});
   if(v.problem)return fail(v.problem,502);
   if(v.http===429)return fail('rate_limited',429);
   if(v.status!=='pending'||!/^VE[a-f0-9]{32}$/i.test(v.sid)||!deliveredVia(channel,v.channel)||canonical(channel,v.to)!==destination)return fail('delivery_failed',502);
   const id=random();
   await db.prepare('INSERT INTO customer_challenges(id,recipient,sid,expires) VALUES(?,?,?,?) ON CONFLICT(recipient) DO UPDATE SET id=excluded.id,sid=excluded.sid,expires=excluded.expires,attempts=CASE WHEN sid=excluded.sid THEN attempts ELSE 0 END').bind(id,recipient,v.sid,now+600).run();
   return ok({challenge:id,retryAfter:60});
  }
  if(typeof body.code!=='string'||!/^\d{6}$/.test(body.code)||typeof body.challenge!=='string'||!/^([a-f0-9]{64})$/.test(body.challenge))return fail('invalid_code');
  const challenge=await db.prepare('UPDATE customer_challenges SET attempts=attempts+1 WHERE id=? AND recipient=? AND attempts<5 AND expires>? RETURNING sid').bind(body.challenge,recipient,now).first();
  if(!challenge)return fail('invalid_code');
  const check=await provider(env,'VerificationCheck',{VerificationSid:challenge.sid,Code:body.code});
  if(check.problem)return fail(check.problem,502);
  if(check.http===429)return fail('rate_limited',429);
  if(check.status!=='approved'||check.sid!==challenge.sid||!deliveredVia(channel,check.channel)||canonical(channel,check.to)!==destination)return fail('invalid_code');
  const used=await db.prepare('DELETE FROM customer_challenges WHERE id=? AND recipient=? AND expires>? RETURNING sid').bind(body.challenge,recipient,Math.floor(Date.now()/1000)).first();
  if(!used)return fail('invalid_code');
  const session=random(),hash=await digest(session);
  await db.batch([
   db.prepare('INSERT INTO customer_identities(id,channel,destination,created) VALUES(?,?,?,?) ON CONFLICT(channel,destination) DO NOTHING').bind(random(),channel,destination,now),
   db.prepare('INSERT INTO customer_sessions(digest,customer_id,expires) SELECT ?,id,? FROM customer_identities WHERE channel=? AND destination=?').bind(hash,now+7*86400,channel,destination)
  ]);
  return ok({user:{channel,destination},token:session});
 }catch{return fail('unavailable',503)}
}

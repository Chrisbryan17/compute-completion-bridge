/** Generic private completion relay. No arbitrary commands, URLs or result content. */
const enc = new TextEncoder(), decoder = new TextDecoder('utf-8', {fatal:true});
const HEX64 = /^[a-f0-9]{64}$/;
const ID = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const FIELDS = new Set(['schema','event_id','provider','run_id','status','timestamp','artifact_digest']);
const tohex = b => Array.from(new Uint8Array(b), c=>c.toString(16).padStart(2,'0')).join('');
const unhex = h => Uint8Array.from(h.match(/../g), b=>parseInt(b,16));
const reply = (status, body) => new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json','cache-control':'no-store','x-content-type-options':'nosniff'}});
export function validEvent(x, now=Date.now()) {
 if (!x || Object.getPrototypeOf(x)!==Object.prototype || Object.keys(x).some(k=>!FIELDS.has(k))) return false;
 if (x.schema!=='completion.v1' || ![x.event_id,x.provider,x.run_id].every(v=>typeof v==='string'&&ID.test(v))) return false;
 if (!['complete','failed','test'].includes(x.status) || typeof x.timestamp!=='string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(x.timestamp)) return false;
 const ts=Date.parse(x.timestamp);if (!Number.isFinite(ts) || Math.abs(now-ts)>15*60*1000) return false;
 if ('artifact_digest' in x && (typeof x.artifact_digest!=='string'||!HEX64.test(x.artifact_digest))) return false;
 return true;
}
async function readBounded(req,max=2048) {
 if (req.headers.has('content-length') && Number(req.headers.get('content-length'))>max) return null;
 if (!req.body) return null;
 const r=req.body.getReader();const parts=[];let n=0;
 try {for (;;) { const {value,done}=await r.read(); if(done)break; n+=value.byteLength;if(n>max){await r.cancel();return null;}parts.push(value);}}
 finally {r.releaseLock();}
 const b=new Uint8Array(n);let p=0;for(const v of parts){b.set(v,p);p+=v.byteLength;}return b;
}
export async function verifySignature(keyHex,raw,sig) {
 if (!HEX64.test(keyHex||'')||!/^sha256=[a-f0-9]{64}$/.test(sig||'')) return false;
 const key=await crypto.subtle.importKey('raw',unhex(keyHex),{name:'HMAC',hash:'SHA-256'},false,['verify']);
 return crypto.subtle.verify('HMAC',key,unhex(sig.slice(7)),raw);
}
function configured(e) {return Boolean(e.DB && HEX64.test(e.COMPLETION_HMAC_KEY||'') && REPO.test(e.SIGNAL_REPO||'') && /^\d{1,8}$/.test(String(e.SIGNAL_PR||'')) && Number(e.SIGNAL_PR)>0 && e.SIGNAL_GITHUB_TOKEN && e.ALLOWED_PROVIDERS && e.ALLOWED_RUN_PREFIXES);}
function allowed(e,x) {return e.ALLOWED_PROVIDERS.split(',').map(s=>s.trim()).filter(Boolean).includes(x.provider) && e.ALLOWED_RUN_PREFIXES.split(',').map(s=>s.trim()).filter(Boolean).some(p=>x.run_id.startsWith(p));}
export function createHandler(fetcher=fetch,now=()=>Date.now()){
 return async function handle(req,e) {
  const u=new URL(req.url);
  if(req.method==='GET'&&u.pathname==='/health') return reply(200,{ok:true,configured:configured(e),schema:'completion.v1'});
  if(req.method!=='POST'||u.pathname!=='/api/v1/completion')return reply(404,{error:'not_found'});
  if(!configured(e))return reply(503,{error:'relay_not_configured'});
  if(!/^application\/json(?:\s*;|$)/i.test(req.headers.get('content-type')||''))return reply(415,{error:'expected_json'});
  let raw;try{raw=await readBounded(req);}catch{return reply(400,{error:'invalid_body'});}
  if(!raw||!raw.length)return reply(413,{error:'empty_or_oversize'});
  if(!await verifySignature(e.COMPLETION_HMAC_KEY,raw,req.headers.get('x-completion-signature')))return reply(401,{error:'signature_required'});
  let x;try{x=JSON.parse(decoder.decode(raw));}catch{return reply(400,{error:'invalid_json'});}
  if(!validEvent(x,now())||!allowed(e,x))return reply(422,{error:'invalid_or_unregistered_event'});
  const fp=tohex(await crypto.subtle.digest('SHA-256',raw));
  const insert=await e.DB.prepare('INSERT INTO completion_events (event_id,provider,run_id,terminal_status,fingerprint,received_at,state) VALUES (?,?,?,?,?,?,?) ON CONFLICT DO NOTHING').bind(x.event_id,x.provider,x.run_id,x.status,fp,new Date(now()).toISOString(),'pending').run();
  if(!insert.meta?.changes) {
   const prev=await e.DB.prepare('SELECT event_id,fingerprint,state,comment_id FROM completion_events WHERE event_id = ? OR (provider = ? AND run_id = ?)').bind(x.event_id,x.provider,x.run_id).first();
   if(!prev || prev.event_id!==x.event_id || prev.fingerprint!==fp)return reply(409,{error:'event_conflict'});
   return reply(prev.state==='sent'?200:202,{event_id:x.event_id,duplicate:true,state:prev.state,comment_id:prev.comment_id||null});
  }
  let state='uncertain',commentId=null;
  try {
   const response=await fetcher(`https://api.github.com/repos/${e.SIGNAL_REPO}/issues/${e.SIGNAL_PR}/comments`,{method:'POST',headers:{'authorization':`Bearer ${e.SIGNAL_GITHUB_TOKEN}`,'accept':'application/vnd.github+json','content-type':'application/json','user-agent':'compute-completion-bridge','x-github-api-version':'2022-11-28'},body:JSON.stringify({body:JSON.stringify(x)}),redirect:'error',signal:AbortSignal.timeout(10000)});
   if(response.status===201){const j=await response.json();if(Number.isSafeInteger(j.id)&&j.id>0){state='sent';commentId=String(j.id);}}
   else if(response.status>=400&&response.status<500&&response.status!==408&&response.status!==429)state='rejected';
  }catch{/* ambiguous transport: fail closed; do not redeliver */}
  await e.DB.prepare('UPDATE completion_events SET state=?, comment_id=? WHERE event_id=?').bind(state,commentId,x.event_id).run();
  return reply(state==='sent'?201:502,{event_id:x.event_id,state,comment_id:commentId});
 };
}
export default {fetch:createHandler()};

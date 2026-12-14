import {parseCatalogue,handlePublicQuote} from './quotes.mjs';
// API d'avis. Aucun secret ni donnée client dans ce fichier.
const reasons={
  "spam": "Spam, publicité ou dépôt automatisé",
  "duplicate": "Doublon d’un avis déjà déposé",
  "inauthentic": "Indices sérieux d’une expérience inventée ou d’une usurpation",
  "privacy": "Données personnelles ou informations confidentielles",
  "abuse": "Injure, menace, contenu illicite ou discriminatoire",
  "offtopic": "Contenu sans rapport avec le site ou la prestation évaluée",
  "deadline": "Délai de modération dépassé"
};
function parisDay(now){
 const parts=new Intl.DateTimeFormat("fr-FR",{timeZone:"Europe/Paris",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(new Date(now*1000));
 const p=Object.fromEntries(parts.map(x=>[x.type,x.value]));return p.year+"-"+p.month+"-"+p.day;
}
function validateReview(data,now){
 if(!data||typeof data!=="object"||data.consent!==true)return null;
 const {category,rating,token}=data;
 if(!["site","service"].includes(category)||!Number.isInteger(rating)||rating<1||rating>5||typeof token!=="string"||token.length<1||token.length>2048)return null;
 const today=parisDay(now);
 // For site reviews the date is always derived from the trusted server clock.
 const experienceDate=category==="site"?today:data.experienceDate;
 if(typeof experienceDate!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(experienceDate))return null;
 const day=Date.parse(experienceDate+"T00:00:00Z"),todayMs=Date.parse(today+"T00:00:00Z");
 if(!Number.isFinite(day)||new Date(day).toISOString().slice(0,10)!==experienceDate||day>todayMs||day<todayMs-365*86400000)return null;
 if(typeof data.comment!=="string"||typeof data.nickname!=="string")return null;
 const nickname=data.nickname.trim(),comment=data.comment.trim();
 if(!nickname||nickname.length>40||comment.length<3||comment.length>1000||/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(nickname+comment))return null;
 return {category,rating,experienceDate,token,nickname,comment};
}
function receiptValid(s){return typeof s==="string"&&/^[a-f0-9]{64}$/.test(s)}
function offsetValue(s){return typeof s==="string"&&/^\d{1,4}$/.test(s)?Math.min(2000,Number(s)):0}
async function routeReview(req,svc){
 const out=(status,body)=>({status,body});
 const {path,method,query,origin,expectedOrigin,authorization}=req;
 const fail=(status,error)=>out(status,{error});
 if(!svc.ready)return fail(503,"Espace d’avis indisponible. Le contact privé reste possible.");
 if(method==="POST"&&origin!==expectedOrigin)return fail(403,"Origine refusée.");
 const now=svc.now();
 if(path==="/api/avis/config"&&method==="GET")return out(200,{sitekey:svc.sitekey});
 if(path==="/api/avis/public"&&method==="GET"){
   const cat=query.category||"all";if(!["site","service","all"].includes(cat))return fail(400,"Catégorie invalide.");
   const offset=offsetValue(query.offset);
   const rows=await svc.store.publicList(cat,now,offset);
   const summary=await svc.store.publicSummary(cat,now);
   return out(200,{reviews:rows.slice(0,20),summary,next:rows.length>20&&offset<2000?offset+20:null,limited:rows.length>20&&offset>=2000});
 }
 if(path.startsWith("/api/avis/admin/")){
   if(!await svc.authorized(authorization))return fail(401,"Accès administrateur refusé.");
   if(path==="/api/avis/admin/summary"&&method==="GET")return out(200,{groups:await svc.store.adminSummary(now)});
   if(path==="/api/avis/admin/list"&&method==="GET"){
     const status=query.status||"pending";if(!["pending","published","rejected"].includes(status))return fail(400,"Statut invalide.");
     const offset=offsetValue(query.offset);
     const rows=await svc.store.adminList(status,now,offset);
     return out(200,{reviews:rows.slice(0,20),next:rows.length>20&&offset<2000?offset+20:null,limited:rows.length>20&&offset>=2000});
   }
   if(path==="/api/avis/admin/moderate"&&method==="POST"){
     const data=await req.read();
     if(!data||typeof data.id!=="string"||!/^[a-f0-9]{32}$/.test(data.id)||!["publish","reject"].includes(data.action))return fail(400,"Décision invalide.");
     if(data.action==="reject"&&(!Object.hasOwn(svc.reasons,data.reason)||data.reason==="deadline"))return fail(400,"Motif de refus obligatoire.");
     const changed=await svc.store.moderate(data.id,data.action,data.action==="reject"?data.reason:null,now);
     return changed?out(200,{saved:true}):fail(409,"Cet avis n’est plus modifiable dans cet état.");
   }
   return fail(404,"Route inconnue.");
 }
 if(path==="/api/avis/submit"&&method==="POST"){
   const data=await req.read(),dataVersion=data?.interfaceVersion;
   const review=validateReview(data,now);
   if(!review)return fail(400,"Vérifiez votre nom ou pseudonyme, la note, le commentaire et, pour une prestation, la date d’intervention.");
   if(!await svc.verify(review.token,req.ip))return fail(403,"Vérification anti-robot refusée. Réessayez.");
   if(!req.ip||!await svc.allowSubmission(req.ip,now))return fail(429,"Limite de dépôts atteinte. Réessayez plus tard.");
   const receipt=svc.random(32),id=svc.random(16);
   const contentHash=await svc.hash(JSON.stringify([review.category,review.rating,review.experienceDate,review.nickname,review.comment]));
   const inserted=await svc.store.insert({id,receiptHash:await svc.hash(receipt),contentHash,category:review.category,rating:review.rating,nickname:review.nickname,comment:review.comment,experienceDate:review.experienceDate,createdAt:now,expiresAt:now+365*86400});
   return inserted?out(201,dataVersion===2?{status:"pending"}:{status:"pending",receipt}):fail(409,"Avis identique déjà déposé ou file de modération pleine.");
 }
 if((path==="/api/avis/status"||path==="/api/avis/withdraw")&&method==="POST"){
   const data=await req.read();if(!receiptValid(data?.receipt))return fail(400,"Code de suivi invalide.");
   const hash=await svc.hash(data.receipt);
   if(path.endsWith("/withdraw")){
     return fail(403,"Le retrait autonome est désactivé. Contactez contact@atelierdedemain.fr pour toute demande concernant votre avis.");
   }
   const row=await svc.store.status(hash,now);
   if(!row)return fail(404,"Avis introuvable ou expiré.");
   if(row.status==="pending"&&row.created_at<=now-30*86400)return out(200,{status:"rejected",reason:svc.reasons.deadline});
   return out(200,{status:row.status,reason:row.reason?svc.reasons[row.reason]||"Contactez-nous pour le motif.":null});
 }
 return fail(404,"Route inconnue.");
}
function reviewStatements(db){
 const q=(sql,...args)=>db.prepare(sql).bind(...args);
 return {
   publicSummary:(cat,now)=>cat==="all"?q("SELECT COUNT(*) AS count,AVG(rating) AS average FROM reviews WHERE status='published' AND expires_at>?",now):q("SELECT COUNT(*) AS count,AVG(rating) AS average FROM reviews WHERE status='published' AND category=? AND expires_at>?",cat,now),
   publicList:(cat,now,offset)=>cat==="all"?q("SELECT id,category,rating,nickname,comment,experience_date,created_at,published_at FROM reviews WHERE status='published' AND expires_at>? ORDER BY published_at DESC,id DESC LIMIT 21 OFFSET ?",now,offset):q("SELECT id,category,rating,nickname,comment,experience_date,created_at,published_at FROM reviews WHERE status='published' AND category=? AND expires_at>? ORDER BY published_at DESC,id DESC LIMIT 21 OFFSET ?",cat,now,offset),
   insert:r=>q("INSERT OR IGNORE INTO reviews(id,receipt_hash,content_hash,category,rating,nickname,comment,experience_date,created_at,expires_at,status) SELECT ?,?,?,?,?,?,?,?,?,?,'pending' WHERE (SELECT COUNT(*) FROM reviews WHERE status='pending' AND expires_at>? AND created_at>?)<500",r.id,r.receiptHash,r.contentHash,r.category,r.rating,r.nickname,r.comment,r.experienceDate,r.createdAt,r.expiresAt,r.createdAt,r.createdAt-30*86400),
   moderate:(id,action,reason,now)=>action==="publish"?q("UPDATE reviews SET status='published',published_at=?,reason=NULL WHERE id=? AND status='pending' AND expires_at>? AND created_at>?",now,id,now,now-30*86400):q("UPDATE reviews SET status='rejected',reason=? WHERE id=? AND status IN ('pending','published') AND expires_at>?",reason,id,now),
   status:(hash,now)=>q("SELECT status,reason,created_at FROM reviews WHERE receipt_hash=? AND expires_at>?",hash,now),
   withdraw:(hash,now)=>q("DELETE FROM reviews WHERE receipt_hash=? AND expires_at>?",hash,now),
   limit:(bucket,expires)=>q("INSERT INTO review_limits(bucket,hits,expires_at) VALUES (?,1,?) ON CONFLICT(bucket) DO UPDATE SET hits=hits+1 WHERE hits<3",bucket,expires),
 };
}
function createStore(db){
 const q=(sql,...args)=>db.prepare(sql).bind(...args);
 const statements=reviewStatements(db);
 const changed=async(p)=>{const r=await p.run();if(!r.success)throw Error("D1 write failed");return r.meta.changes===1};
 const list=async(p)=>{const r=await p.all();if(!r.success)throw Error("D1 read failed");return r.results};
 return {
   publicSummary:(cat,now)=>statements.publicSummary(cat,now).first(),
   adminSummary:now=>list(q("SELECT category,status,COUNT(*) AS count,AVG(CASE WHEN status='published' THEN rating END) AS average FROM reviews WHERE expires_at>? GROUP BY category,status",now)),
   publicList:(cat,now,offset)=>list(statements.publicList(cat,now,offset)),
   adminList:(status,now,offset)=>list(q("SELECT id,category,rating,nickname,comment,experience_date,created_at,published_at,status,reason FROM reviews WHERE status=? AND expires_at>? ORDER BY created_at ASC,id ASC LIMIT 21 OFFSET ?",status,now,offset)),
   insert:r=>changed(statements.insert(r)),
   moderate:(id,action,reason,now)=>changed(statements.moderate(id,action,reason,now)),
   status:(hash,now)=>statements.status(hash,now).first(),
   withdraw:(hash,now)=>changed(statements.withdraw(hash,now)),
   limit:(bucket,expires)=>changed(statements.limit(bucket,expires)),
   cleanup:async now=>{
     const results=await db.batch([
       q("DELETE FROM reviews WHERE expires_at<=?",now),
       q("UPDATE reviews SET status='rejected',reason='deadline' WHERE status='pending' AND created_at<=?",now-30*86400),
       q("DELETE FROM review_limits WHERE expires_at<=?",now)
     ]);
     if(results.some(r=>!r.success))throw Error("Cleanup failed");
   }
 };
}

const HOST="atelier-services.raboudi.workers.dev";
const encoder=new TextEncoder();
const hex=bytes=>Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,"0")).join("");
const hash=async value=>hex(await crypto.subtle.digest("SHA-256",encoder.encode(value)));
const random=n=>hex(crypto.getRandomValues(new Uint8Array(n)));
async function secretEquals(a,b){
 if(typeof a!=="string"||typeof b!=="string"||a.length>256)return false;
 const x=await hash(a),y=await hash(b);let diff=0;for(let i=0;i<x.length;i++)diff|=x.charCodeAt(i)^y.charCodeAt(i);return diff===0;
}
async function readJson(request){
 if(!/^application\/json(?:;|$)/i.test(request.headers.get("content-type")||""))return null;
 if(Number(request.headers.get("content-length")||0)>8192||!request.body)return null;
 const reader=request.body.getReader(),chunks=[];let size=0;
 try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>8192){await reader.cancel();return null;}chunks.push(value);}
 const bytes=new Uint8Array(size);let offset=0;for(const c of chunks){bytes.set(c,offset);offset+=c.byteLength;}return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes));}catch{return null;}
}
function response(status,body){
 return new Response(JSON.stringify(body),{status,headers:{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff","X-Robots-Tag":"noindex","Referrer-Policy":"no-referrer"}});
}
const ready=env=>env.REVIEWS_ENABLED==="true"&&!!env.REVIEWS_DB&&typeof env.REVIEWS_ADMIN_TOKEN==="string"&&env.REVIEWS_ADMIN_TOKEN.length>=32&&typeof env.TURNSTILE_SECRET==="string"&&env.TURNSTILE_SECRET.length>0&&typeof env.TURNSTILE_SITE_KEY==="string"&&env.TURNSTILE_SITE_KEY.length>0;
async function verifyTurnstile(env,token,ip,action="a2d_review"){
 const body={secret:env.TURNSTILE_SECRET,response:token};if(ip)body.remoteip=ip;
 const r=await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body),signal:AbortSignal.timeout(8000)});
 if(!r.ok)return false;const v=await r.json();return v.success===true&&v.hostname===HOST&&v.action===action;
}
// Diagnostic prive : toutes les ecritures sont atomiques. Aucun avis de test ne survit.
async function qualifyDatabase(db,now,randomValue,hashValue){
 const statements=reviewStatements(db),q=(sql,...args)=>db.prepare(sql).bind(...args);
 const id=randomValue(16),receiptHash=await hashValue(randomValue(32)),contentHash=await hashValue("qualification:"+id),bucket=await hashValue("qualification-limit:"+id);
 const r={id,receiptHash,contentHash,category:"site",rating:1,nickname:"TEST TECHNIQUE - NON PUBLIC",comment:"Controle prive de qualification",experienceDate:parisDay(now),createdAt:now,expiresAt:now+600};
 const result=await db.batch([
   statements.publicSummary("site",now),                         // 0
   statements.insert(r),                                         // 1
   // Si l'insertion n'a pas cree exactement une ligne, CHECK hits>=1 annule le lot.
   q("INSERT INTO review_limits(bucket,hits,expires_at) VALUES (?,CASE WHEN changes()=1 THEN 1 ELSE 0 END,?)",bucket,now+600), // 2
   statements.status(receiptHash,now),                           // 3
   statements.publicList("site",now,0),                          // 4
   statements.moderate(id,"publish",null,now),                    // 5
   statements.status(receiptHash,now),                           // 6
   statements.publicList("site",now,0),                          // 7
   statements.publicSummary("site",now),                         // 8
   statements.moderate(id,"reject","offtopic",now),               // 9
   statements.status(receiptHash,now),                           // 10
   statements.withdraw(receiptHash,now),                         // 11
   // Ne jamais valider le lot si le retrait a echoue.
   q("UPDATE review_limits SET hits=CASE WHEN changes()=1 THEN hits ELSE 0 END WHERE bucket=?",bucket), // 12
   statements.status(receiptHash,now),                           // 13
   statements.publicSummary("site",now),                         // 14
   statements.limit(bucket,now+600),                             // 15
   statements.limit(bucket,now+600),                             // 16
   statements.limit(bucket,now+600),                             // 17
   q("DELETE FROM review_limits WHERE bucket=?",bucket),          // 18
   q("SELECT COUNT(*) AS count FROM review_limits WHERE bucket=?",bucket) // 19
 ]);
 if(result.length!==20||result.some(x=>x.success!==true))throw Error("D1 qualification failed");
 const changed=i=>result[i].meta.changes===1;
 const first=i=>result[i].results[0];
 const checks={
   insertion:changed(1)&&first(3)?.status==="pending",
   pendingHidden:!result[4].results.some(x=>x.id===id),
   publication:changed(5)&&first(6)?.status==="published"&&result[7].results.some(x=>x.id===id),
   statistics:Number(first(8)?.count)===Number(first(0)?.count)+1,
   rejection:changed(9)&&first(10)?.status==="rejected"&&first(10)?.reason==="offtopic",
   withdrawal:changed(11)&&result[13].results.length===0,
   statisticsRestored:first(14)?.count===first(0)?.count&&first(14)?.average===first(0)?.average,
   rateLimit:changed(15)&&changed(16)&&result[17].meta.changes===0,
   cleanup:changed(18)&&first(19)?.count===0
 };
 return checks;
}

// Soutiens indépendants : aucun témoignage, aucune note, aucun identifiant nominatif.
async function supportRoute(req,svc){
 const out=(status,body)=>({status,body});
 if(!svc.ready)return out(503,{error:"Soutiens temporairement indisponibles."});
 const count=async()=>Number(await svc.store.count(svc.now));
 if(req.method==="GET"&&req.path==="count")return out(200,{count:await count(),sitekey:svc.sitekey});
 if(req.method!=="POST"||!["status","add","remove"].includes(req.path))return out(404,{error:"Route inconnue."});
 if(req.origin!==req.expectedOrigin)return out(403,{error:"Origine refusée."});
 const data=await req.read();
 if(typeof data?.receipt!=="string"||! /^[a-f0-9]{64}$/.test(data.receipt))return out(400,{error:"Identifiant de soutien invalide."});
 const digest=await svc.hash("support:"+data.receipt);
 const present=await svc.store.exists(digest,svc.now);
 if(req.path==="status")return out(200,{liked:present,count:await count()});
 if(req.path==="remove"){await svc.store.remove(digest);return out(200,{liked:false,count:await count()});}
 if(present)return out(200,{liked:true,count:await count()});
 if(typeof data.token!=="string"||!data.token||data.token.length>2048||!await svc.verify(data.token))return out(403,{error:"Vérification anti-robot refusée."});
 if(!req.ip||!await svc.allow(req.ip))return out(429,{error:"Limite temporaire atteinte. Réessayez plus tard."});
 await svc.store.add(digest,svc.now);
 return out(200,{liked:await svc.store.exists(digest,svc.now),count:await count()});
}
function supportStore(db){
 const q=(sql,...args)=>db.prepare(sql).bind(...args);
 const run=async p=>{const r=await p.run();if(!r.success)throw Error("Support D1 failed");};
 return {
 count:async now=>(await q("SELECT COUNT(*) AS count FROM support_likes WHERE expires_at>?",now).first()).count,
 exists:async(h,now)=>!!await q("SELECT support_hash FROM support_likes WHERE support_hash=? AND expires_at>?",h,now).first(),
 add:(h,now)=>run(q("INSERT INTO support_likes(support_hash,created_at,expires_at) VALUES (?,?,?) ON CONFLICT(support_hash) DO UPDATE SET created_at=excluded.created_at,expires_at=excluded.expires_at WHERE support_likes.expires_at<=excluded.created_at",h,now,now+365*86400)),
 remove:h=>run(q("DELETE FROM support_likes WHERE support_hash=?",h)),
 cleanup:now=>run(q("DELETE FROM support_likes WHERE expires_at<=?",now))
 };
}
const supportReady=env=>env.SUPPORT_ENABLED==="true"&&!!env.REVIEWS_DB&&typeof env.REVIEWS_ADMIN_TOKEN==="string"&&env.REVIEWS_ADMIN_TOKEN.length>=32&&!!env.TURNSTILE_SECRET&&!!env.TURNSTILE_SITE_KEY;
export {validateReview,routeReview,createStore};
export default {
 async fetch(request,env){
   const url=new URL(request.url);
   if(['/api/avis/espace','/api/avis/espace/'].includes(url.pathname))return Response.redirect(url.origin+'/admin',302);
   if([rsBase].includes(url.pathname)||url.pathname.startsWith(rsBase+'/')){
     try{return await rsHandle(request,env,url)}catch{return response(503,{error:'Service temporairement indisponible.'})}
   }
   if(['/api/avis/catalogue','/api/avis/devis'].includes(url.pathname)){
     try{return await handlePublicQuote(request,env,url,{response,readJson,hash,host:HOST})}catch{return response(503,{error:'Catalogue ou calcul temporairement indisponible.'})}
   }
   if(!url.pathname.startsWith("/api/avis/"))return env.ASSETS.fetch(request);
   if(url.hostname!==HOST)return response(404,{error:"Route indisponible sur ce domaine."});
   try{
     if(url.pathname.startsWith("/api/avis/support/")){
       const now=Math.floor(Date.now()/1000),ip=request.headers.get("CF-Connecting-IP");
       const result=await supportRoute({method:request.method,path:url.pathname.slice("/api/avis/support/".length),origin:request.headers.get("Origin"),expectedOrigin:url.origin,ip,read:()=>readJson(request)},{
         ready:supportReady(env),now,sitekey:env.TURNSTILE_SITE_KEY,store:env.REVIEWS_DB?supportStore(env.REVIEWS_DB):null,hash,
         verify:token=>verifyTurnstile(env,token,ip,"a2d_support"),
         allow:async address=>{
           const hour=Math.floor(now/3600),key=await crypto.subtle.importKey("raw",encoder.encode(env.REVIEWS_ADMIN_TOKEN),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
           const bucket=hex(await crypto.subtle.sign("HMAC",key,encoder.encode("support-rate:"+hour+":"+address)));
           return createStore(env.REVIEWS_DB).limit(bucket,(hour+2)*3600);
         }
       });return response(result.status,result.body);
     }
     // Diagnostic privé en lecture seule, y compris quand les avis sont fermés.
     if(url.pathname==="/api/avis/admin/health"&&request.method==="GET"){
       const auth=request.headers.get("Authorization");
       if(typeof env.REVIEWS_ADMIN_TOKEN!=="string"||env.REVIEWS_ADMIN_TOKEN.length<32||!auth?.startsWith("Bearer ")||!await secretEquals(auth.slice(7),env.REVIEWS_ADMIN_TOKEN))return response(401,{error:"Accès administrateur refusé."});
       if(!env.REVIEWS_DB)return response(503,{error:"Base D1 indisponible."});
       const results=await env.REVIEWS_DB.batch([
         env.REVIEWS_DB.prepare("PRAGMA table_info(reviews)"),
         env.REVIEWS_DB.prepare("PRAGMA table_info(review_limits)")
       ]);
       const fields=[["id","receipt_hash","content_hash","category","rating","nickname","comment","experience_date","created_at","published_at","expires_at","status","reason"],["bucket","hits","expires_at"]];
       const schema=fields.every((required,i)=>results[i]?.success===true&&required.every(name=>results[i].results.some(row=>row.name===name)));
       if(!schema)return response(503,{error:"Structure D1 incomplète."});
       return response(200,{database:true,schema:true,turnstileSecretConfigured:typeof env.TURNSTILE_SECRET==="string"&&env.TURNSTILE_SECRET.length>0,turnstileSiteKeyConfigured:typeof env.TURNSTILE_SITE_KEY==="string"&&env.TURNSTILE_SITE_KEY.length>0,enabled:ready(env)});
     }
     if(url.pathname==="/api/avis/admin/qualification"&&request.method==="POST"){
       const auth=request.headers.get("Authorization");
       if(typeof env.REVIEWS_ADMIN_TOKEN!=="string"||env.REVIEWS_ADMIN_TOKEN.length<32||!auth?.startsWith("Bearer ")||!await secretEquals(auth.slice(7),env.REVIEWS_ADMIN_TOKEN))return response(401,{error:"Accès administrateur refusé."});
       if(request.headers.get("Origin")!==url.origin)return response(403,{error:"Origine refusée."});
       if(env.REVIEWS_ENABLED!=="false"||!env.REVIEWS_DB||!env.TURNSTILE_SECRET||!env.TURNSTILE_SITE_KEY)return response(409,{error:"Qualification réservée au système désactivé et configuré."});
       const data=await readJson(request);
       if(typeof data?.token!=="string"||data.token.length<1||data.token.length>2048)return response(400,{error:"Jeton Turnstile invalide."});
       if(!await verifyTurnstile(env,data.token,request.headers.get("CF-Connecting-IP")))return response(403,{error:"Turnstile refusé : générez un nouveau jeton et vérifiez la configuration."});
       const checks=await qualifyDatabase(env.REVIEWS_DB,Math.floor(Date.now()/1000),random,hash);
       return response(Object.values(checks).every(Boolean)?200:500,{turnstile:true,checks,passed:Object.values(checks).every(Boolean)});
     }
     if(!ready(env))return response(503,{error:"Espace d’avis indisponible."});
     const store=createStore(env.REVIEWS_DB);
     const result=await routeReview({
       path:url.pathname,method:request.method,query:Object.fromEntries(url.searchParams),origin:request.headers.get("Origin"),expectedOrigin:url.origin,authorization:request.headers.get("Authorization"),ip:request.headers.get("CF-Connecting-IP"),read:()=>readJson(request)
     },{
       ready:true,sitekey:env.TURNSTILE_SITE_KEY,now:()=>Math.floor(Date.now()/1000),random,hash,store,reasons,
       authorized:async authorization=>typeof authorization==="string"&&authorization.startsWith("Bearer ")&&await secretEquals(authorization.slice(7),env.REVIEWS_ADMIN_TOKEN),
       verify:(token,ip)=>verifyTurnstile(env,token,ip),
       allowSubmission:async(ip,now)=>{
         const hour=Math.floor(now/3600);
         const key=await crypto.subtle.importKey("raw",encoder.encode(env.REVIEWS_ADMIN_TOKEN),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
         const bucket=hex(await crypto.subtle.sign("HMAC",key,encoder.encode("reviews-rate:"+hour+":"+ip)));
         return store.limit(bucket,(hour+2)*3600);
       }
     });
     return response(result.status,result.body);
   }catch{return response(503,{error:"Service temporairement indisponible. Réessayez ou contactez-nous en privé."});}
 },
 async scheduled(_event,env){const now=Math.floor(Date.now()/1000);if(ready(env))await createStore(env.REVIEWS_DB).cleanup(now);if(supportReady(env)){await supportStore(env.REVIEWS_DB).cleanup(now);const r=await env.REVIEWS_DB.prepare("DELETE FROM review_limits WHERE expires_at<=?").bind(now).run();if(!r.success)throw Error("Limit cleanup failed");}}
};


// Raboudi Services — gestion mobile. Aucun accès à la plateforme OVH.
const rsBase='/admin';
const rsSteps=['Demande','Devis envoyé','Confirmée','En route','En cours','Terminée','Annulée','SAV'];
const rsSchema=[
 'CREATE TABLE IF NOT EXISTS rs_sessions (id TEXT PRIMARY KEY, expires INTEGER NOT NULL, seen INTEGER NOT NULL)',
 'CREATE TABLE IF NOT EXISTS rs_attempts (id TEXT PRIMARY KEY, n INTEGER NOT NULL, expires INTEGER NOT NULL)',
 'CREATE TABLE IF NOT EXISTS rs_records (id TEXT PRIMARY KEY, kind TEXT NOT NULL, data TEXT NOT NULL, rev INTEGER NOT NULL, updated INTEGER NOT NULL)',
];
function rsPage(privateView){
 const nonce=random(18);
 const headers={'Content-Type':'text/html;charset=utf-8','Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','X-Robots-Tag':'noindex,nofollow','Referrer-Policy':'no-referrer','Permissions-Policy':'geolocation=(self), camera=(), microphone=()',
 'Content-Security-Policy':"default-src 'none'; script-src 'nonce-"+nonce+"'; style-src 'nonce-"+nonce+"'; connect-src 'self' https://data.geopf.fr; img-src 'self' data:; manifest-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'"};
 return new Response(rsShell.replaceAll('NONCE_VALUE',nonce).replace('SCRIPT_SLOT',()=>privateView?rsApp:rsLogin),{headers});
}
function rsRecord(kind,d){
 if(!d||typeof d!=='object'||Array.isArray(d))return null;
 const str=(s,max=160)=>typeof s==='string'&&s.trim().length<=max?s.trim():null;
 const money=n=>Number.isSafeInteger(n)&&n>=0&&n<=100000000;
 const phone=s=>typeof s==='string'&&/^\+?[0-9]{8,15}$/.test(s);
 if(kind==='client'&&str(d.name,80)&&phone(d.phone)&&str(d.address)!==null&&str(d.note,500)!==null)
  return {name:d.name.trim(),phone:d.phone,address:d.address.trim(),note:d.note.trim()};
 if(kind==='catalogue'&&parseCatalogue(d.lines)!==null)return {lines:d.lines.trim()};
 if(kind==='settings'&&str(d.name,80)&&phone(d.phone)&&str(d.origin)!==null&&money(d.rate)&&['one','both'].includes(d.way))
  return {name:d.name.trim(),phone:d.phone,origin:d.origin.trim(),rate:d.rate,way:d.way};
 if(kind==='order'&&typeof d.client==='string'&&/^[a-f0-9]{32}$/.test(d.client)&&str(d.title,100)&&str(d.address)!==null&&str(d.note,800)!==null&&rsSteps.includes(d.status)&&money(d.price)&&money(d.travel)&&typeof d.paid==='boolean'&&typeof d.when==='string'&&(!d.when||(/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(d.when)&&Number.isFinite(Date.parse(d.when))))&&typeof d.invited==='boolean')
  return {client:d.client,title:d.title.trim(),address:d.address.trim(),status:d.status,when:d.when,price:d.price,travel:d.travel,paid:d.paid,invited:d.invited,note:d.note.trim()};
 return null;
}
async function rsHandle(request,env,url){
 const page=['/admin','/admin/',rsBase,rsBase+'/'].includes(url.pathname);
 const get=request.method==='GET',op=url.pathname.slice(rsBase.length+1),fail=(s,error)=>response(s,{error});
 if(url.hostname!==HOST||url.protocol!=='https:')return fail(404,'Domaine inconnu.');
 if(get&&op==='associer')return rsPage(false);
 if(get&&op==='manifest.webmanifest')return new Response(JSON.stringify({name:'Raboudi Services',short_name:'Raboudi',start_url:rsBase,scope:rsBase,display:'standalone',background_color:'#f1f5f8',theme_color:'#10293f',icons:[{src:rsBase+'/icon.svg',sizes:'any',type:'image/svg+xml',purpose:'any'}]}),{headers:{'Content-Type':'application/manifest+json'}});
 if(get&&op==='icon.svg')return new Response('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192"><rect width="192" height="192" rx="44" fill="#10293f"/><path d="M46 145V48h43a31 31 0 0 1 0 62H48m41 0 34 35" stroke="white" fill="none" stroke-width="19"/><circle cx="144" cy="50" r="15" fill="#65e4bf"/></svg>',{headers:{'Content-Type':'image/svg+xml'}});
 if(!get&&(request.method!=='POST'||request.headers.get('Origin')!==url.origin||request.headers.get('X-RS')!=='1'||!/^application\/json(?:;|$)/i.test(request.headers.get('content-type')||'')))return fail(403,'Requête refusée.');
 const secret=env.RS_ADMIN_KEY,db=env.REVIEWS_DB;
 const enabled=db&&typeof secret==='string'&&secret.trim().length>=32&&secret.length<=128&&secret!==env.REVIEWS_ADMIN_TOKEN;
 const token=(request.headers.get('cookie')||'').match(/(?:^|;\s*)__Host-rs=([a-f0-9]{64})(?:;|$)/)?.[1];
 if(page&&get&&(!enabled||!token))return rsPage(false);
 if(!enabled)return fail(503,'Accès verrouillé. Configurez le secret RS_ADMIN_KEY dans Cloudflare (32 à 128 caractères distinct du jeton des avis).');
 const now=Math.floor(Date.now()/1000);
 const q=(sql,...args)=>args.length?db.prepare(sql).bind(...args):db.prepare(sql);
 const cookie=(v,age)=>{const r=response(200,{ok:true});r.headers.set('Set-Cookie','__Host-rs='+v+'; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age='+age);return r};
 const digest=v=>hash('rs-session:'+secret+':'+v);
 if(!get&&['qr','pair-status','approve','cancel','revoke','auth-start','auth-end','enrol-start','enrol-end'].includes(op)){
  if(['qr','auth-start','enrol-start','revoke'].includes(op))await db.batch([...rsSchema,...rsKeys].map(sql=>q(sql)));
  return rsAccess({request,op,url,db,q,now,secret,digest,cookie,fail,token});
 }
 if(!get&&op==='login'){
  await db.batch([...rsSchema,...rsKeys].map(sql=>q(sql)));
  const ip=request.headers.get('CF-Connecting-IP')||'local';
  const bucket=await hash(secret+':login:'+ip+':'+Math.floor(now/900));
  const attempts=await q('INSERT INTO rs_attempts VALUES (?,1,?) ON CONFLICT(id) DO UPDATE SET n=n+1 RETURNING n',bucket,now+1800).first();
  if(!attempts||attempts.n>8)return fail(429,'Réessayez dans 15 minutes.');
  const d=await readJson(request);
  if(!await secretEquals(d?.key,secret))return fail(401,'Clé incorrecte.');
  const v=random(32);
  await db.batch([q('DELETE FROM rs_recent WHERE expires<=?',now),q('INSERT INTO rs_recent VALUES (?,?)',await digest(v),now+600),q('DELETE FROM rs_attempts WHERE id=? OR expires<=?',bucket,now),q('DELETE FROM rs_sessions WHERE expires<=? OR seen<=?',now,now-1800),q('INSERT INTO rs_sessions VALUES (?,?,?)',await digest(v),now+28800,now)]);
  return cookie(v,28800);
 }
 if(!token)return fail(401,'Connexion requise.');
 const sid=await digest(token);
 if(!get&&op==='logout'){await db.batch([q('DELETE FROM rs_sessions WHERE id=?',sid),q('DELETE FROM rs_recent WHERE id=?',sid),q('DELETE FROM rs_pairs WHERE owner=?',sid)]);return cookie('',0)}
 const session=await q('SELECT seen FROM rs_sessions WHERE id=? AND expires>? AND seen>?',sid,now,now-1800).first();
 if(!session)return page&&get?rsPage(false):fail(401,'Session expirée.');
 if(now-session.seen>=60)await q('UPDATE rs_sessions SET seen=? WHERE id=?',now,sid).run();
 if(page&&get)return rsPage(true);
 if(get&&op==='records'){
  const cursor=url.searchParams.get('after')||'';
  const rows=(await q('SELECT * FROM rs_records WHERE id>? ORDER BY id LIMIT 151',cursor).all()).results;
  return response(200,{rows:rows.slice(0,150).map(r=>({...r,data:JSON.parse(r.data)})),next:rows.length>150?rows[149].id:null,steps:rsSteps});
 }
 if(!get&&op==='save'){
  const d=await readJson(request),value=rsRecord(d?.kind,d?.data);
  if(!value||!Number.isSafeInteger(d.rev)||d.rev<0||!(['settings','catalogue'].includes(d.kind)?d.id===d.kind:typeof d.id==='string'&&/^[a-f0-9]{32}$/.test(d.id)))return fail(400,'Champs invalides. Vérifiez le téléphone, les montants et la date.');
  if(d.kind==='order'&&!await q("SELECT id FROM rs_records WHERE kind='client' AND id=?",value.client).first())return fail(400,'Client introuvable.');
  const result=d.rev===0?await q('INSERT OR IGNORE INTO rs_records VALUES (?,?,?,1,?)',d.id,d.kind,JSON.stringify(value),now).run():await q('UPDATE rs_records SET data=?,rev=rev+1,updated=? WHERE id=? AND kind=? AND rev=?',JSON.stringify(value),now,d.id,d.kind,d.rev).run();
  if(result.meta.changes!==1)return fail(409,'Modification concurrente. Rechargez avant de réessayer.');
  return response(200,{id:d.id});
 }
 if((get&&['summary','list'].includes(op))||(!get&&op==='moderate')){
  const result=await routeReview({path:'/api/avis/admin/'+op,method:request.method,origin:request.headers.get('Origin'),expectedOrigin:url.origin,read:()=>readJson(request),query:Object.fromEntries(url.searchParams)},{ready:ready(env),authorized:async()=>!!session,now:()=>now,store:createStore(db),reasons});
  return response(result.status,{...result.body,...(op==='list'?{reasons}:{})});
 }
 return fail(404,'Action inconnue.');
}

import QR from 'qrcode-generator';
import {generateRegistrationOptions,verifyRegistrationResponse,generateAuthenticationOptions,verifyAuthenticationResponse} from '@simplewebauthn/server';
const rs64=bytes=>btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
const rsBytes=s=>Uint8Array.from(atob(s.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));
const rsKeys=[
 'CREATE TABLE IF NOT EXISTS rs_devices (id TEXT PRIMARY KEY, realm TEXT, pub TEXT, counter INTEGER, added INTEGER)',
 'CREATE TABLE IF NOT EXISTS rs_pairs (id TEXT PRIMARY KEY, owner TEXT UNIQUE, expires INTEGER, challenge TEXT, pending TEXT, code TEXT)',
 'CREATE TABLE IF NOT EXISTS rs_proofs (id TEXT PRIMARY KEY, expires INTEGER)',
 'CREATE TABLE IF NOT EXISTS rs_recent (id TEXT PRIMARY KEY, expires INTEGER)'
];
async function rsAccess({request,op,url,db,q,now,secret,digest,cookie,fail,token}){
 const ok=data=>response(200,data),expired=()=>fail(410,'Demande expirée ou déjà utilisée. Recommencez sur le PC.');
 const realm=await digest('webauthn-v1');
 const sid=token?await digest(token):'';
 const d=await readJson(request);
 if(!d)return fail(400,'Demande invalide.');
 const loginOps=['auth-start','auth-end','enrol-start','enrol-end'];
 if(loginOps.includes(op)){
  const bucket=await digest('access:'+request.headers.get('CF-Connecting-IP')+':'+Math.floor(now/300));
  const attempts=await q('INSERT INTO rs_attempts VALUES (?,1,?) ON CONFLICT(id) DO UPDATE SET n=n+1 RETURNING n',bucket,now+600).first();
  if(!attempts||attempts.n>45)return fail(429,'Réessayez dans cinq minutes.');
 }else{
  if(!sid||!await q('SELECT id FROM rs_sessions WHERE id=? AND expires>? AND seen>?',sid,now,now-1800).first())return fail(401,'Connexion requise.');
  if(!await q('SELECT id FROM rs_recent WHERE id=? AND expires>?',sid,now).first())return fail(403,'Pour sécuriser cette action, quittez puis reconnectez-vous avec la clé administrateur sur le PC.');
 }
 const verify={expectedOrigin:'https://'+HOST,expectedRPID:HOST,requireUserVerification:true};
 const bad=()=>fail(400,'Clé d’accès non reconnue ou vérification refusée.');
 const id=typeof d.ticket==='string'&&/^[a-f0-9]{64}$/.test(d.ticket)?await digest('pair:'+d.ticket):'';
 if(op==='qr'){
  const ticket=random(32),pid=await digest('pair:'+ticket);
  const qr=QR(0,'M');qr.addData(url.origin+'/admin/associer#associer='+ticket);qr.make();
  await db.batch([q('DELETE FROM rs_pairs WHERE expires<=? OR owner=?',now,sid),q('INSERT INTO rs_pairs(id,owner,expires) VALUES (?,?,?)',pid,sid,now+180)]);
  return ok({image:qr.createDataURL(6),expires:now+180});
 }
 if(op==='pair-status'){
  const row=await q('SELECT code FROM rs_pairs WHERE owner=? AND expires>?',sid,now).first();
  return row?ok({code:row.code}):expired();
 }
 if(op==='cancel'){await q('DELETE FROM rs_pairs WHERE owner=?',sid).run();return ok({ok:true})}
 if(op==='approve'){
  if(typeof d.code!=='string'||!/^\d{6}$/.test(d.code))return expired();
  const pair=await q('DELETE FROM rs_pairs WHERE owner=? AND expires>? AND code=? RETURNING pending',sid,now,d.code).first();
  if(!pair?.pending)return expired();
  const k=JSON.parse(pair.pending);
  const result=await q('INSERT OR IGNORE INTO rs_devices VALUES (?,?,?,?,?)',k.id,realm,k.pub,k.counter,now).run();
  return result.meta.changes?ok({ok:true}):fail(409,'Clé déjà enregistrée.');
 }
 if(op==='revoke'){
  await db.batch([q('DELETE FROM rs_devices'),q('DELETE FROM rs_pairs'),q('DELETE FROM rs_recent WHERE id<>?',sid),q('DELETE FROM rs_sessions WHERE id<>?',sid),q('DELETE FROM rs_proofs')]);
  return ok({ok:true});
 }
 if(op==='enrol-start'){
  if(!id)return expired();
  const options=await generateRegistrationOptions({rpName:'Raboudi Services',rpID:HOST,userID:encoder.encode(realm.slice(0,32)),userName:'admin',userDisplayName:'Raboudi Services',timeout:90000,attestationType:'none',authenticatorSelection:{residentKey:'required',userVerification:'required',authenticatorAttachment:'platform'},supportedAlgorithmIDs:[-7,-257]});
  const result=await q('UPDATE rs_pairs SET challenge=? WHERE id=? AND expires>? AND challenge IS NULL AND pending IS NULL',options.challenge,id,now).run();
  return result.meta.changes?ok(options):expired();
 }
 if(op==='auth-start'){
  const options=await generateAuthenticationOptions({rpID:HOST,userVerification:'required',timeout:90000});
  await db.batch([q('DELETE FROM rs_proofs WHERE expires<=?',now),q('DELETE FROM rs_attempts WHERE expires<=?',now),q('INSERT INTO rs_proofs VALUES (?,?)',await digest('auth:'+options.challenge),now+120)]);
  return ok(options);
 }
 const c=d.credential;
 if(!c||typeof c.id!=='string'||c.id!==c.rawId||c.type!=='public-key'||!c.response)return bad();
 try{
  const client=JSON.parse(new TextDecoder().decode(rsBytes(c.response.clientDataJSON)));
  if(client.crossOrigin||client.topOrigin||typeof client.challenge!=='string')return bad();
  if(op==='enrol-end'){
   const pair=await q('SELECT challenge FROM rs_pairs WHERE id=? AND expires>? AND pending IS NULL',id,now).first();
   if(!pair?.challenge)return expired();
   const v=await verifyRegistrationResponse({...verify,response:c,expectedChallenge:pair.challenge,supportedAlgorithmIDs:[-7,-257]});
   if(!v.verified)return bad();
   const k=v.registrationInfo.credential;
   const pending=JSON.stringify({id:k.id,pub:rs64(k.publicKey),counter:k.counter});
   const code=String(crypto.getRandomValues(new Uint32Array(1))[0]%1000000).padStart(6,'0');
   const r=await q('UPDATE rs_pairs SET challenge=NULL,pending=?,code=? WHERE id=? AND expires>? AND challenge=? AND pending IS NULL',pending,code,id,now,pair.challenge).run();
   return r.meta.changes?ok({code}):expired();
  }
  if(op==='auth-end'){
   const proof=await q('DELETE FROM rs_proofs WHERE id=? AND expires>? RETURNING id',await digest('auth:'+client.challenge),now).first();
   if(!proof)return bad();
   const k=await q('SELECT * FROM rs_devices WHERE id=? AND realm=?',c.id,realm).first();
   if(!k||c.response.userHandle!==rs64(encoder.encode(realm.slice(0,32))))return bad();
   const v=await verifyAuthenticationResponse({...verify,response:c,expectedChallenge:client.challenge,credential:{id:k.id,publicKey:rsBytes(k.pub),counter:k.counter}});
   if(!v.verified)return bad();
   const t=random(32),newSid=await digest(t),counter=v.authenticationInfo.newCounter;
   const result=await db.batch([q('DELETE FROM rs_sessions WHERE expires<=? OR seen<=?',now,now-1800),q('INSERT INTO rs_sessions SELECT ?,?,? FROM rs_devices WHERE id=? AND realm=? AND counter=?',newSid,now+28800,now,k.id,realm,k.counter),q('UPDATE rs_devices SET counter=? WHERE id=? AND realm=? AND counter=?',counter,k.id,realm,k.counter)]);
   return result[1].meta.changes===1?cookie(t,28800):bad();
  }
 }catch{return bad()}
 return bad();
}

const rsShell=String.raw`<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="theme-color" content="#10293f"><title>Raboudi Services · Gestion</title><link rel="manifest" href="/admin/manifest.webmanifest"><link rel="icon" href="/admin/icon.svg">
<style nonce="NONCE_VALUE">
*{box-sizing:border-box}body{margin:0;color:#122d42;background:#f1f5f8;font:16px/1.45 system-ui,sans-serif;overflow-wrap:anywhere}header{background:#10293f;color:white}header div,main,nav{max-width:730px;margin:auto;padding:16px}header div,.line{display:flex;align-items:center;gap:12px}header div{font-weight:750}header img{width:37px;border:1px solid #ffffff36;border-radius:11px}header button{margin-left:auto;background:#ffffff16;color:white;font-size:13px;padding:8px 13px}main{padding-bottom:120px}h1,h2,p{margin:0 0 12px}h1{font-size:clamp(25px,5vw,32px);letter-spacing:-.04em}h2{font-size:18px}small,p{color:#53697a;font-size:14px}small{display:block}button,a,input,select,textarea{font:inherit;border:0;border-radius:13px;padding:12px;min-height:46px;color:inherit;min-width:0}button,a{cursor:pointer;background:#e6eff4;display:inline-flex;align-items:center;justify-content:center;text-decoration:none;font-weight:650;font-size:15px}button:disabled{opacity:.55}button:active,a:active{transform:scale(.98)}:focus-visible{outline:3px solid #148c79;outline-offset:2px}.go{background:#087463;color:white}.wide,input,textarea,select{width:100%}input,textarea,select{border:1px solid #cbd9df;background:#fafcfd;margin-top:5px;font-weight:400;font-size:16px}label{display:block;font-size:14px;font-weight:650}input[type=checkbox]{width:22px;min-height:22px;accent-color:#087463;vertical-align:middle;margin:0 8px 0 0}textarea{resize:vertical}.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.stack,form{display:grid;gap:14px;grid-template-columns:100%}section,.card{background:white;border:1px solid #dfe8ec;border-radius:20px;padding:18px;box-shadow:0 4px 14px #10304c05}.hero{background:linear-gradient(120deg,#10293f,#154d56);color:white}.hero small{color:#bcf4e3}.big{font-size:28px;letter-spacing:-.04em}b{display:block}article{padding:10px 0}.card{width:100%;text-align:left;justify-content:space-between;gap:10px}.pill{background:#dcf6ec;color:#095f54;font-size:12px;padding:5px 9px;border-radius:20px;white-space:nowrap}nav{display:flex;position:fixed;bottom:0;left:0;right:0;border:1px solid #dfe8ec;background:white;padding:7px 4px calc(7px + env(safe-area-inset-bottom));border-radius:20px 20px 0 0;box-shadow:0 -8px 32px #10293f0a}nav button{flex:1;background:none;display:grid;justify-items:center;gap:3px;padding:7px 0;color:#506879;font-size:12px}nav button.on{background:#dcf6ec;color:#065f54}svg{width:22px;height:22px}#msg:not(:empty){position:sticky;top:8px;background:#fff2cf;color:#654417;border:1px solid #e7cc88;border-radius:14px;padding:12px;margin-bottom:12px;z-index:2}.login{max-width:412px;margin:9vh auto 0;padding:24px}.tag{color:#087463;font-size:12px;font-weight:800;letter-spacing:.13em;text-transform:uppercase}.result{padding:13px;border-radius:13px;background:#dcf6ec;color:#095f54}.result:empty{display:none}.line>*{flex:1}
.qr{width:min(100%,320px);margin:auto;display:block;image-rendering:pixelated}.pin{font-size:32px;letter-spacing:.15em;text-align:center;color:#076452}summary{cursor:pointer;padding:15px 0;font-weight:650}details{margin-top:12px}.middle{text-align:center}</style></head><body><header><div><img alt="" src="/admin/icon.svg">Raboudi Services</div></header><main><div id="msg" role="status"></div><div id="view" class="stack">Chargement…</div></main><script nonce="NONCE_VALUE">SCRIPT_SLOT</script></body></html>
`;
const rsLogin=String.raw`'use strict';
const $=s=>document.querySelector(s), view=$('#view'), msg=$('#msg');
async function api(path,body){
 const res=await fetch('/admin/'+path,{method:body?'POST':'GET',cache:'no-store',headers:{'Content-Type':'application/json','X-RS':'1'},body:JSON.stringify(body)});
 if(res.status===401&&path!=='login'){view.replaceChildren();location.reload();throw Error('Session expirée.')}
 const data=await res.json();
 if(!res.ok)throw Error(data.error||'Opération impossible.');
 return data;
}
addEventListener('pagehide',()=>{view.replaceChildren();msg.textContent=''});
addEventListener('pageshow',e=>{if(e.persisted)location.reload()});
const ticket=location.hash.match(/^#associer=([a-f0-9]{64})$/)?.[1];
if(location.hash)history.replaceState(null,'','/admin');
const from64=s=>Uint8Array.from(atob(s.replaceAll('-','+').replaceAll('_','/')),x=>x.charCodeAt(0));
const to64=b=>btoa(String.fromCharCode(...new Uint8Array(b))).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
async function passkey(pair){
 if(!window.PublicKeyCredential||!navigator.credentials)throw Error('Ouvrez cette page dans Chrome ou Safari et activez le verrouillage de votre appareil.');
 const action=pair?'enrol':'auth';
 const opt=await api(action+'-start',pair?{ticket}:{});
 opt.challenge=from64(opt.challenge);
 if(pair)opt.user.id=from64(opt.user.id);
 const key=pair?await navigator.credentials.create({publicKey:opt}):await navigator.credentials.get({publicKey:opt});
 const response={};
 for(const k of ['clientDataJSON','attestationObject','authenticatorData','signature','userHandle'])if(key.response[k])response[k]=to64(key.response[k]);
 const credential={type:key.type,id:key.id,rawId:to64(key.rawId),clientExtensionResults:{},response};
 const result=await api(action+'-end',{ticket:pair?ticket:undefined,credential});
 if(!pair){location.replace('/admin');return}
 view.innerHTML='<section class="login stack middle"><div class="tag">Confirmation sur le PC</div><h1>Vérifiez ce code</h1><b class="pin"></b><p>Sur le PC, confirmez uniquement si les six chiffres correspondent. Puis connectez-vous ici.</p><button class="go" id="signin">Se connecter avec ma clé d’accès</button></section>';
 $('.pin').textContent=result.code;
}
const signin='<button class="go wide" id="signin">Utiliser ma clé d’accès</button><small class="middle">Empreinte, visage ou code de déverrouillage</small>';
view.innerHTML=ticket?'<section class="login stack"><div class="tag">Association</div><h1>Ajouter ce téléphone</h1><p>Continuez uniquement si vous avez demandé ce QR code sur votre propre PC. Votre téléphone va créer une clé d’accès pour Raboudi Services.</p><button class="go" id="enrol">Créer ma clé d’accès</button><a href="/admin">Annuler</a></section>':
 '<section class="login"><div class="tag">Espace privé</div><h1>Connexion</h1><p>Gérez vos interventions et vos déplacements.</p><div class="stack">'+signin+'</div><details open><summary>Clé administrateur · premier accès</summary><form method="post"><label>Clé administrateur<input name="key" type="password" autocomplete="current-password" maxlength="128" required></label><button>Se connecter →</button><small>Sur le PC, connectez-vous ici puis sélectionnez « Associer mon téléphone ».</small></form></details></section>';
view.onclick=async e=>{
 const b=e.target;
 if(!['signin','enrol'].includes(b.id))return;
 msg.textContent='';b.disabled=true;
 try{await passkey(b.id==='enrol')}
 catch(err){msg.textContent=err instanceof DOMException?'Validation annulée ou indisponible. '+(b.id==='enrol'?'Générez un nouveau QR sur le PC.':'Réessayez avec votre appareil associé.'):err.message}
 finally{b.disabled=false}
};
if($('form'))$('form').onsubmit=async e=>{
 e.preventDefault();$('form button').disabled=true;
 try{await api('login',{key:$('input').value});location.replace('/admin')}
 catch(err){msg.textContent=err.message;$('form button').disabled=false}
};
`;
const rsApp=String.raw`'use strict';
const $=s=>document.querySelector(s), view=$('#view'), msg=$('#msg');
async function api(path,body){
 const res=await fetch('/admin/'+path,{method:body?'POST':'GET',cache:'no-store',headers:{'Content-Type':'application/json','X-RS':'1'},body:JSON.stringify(body)});
 if(res.status===401&&path!=='login'){view.replaceChildren();location.reload();throw Error('Session expirée.')}
 const data=await res.json();
 if(!res.ok)throw Error(data.error||'Opération impossible.');
 return data;
}
addEventListener('pagehide',()=>{view.replaceChildren();msg.textContent=''});
addEventListener('pageshow',e=>{if(e.persisted)location.reload()});
function coords(value){
 const pair=value.trim().match(/^(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)$/);
 if(!pair||Math.abs(+pair[1])>90||Math.abs(+pair[2])>180)return null;
 return [Number(pair[2]),Number(pair[1])];
}
async function request(path,args){
 const r=await fetch('https://data.geopf.fr/'+path+'?'+new URLSearchParams(args),{signal:AbortSignal.timeout(14000),referrerPolicy:'no-referrer',credentials:'omit',cache:'no-store'});
 if(!r.ok)throw Error();
 return r.json();
}
async function nearestAddress([lon,lat]){
 const data=await request('geocodage/reverse',{lon,lat,index:'address',limit:'1'});
 const f=data.features?.[0],p=f?.properties;
 if(p?.type!=='housenumber'||!p.label||!p.postcode||!p.city||!p.housenumber)throw Error();
 const [x,y]=f.geometry.coordinates;
 const meters=111320*Math.hypot((x-lon)*Math.cos(lat*Math.PI/180),y-lat);
 if(!Number.isFinite(meters)||meters>90)throw Error();
 return p.label;
}
async function point(value){
 if(coords(value))throw Error();
 const data=await request('geocodage/search',{q:value,index:'address',limit:'1'});
 const f=data.features?.[0],p=f?.properties;
 if(!p||p.type!=='housenumber'||!(p.score>=.65)||!coords(f.geometry.coordinates.slice().reverse().join(',')))throw Error();
 return {xy:f.geometry.coordinates,label:p.label};
}
async function route(start,end){
 const r=await request('navigation/itineraire',{resource:'bdtopo-osrm',start:start.join(','),end:end.join(','),profile:'car',optimization:'fastest',getSteps:'false',distanceUnit:'meter'});
 if(!Number.isFinite(r.distance)||r.distance<0||r.distance>1500000||r.distanceUnit&&r.distanceUnit!=='meter')throw Error();
 return r.distance;
}
function total(meters,rate){return Math.round(meters*Math.round(rate*100)/1000)/100}
let records={},steps=[],clients=[],orders=[],cfg,deadline;
const esc=v=>String(v??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const euro=c=>(c/100).toLocaleString('fr-FR',{style:'currency',currency:'EUR'});
const cents=s=>Math.round(Number(s)*100);
const button=(a,t,c='')=>'<button type="button" class="'+c+'" data-a="'+a+'">'+t+'</button>';
const link=(url,t)=>'<a target="_blank" rel="noopener noreferrer" href="'+esc(url)+'">'+t+' ↗</a>';
const field=(k,t,v='',attr='required')=>'<label>'+t+'<input name="'+k+'" value="'+esc(v)+'" '+attr+'></label>';
const cash=(k,t,v)=>field(k,t,v==null?'':v/100,'type="number" step=".01" min="0" max="1000000" inputmode="decimal" required');
const select=(k,t,list,v)=>'<label>'+t+'<select name="'+k+'" required>'+list.map(([id,n])=>'<option value="'+esc(id)+'" '+(id===v?'selected':'')+'>'+esc(n)+'</option>').join('')+'</select></label>';
const check=(k,t,v)=>'<label><input name="'+k+'" type="checkbox" '+(v?'checked':'')+'>'+t+'</label>';
const addr=(k,t,v)=>field(k,t,v,'maxlength="160" placeholder="N°, rue, code postal, ville"');
const options=d=>addr('origin','Départ',d.origin)+button('gps','◎ Trouver mon adresse')+'<small>Le GPS transmet votre position à l’IGN. Vérifiez le numéro proposé.</small>'+cash('rate','Tarif en € / km',d.rate)+select('way','Trajet facturé',[['','Choisir'],['one','Aller simple'],['both','Aller-retour']],d.way);
const menu=[
 ['home','Accueil','M3 10 12 3 21 10V21H15V14H9V21H3Z'],
 ['orders','Dossiers','M2 5H10L12 8H22V20H2Z'],
 ['clients','Clients','M17 8A5 5 0 1 1 7 8A5 5 0 1 1 17 8M3 21Q3 14 12 14T21 21'],
 ['trip','Trajet','M19 10Q19 15 12 22Q5 15 5 10A7 7 0 1 1 19 10M14 10A2 2 0 1 1 10 10A2 2 0 1 1 14 10'],
 ['more','Plus','M4 12h1m6 0h1m6 0h1']];
$('header div').insertAdjacentHTML('beforeend',button('out','Quitter'));
document.body.insertAdjacentHTML('beforeend','<nav>'+menu.map(([a,t,p])=>button(a,'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"><path d="'+p+'"/></svg>'+t)).join('')+'</nav>');
async function refresh(){
 let next='',all=[];
 do{const result=await api('records?after='+next);steps=result.steps;next=result.next;all.push(...result.rows)}while(next);
 all.sort((a,b)=>b.updated-a.updated);
 records=Object.fromEntries(all.map(r=>[r.id,r]));
 clients=all.filter(r=>r.kind==='client');orders=all.filter(r=>r.kind==='order');
 cfg=records.settings?.data||{name:'Raboudi Services',phone:'33745560662'};
 clearTimeout(deadline);deadline=setTimeout(()=>{view.replaceChildren();location.reload()},1800000);
}
function show(key,title,html){
 clearTimeout(pairTimer);
 msg.textContent='';view.innerHTML='<h1>'+esc(title)+'</h1>'+html;
 document.querySelectorAll('nav button').forEach(b=>b.classList.toggle('on',b.dataset.a===key));scrollTo(0,0);
}
const customer=d=>records[d.client]?.data;
const stamp=s=>s?s.slice(0,10).split('-').reverse().join('/')+' · '+s.slice(11):'Sans rendez-vous';
function cards(rows){
 return rows.map(({id,data:d,kind})=>button(kind+':'+id,'<span>'+esc(d.name||d.title)+'<small>'+esc(d.phone||customer(d)?.name)+'</small>'+(d.title?'<small>'+stamp(d.when)+'</small>':'')+'</span>'+(d.title?'<span class="pill">'+esc(d.status)+'</span>':'→'),'card')).join('')||'<p>Aucun résultat.</p>';
}
function home(){
 const active=orders.filter(r=>!['Terminée','Annulée'].includes(r.data.status));
 const booked=active.filter(r=>r.data.when).sort((a,b)=>a.data.when.localeCompare(b.data.when));
 const sum=orders.reduce((s,{data:d})=>s+(d.paid&&d.status!=='Annulée'?d.travel+d.price:0),0);
 show('home','Tableau de bord','<section class="hero"><small>Encaissements hors annulations · cumul</small><b class="big">'+euro(sum)+'</b><br><div class="grid"><div><b>'+active.length+'</b><small>Dossiers ouverts</small></div><div><b>'+clients.length+'</b><small>Clients</small></div></div></section><div class="grid">'+button('order','+ Dossier','go')+button('client','+ Client')+'</div>'+(!cfg.rate?button('settings','Régler mon tarif kilométrique →'):'')+button('qr','Associer mon téléphone')+'<h2>Rendez-vous à suivre</h2>'+(booked.length?cards(booked.slice(0,5)):'<p>Aucune intervention planifiée.</p>')+'<h2>Activité par statut</h2><section>'+steps.map(s=>'<article class="line"><span>'+s+'</span><b>'+orders.filter(r=>r.data.status===s).length+'</b></article>').join('')+'</section>');
}
function list(kind){
 const isOrder=kind==='order',rows=isOrder?orders:clients;
 show(kind+'s',isOrder?'Dossiers':'Clients',button(kind,isOrder?'+ Nouveau dossier':'+ Nouveau client','go')+'<input type="search" aria-label="Recherche" placeholder="Nom, téléphone, adresse…">'+(isOrder?select('status','Filtrer',[['all','Tous les statuts'],...steps.map(s=>[s,s])]):'')+'<div class="stack" id="rows"></div>');
 const filter=()=>{$('#rows').innerHTML=cards(rows.filter(({data:d})=>(!isOrder||$('select').value==='all'||d.status===$('select').value)&&[d.name,d.phone,d.title,d.address,customer(d)?.name,customer(d)?.phone].join(' ').toLowerCase().includes($('input').value.trim().toLowerCase())))};
 $('input').oninput=filter;if(isOrder)$('select').onchange=filter;filter();
}
const wa=(phone,text='')=>link('https://wa.me/'+phone.replace(/^\+/,'').replace(/^00/,'').replace(/^0/,'33')+'?text='+encodeURIComponent(text),text?'Préparer la demande d’avis':'WhatsApp');
function edit(kind,id,client){
 const r=records[id],d=r?.data||(kind==='settings'?cfg:{}),isOrder=kind==='order',settings=kind==='settings';
 if(isOrder&&!clients.length){edit('client');msg.textContent='Créez le client pour ouvrir son dossier.';return}
 const c=customer(d)||records[client]?.data;
 let html=isOrder?select('client','Client',[['','Choisir un client'],...clients.map(x=>[x.id,x.data.name+' · '+x.data.phone])],d.client||client)+field('title','Prestation',d.title,'maxlength="100" required')+select('status','Étape',steps.map(s=>[s,s]),d.status)+field('when','Rendez-vous',d.when,'type="datetime-local"')+addr('address','Intervention',d.address??c?.address)+button('calc','Calculer avec mon tarif')+'<div class="result" role="status"></div><div class="grid">'+cash('price','Prestation (€)',d.price??0)+cash('travel','Trajet (€)',d.travel??0)+'</div><b id="total"></b>'+check('paid','Paiement reçu',d.paid)+check('invited','Invitation déjà envoyée',d.invited):
 field('name',settings?'Enseigne':'Nom',d.name,'maxlength="80" required')+field('phone','Téléphone',d.phone,'type="tel" required')+(settings?options(d):addr('address','Adresse',d.address));
 if(!settings)html+='<label>Notes internes<textarea name="note" maxlength="'+(isOrder?800:500)+'">'+esc(d.note)+'</textarea></label>';
 const phone=isOrder?c?.phone:d.phone;
 let extra=r&&!settings&&phone?'<div class="line">'+link('tel:'+phone,'Appeler')+wa(phone)+'</div>':'';
 if(isOrder&&r&&c&&d.status==='Terminée'&&!d.invited)extra+=wa(c.phone,'Bonjour, merci d’avoir choisi '+cfg.name+' ! Pourriez-vous partager votre expérience sur Trustpilot ? https://fr.trustpilot.com/review/atelier-services.raboudi.workers.dev')+'<small>Après envoi dans WhatsApp, cochez l’invitation puis enregistrez.</small>';
 if(r&&kind==='client')extra+=button('order::'+id,'+ Dossier pour ce client')+cards(orders.filter(o=>o.data.client===id));
 show(settings?'more':kind+'s',settings?'Réglages':isOrder?'Intervention':'Fiche client','<form data-kind="'+kind+'" data-id="'+(id||'')+'">'+html+'<button class="go">Enregistrer</button></form>'+extra);
 if(isOrder){
 const f=$('form').elements;
 f.client.onchange=()=>{f.address.value=records[f.client.value]?.data.address||'';f.travel.value=0;f.invited.checked=false};
 const update=()=>{$('#total').textContent='Total · '+euro(cents(f.price.value)+cents(f.travel.value))};update();
 $('form').oninput=e=>{if(['address','client'].includes(e.target.name)){f.travel.value=0;$('.result').textContent=''}update()};
 }
}
function editCatalogue(){
 const raw=records.catalogue?.data?.lines||'';
 show('more','Catalogue et tarifs','<section><p>Recopiez les prestations de votre catalogue WhatsApp, une par ligne. Format : nom ; prix en euros, nom ; à partir de prix, ou nom ; sur devis. Renseignez uniquement les tarifs réels de votre activité.</p><form data-kind="catalogue" data-id="catalogue"><label>Prestations ; tarif<textarea name="lines" rows="12" maxlength="6000" placeholder="Nom exact ; montant ou sur devis">'+esc(raw)+'</textarea></label><small>80 prestations maximum, 6 000 octets. Laisser vide désactive le catalogue web. Les frais de déplacement proviennent des réglages administrateur.</small><button class="go">Enregistrer le catalogue</button></form></section>'+button('settings','Réglages du déplacement'));
}
function trip(){
 show('trip','Frais de déplacement','<form data-kind="trip">'+options(cfg)+addr('address','Destination ou lien reçu par WhatsApp','')+'<small>Les adresses sont envoyées à l’IGN pour le calcul routier. Ces champs ne modifient pas vos réglages.</small><button class="go">Calculer le trajet</button><div class="result" role="status"></div></form>'+button('settings','Modifier mes réglages'));
 $('form').oninput=()=>$('.result').textContent='';
}
async function calculate(form){
 const vals=()=>Object.fromEntries(new FormData(form)),d=vals(),panel=form.querySelector('.result');
 const {origin,rate,way}=form.dataset.kind==='trip'?{...d,rate:cents(d.rate)}:cfg;
 if(!origin||!rate||!way)throw Error('Indiquez le départ, un tarif positif et le trajet dans vos réglages.');
 if(!d.address.trim())throw Error('Renseignez l’adresse d’intervention.');
 panel.textContent='Calcul en cours…';
 try{
 let address=d.address.trim();
 if(address.includes('#trajet='))address=decodeURIComponent(address.split('#trajet=')[1]);
 const [a,b]=await Promise.all([point(origin),point(address)]);
 const meters=await route(a.xy,b.xy)+(way==='both'?await route(b.xy,a.xy):0);
 if(!form.isConnected)return;
 if(JSON.stringify(d)!==JSON.stringify(vals())){panel.textContent='Données modifiées, relancez le calcul.';return}
 const cost=Math.round(meters*rate/1000);
 panel.textContent=a.label+' → '+b.label+' · '+(way==='both'?'Aller-retour':'Aller simple')+' · '+(meters/1000).toFixed(2)+' km · '+euro(cost)+'. Vérifiez les deux adresses.';
 form.elements.address.value=b.label;
 if(form.elements.travel){form.elements.travel.value=cost/100;form.elements.travel.dispatchEvent(new Event('input',{bubbles:true}))}
 }catch{panel.textContent='Calcul impossible. Vérifiez les deux adresses complètes et la connexion à l’IGN.'}
}
async function reviews(status='pending',offset=0){
 const data=await api('list?status='+status+'&offset='+offset);
 show('more','Avis du site','<div class="line">'+button('reviews:pending','À traiter')+button('reviews:published','Publiés')+button('reviews:rejected','Refusés')+'</div><h2>'+({pending:'À traiter',published:'Publiés',rejected:'Refusés'})[status]+'</h2>'+(data.reviews.map(r=>'<section class="stack"><b>'+esc(r.nickname)+' · '+esc(r.rating)+'/5</b><div>'+esc(r.comment)+'</div>'+(status==='pending'?button('publish:'+r.id,'Publier','go'):'')+(status!=='rejected'?select('reason','Motif de refus',[['','Choisir'],...Object.entries(data.reasons).filter(([k])=>k!=='deadline')])+button('reject:'+r.id,'Refuser'):'')+'</section>').join('')||'<p>Aucun avis.</p>')+(data.next?button('reviews:'+status+':'+data.next,'Suite →'):''));
}
let pairTimer;
async function pairPhone(){
 const result=await api('qr',{});
 show('more','Associer mon téléphone','<section class="stack middle"><div class="tag">Accès administrateur</div><b>Scannez avec l’appareil photo du téléphone</b><img class="qr" alt="QR code privé à usage unique"><small id="count"></small><p>Ouvrez le lien dans le navigateur, puis créez votre clé d’accès. Gardez cette page ouverte et ne partagez jamais ce QR code.</p><div id="confirm" class="stack" role="status">En attente du téléphone…</div>'+button('cancel','Annuler')+'</section>');
 $('.qr').src=result.image;
 const area=$('#confirm'),clock=$('#count'),end=Date.now()+180000;
 async function checkPair(){
  if(!area.isConnected)return;
  const seconds=Math.ceil((end-Date.now())/1000);
  clock.textContent='QR privé · '+seconds+' s restantes';
  try{
   if(seconds<=0)throw Error('QR expiré.');
   const state=await api('pair-status',{});
   if(!area.isConnected)return;
   if(state.code){
    $('.qr').hidden=true;$('.qr').remove();clock.textContent='';
    area.innerHTML='<b class="pin">'+esc(state.code)+'</b><p>Ce code doit être identique à celui du téléphone. En cas de différence, annulez.</p>'+button('approve:'+state.code,'Les codes correspondent · autoriser','go');
    pairTimer=setTimeout(()=>{if(area.isConnected)show('more','Association expirée',button('qr','Nouveau QR code'))},Math.max(1,end-Date.now()));return;
   }
   pairTimer=setTimeout(checkPair,3000);
  }catch(e){if(area.isConnected)show('more','Association interrompue','<p>'+esc(e.message)+'</p>'+button('qr','Nouveau QR code'))}
 }
 checkPair();
}

async function act(b){
 const [a,id,arg]=b.dataset.a.split(':');
 if(a==='qr')await pairPhone();
 if(a==='approve'){await api('approve',{code:id});show('more','Téléphone associé','<section><h2>Clé d’accès activée</h2><p>Sur votre téléphone, appuyez sur « Se connecter avec ma clé d’accès ».</p></section>'+button('home','Accueil'))}
 if(a==='cancel'){await api('cancel',{});home()}
 if(a==="revoke"&&confirm('Supprimer toutes les clés d’accès et fermer les autres sessions ? La clé administrateur restera valable.')){await api('revoke',{});home();msg.textContent='Clés révoquées et autres sessions fermées.'}
 if(a==='out'){await api('logout',{});view.replaceChildren();location.reload();return}
 if(a==='home'){await refresh();home()}
 if(a==='orders'||a==='clients')list(a.slice(0,-1));
 if(a==='order'||a==='client')edit(a,id,arg);
 if(a==='settings')edit(a,a);
 if(a==='catalogue')editCatalogue();
 if(a==='trip')trip();
 if(a==='calc')await calculate(b.form);
 if(a==='gps'){
 const input=b.form.elements.origin;
 try{const p=await new Promise((ok,no)=>navigator.geolocation.getCurrentPosition(ok,no,{timeout:12000,enableHighAccuracy:true}));
 input.value=await nearestAddress([p.coords.longitude,p.coords.latitude]);input.dispatchEvent(new Event('input',{bubbles:true}));msg.textContent='Vérifiez le numéro et la rue.'}
 catch{throw Error('Adresse introuvable. Saisissez votre adresse de départ.')}
 }
 if(a==='more')show('more','Mon espace',button('settings','Réglages et tarif')+button('catalogue','Catalogue et tarifs des prestations')+button('qr','Associer mon téléphone')+button('revoke','Révoquer toutes les clés d’accès')+button('reviews','Modérer les avis du site')+link('https://fr.trustpilot.com/review/atelier-services.raboudi.workers.dev','Voir la fiche Trustpilot')+link('https://businessapp.b2b.trustpilot.com/invitations/invitation-history','Historique Trustpilot')+link('https://atelier-services.raboudi.workers.dev/#intervention','Formulaire client')+'<section><h2>Sur votre téléphone</h2><p>Dans Chrome, ouvrez le menu ⋮ et choisissez « Ajouter à l’écran d’accueil ».</p><small>Les dossiers sont saisis manuellement. Les messages WhatsApp restent dans WhatsApp.</small></section>');
 if(a==='reviews')await reviews(id,arg);
 if(a==='publish'||a==='reject'){
 const reason=b.closest('section').querySelector('select').value;
 if(a==='reject'&&!reason)throw Error('Choisissez un motif.');
 if(confirm(a==='publish'?'Publier cet avis sur le site ?':'Refuser cet avis ?')){await api('moderate',{id,action:a,reason});await reviews()}
 }
}
async function save(form){
 const kind=form.dataset.kind;
 if(kind==='trip')return calculate(form);
 const id=form.dataset.id||crypto.randomUUID().replaceAll('-',''),data=Object.fromEntries(new FormData(form));
 if(data.phone)data.phone=data.phone.replace(/[ .()-]/g,'');
 if(kind==='order'){data.paid=!!data.paid;data.invited=!!data.invited;data.price=cents(data.price);data.travel=cents(data.travel)}
 if(kind==='settings'){data.rate=cents(data.rate);if(!data.origin.trim()||!data.rate)throw Error('Adresse de départ et tarif positif requis.')}
 form.dataset.id=id;
 await api('save',{kind,id,rev:records[id]?.rev||0,data});
 await refresh();if(kind==='catalogue')editCatalogue();else edit(kind,id);msg.textContent='Enregistré.';
}
let busy=false;
async function run(fn){
 if(busy)return;busy=true;msg.textContent='';
 try{await fn()}catch(e){msg.textContent=e.message||'Vérifiez la connexion.'}finally{busy=false}
}
document.addEventListener('click',e=>{const b=e.target.closest('[data-a]');if(b)run(()=>act(b))});
document.addEventListener('submit',e=>{e.preventDefault();run(()=>save(e.target))});
run(async()=>{await refresh();home()});
`;

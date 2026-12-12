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

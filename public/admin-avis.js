(function adminApp(){
 "use strict";
 const $=id=>document.getElementById(id);
 const reasons={spam:"Spam, publicité ou dépôt automatisé",duplicate:"Doublon",inauthentic:"Indices sérieux d’une expérience inventée ou d’une usurpation",privacy:"Données personnelles ou confidentielles",abuse:"Injure, menace ou contenu illicite",offtopic:"Sans rapport avec l’expérience évaluée",deadline:"Délai de modération dépassé"};
 const categories={site:"Concept et site Internet",service:"Prestations techniques"};
 const statuses={pending:"En attente",published:"Publié",rejected:"Refusé"};
 let key="",session=0,next=null,busy=false,idle=null;
 const node=(tag,value,cls)=>{const n=document.createElement(tag);if(value!==undefined)n.textContent=String(value);if(cls)n.className=cls;return n};
 function touch(){clearTimeout(idle);if(key)idle=setTimeout(()=>logout("Session expirée. Reconnectez-vous."),600000)}
 function controls(){for(const id of ["login-button","health-button","refresh","status-filter","load-more"])$(id).disabled=busy;for(const b of $("review-list").querySelectorAll("button,select"))b.disabled=busy;}
 function logout(message="Vous êtes déconnecté."){
   key="";session++;next=null;busy=false;clearTimeout(idle);$("admin-key").value="";$("dashboard").hidden=true;$("moderation").hidden=true;$("statistics").replaceChildren();$("review-list").replaceChildren();$("health-status").textContent="";$("list-status").textContent="";$("load-more").hidden=true;$("login-panel").hidden=false;$("login-status").textContent=message;controls();
 }
 async function api(path,data,s){
   if(s!==session||!key)throw Error("Session fermée.");
   const response=await fetch("/api/avis/admin/"+path,{method:data?"POST":"GET",credentials:"omit",cache:"no-store",redirect:"error",headers:{Authorization:"Bearer "+key,...(data?{"Content-Type":"application/json"}:{})},...(data?{body:JSON.stringify(data)}:{})});
   if(s!==session)throw Error("Session fermée.");
   if(response.status===401){logout("Clé refusée ou session non autorisée.");throw Error("Accès refusé.")}
   const j=await response.json();
   if(s!==session)throw Error("Session fermée.");
   if(!response.ok)throw Error(typeof j.error==="string"?j.error:"Service indisponible.");
   touch();return j;
 }
 async function run(work,onError){
   if(busy||!key)return;
   const s=session;busy=true;controls();
   try{await work(s)}catch(e){if(s===session)onError(e)}finally{if(s===session){busy=false;controls()}}
 }
 function renderSummary(groups){
   if(!Array.isArray(groups))throw Error("Statistiques indisponibles.");
   const dest=$("statistics");dest.replaceChildren();
   for(const c of ["site","service"]){
     const group=node("div",undefined,"category"),tiles=node("div",undefined,"tiles");group.append(node("h3",categories[c]));
     for(const st of ["pending","published","rejected"]){const row=groups.find(g=>g.category===c&&g.status===st),tile=node("div",undefined,"tile");tile.append(node("small",statuses[st]),node("strong",row?.count??0));if(st==="published")tile.append(node("small",row?.count?Number(row.average).toFixed(1).replace(".",",")+"/5":"Pas encore de moyenne"));tiles.append(tile)}
     group.append(tiles);dest.append(group);
   }
 }
 function renderReview(r){
   const card=node("article",undefined,"review");
   card.append(node("h3",r.nickname),node("p",categories[r.category]||"Catégorie inconnue","muted"),node("p","★".repeat(Math.max(0,Math.min(5,Number(r.rating)||0)))+" — "+r.rating+"/5","stars"),node("p",r.comment,"comment"),node("p",(r.category==="service"?"Intervention : "+r.experience_date+" · ":"")+"Dépôt : "+new Date(r.created_at*1000).toLocaleDateString("fr-FR",{timeZone:"Europe/Paris"}),"muted"),node("p",statuses[r.status]||r.status,"muted"));
   if(r.published_at)card.append(node("p","Publication : "+new Date(r.published_at*1000).toLocaleDateString("fr-FR"),"muted"));
   if(r.reason)card.append(node("p","Motif : "+(reasons[r.reason]||"Autre motif"),"muted"));
   if(r.status==="pending"||r.status==="published"){
     const actions=node("div",undefined,"actions"),label=node("label","Motif en cas de refus ou de retrait"),select=node("select");select.setAttribute("aria-label","Motif de modération");select.append(new Option("Sélectionnez un motif",""));
     for(const k of Object.keys(reasons).filter(k=>k!=="deadline"))select.append(new Option(reasons[k],k));label.append(select);card.append(label);
     if(r.status==="pending"){const publish=node("button","Publier","primary");publish.type="button";publish.addEventListener("click",()=>moderate(r,"publish",null));actions.append(publish)}
     const reject=node("button",r.status==="published"?"Retirer de la publication":"Refuser");reject.type="button";reject.addEventListener("click",()=>{if(!select.value){select.focus();$("list-status").textContent="Sélectionnez un motif de refus.";return}return moderate(r,"reject",select.value)});actions.append(reject);card.append(actions);
   }
   return card;
 }
 async function load(s,append=false){
   if(s!==session||$("moderation").hidden||(append&&next===null))return;
   const offset=append?next:0,filter=$("status-filter").value;
   if(!append){next=null;$("review-list").replaceChildren();$("load-more").hidden=true;$("statistics").replaceChildren()}
   $("list-status").textContent="Chargement…";
   const [j,stats]=await Promise.all([api("list?status="+encodeURIComponent(filter)+"&offset="+offset,null,s),api("summary",null,s)]);
   if(s!==session)return;
   if(!Array.isArray(j.reviews))throw Error("Réponse invalide.");
   renderSummary(stats.groups);
   for(const r of j.reviews)$("review-list").append(renderReview(r));
   next=Number.isInteger(j.next)&&j.next>offset?j.next:null;
   $("load-more").hidden=next===null;
   $("list-status").textContent=(j.reviews.length||append?"Avis chargés.":"Aucun avis dans cette catégorie.")+(j.limited?" Liste limitée aux 2 020 premiers avis.":"");
 }
 const listError=e=>{$("list-status").textContent=e.message};
 function moderate(r,action,reason){
   if(busy||!key)return;
   const message=action==="publish"?"Publier cet avis sur le site ?":r.status==="published"?"Retirer cet avis de la publication ?":"Refuser cet avis avec le motif sélectionné ?";
   if(!confirm(message))return;
   return run(async s=>{const j=await api("moderate",{id:r.id,action,reason},s);if(j.saved!==true)throw Error("Décision non confirmée.");if(s!==session)return;
     try{await load(s);if(s===session)$("list-status").textContent="Décision enregistrée. "+$("list-status").textContent}catch(e){if(s===session)$("list-status").textContent="Décision enregistrée, mais actualisation impossible : "+e.message}
   },listError);
 }
 function health(){return run(async s=>{
   const j=await api("health",null,s);if(s!==session)return;
   $("health-status").textContent=["Base D1 : "+(j.database?"connectée":"non disponible"),"Structure : "+(j.schema?"présente":"incomplète"),"Secret Turnstile : "+(j.turnstileSecretConfigured?"présent (validité non testée)":"absent"),"Clé publique Turnstile : "+(j.turnstileSiteKeyConfigured?"présente":"absente"),"Avis publics : "+(j.enabled?"activés":"désactivés")].join("\n");
   $("login-panel").hidden=true;$("dashboard").hidden=false;$("moderation").hidden=j.enabled!==true;
   if(j.enabled===true){try{await load(s)}catch(e){if(s===session)listError(e)}}else{$("statistics").replaceChildren();$("review-list").replaceChildren()}
 },e=>{if($("dashboard").hidden)logout("Connexion impossible : "+e.message);else{$("health-status").textContent=e.message;$("moderation").hidden=true;$("statistics").replaceChildren();$("review-list").replaceChildren()}})}
 $("login-form").addEventListener("submit",e=>{e.preventDefault();if(busy)return;const value=$("admin-key").value.trim();if(value.length<32||value.length>256)return;key=value;session++;$("admin-key").value="";$("login-status").textContent="Vérification…";touch();return health()});
 $("logout").addEventListener("click",()=>logout());$("health-button").addEventListener("click",health);$("refresh").addEventListener("click",()=>run(s=>load(s),listError));$("status-filter").addEventListener("change",()=>run(s=>load(s),listError));$("load-more").addEventListener("click",()=>run(s=>load(s,true),listError));
 for(const event of ["pointerdown","keydown"])document.addEventListener(event,touch,{passive:true});
 window.addEventListener("pagehide",()=>logout());
 controls();
})();

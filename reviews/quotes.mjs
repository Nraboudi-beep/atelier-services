function parseCatalogue(lines){
 if(typeof lines!=='string')return null;
 try{if(encodeURIComponent(lines).replace(/%[0-9A-F]{2}/g,'x').length>6000)return null}catch{return null}
 const rows=lines.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
 if(rows.length>80)return null;
 const names=new Set(),items=[];
 for(const row of rows){
  const parts=row.split(';').map(x=>x.trim());
  if(parts.length!==2||!parts[0]||parts[0].length>100||/[\u0000-\u001f\u007f]/.test(parts[0]))return null;
  const name=parts[0],key=name.toLocaleLowerCase('fr-FR');
  if(names.has(key))return null;
  names.add(key);
  let value=parts[1].toLocaleLowerCase('fr-FR').replace(/\s*€$/,'').trim(),mode='fixed',price=null;
  if(value==='sur devis'||value==='devis'){mode='quote'}
  else{
   if(/^(?:à|a) partir de\s+/.test(value)){mode='from';value=value.replace(/^(?:à|a) partir de\s+/,'')}
   if(!/^\d{1,6}(?:[.,]\d{1,2})?$/.test(value))return null;
   price=Math.round(Number(value.replace(',','.'))*100);
   if(!Number.isSafeInteger(price)||price<0||price>100000000)return null;
  }
  items.push({id:String(items.length+1),name,mode,price});
 }
 return items;
}

function validTripSettings(cfg){
 return !!cfg&&typeof cfg.origin==='string'&&cfg.origin.trim().length>=8&&cfg.origin.length<=160&&Number.isSafeInteger(cfg.rate)&&cfg.rate>0&&cfg.rate<=100000000&&['one','both'].includes(cfg.way);
}

function chooseItems(items,ids){
 if(!Array.isArray(ids)||ids.length===0||ids.length>20||ids.some(x=>typeof x!=='string')||new Set(ids).size!==ids.length)return null;
 const selected=ids.map(id=>items.find(x=>x.id===id));
 return selected.every(Boolean)?selected:null;
}

function calculateQuote(items,cfg,going,returning=0){
 if(!validTripSettings(cfg)||!Array.isArray(items)||!items.length||!Number.isFinite(going)||going<0||going>1500000||!Number.isFinite(returning)||returning<0||returning>1500000||(cfg.way==='one'&&returning!==0))throw Error('Trajet invalide');
 const meters=Math.round(going+(cfg.way==='both'?returning:0));
 const travel=Math.round(meters*cfg.rate/1000);
 const subtotal=items.reduce((sum,x)=>sum+(x.price??0),0);
 return {items,meters,going:Math.round(going),returning:Math.round(returning),rate:cfg.rate,way:cfg.way,travel,subtotal,total:subtotal+travel,hasQuote:items.some(x=>x.mode==='quote'),hasMinimum:items.some(x=>x.mode==='from')};
}

function normalizedAddress(s){return s.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]/g,'')}

async function ignRequest(path,args,fetcher=fetch){
 const res=await fetcher('https://data.geopf.fr/'+path+'?'+new URLSearchParams(args),{signal:AbortSignal.timeout(14000),referrerPolicy:'no-referrer',credentials:'omit'});
 if(!res.ok)throw Error('IGN indisponible');return res.json();
}

async function quotePoint(address,fetcher=fetch){
 const data=await ignRequest('geocodage/search',{q:address,index:'address',limit:'1'},fetcher);
 const f=data.features?.[0],p=f?.properties,xy=f?.geometry?.coordinates;
 if(p?.type!=='housenumber'||!(p.score>=.65)||typeof p.label!=='string'||!p.housenumber||!p.postcode||!p.city||!Array.isArray(xy)||xy.length!==2||!xy.every(Number.isFinite)||Math.abs(xy[0])>180||Math.abs(xy[1])>90)throw Error('Adresse introuvable');
 return {xy,label:p.label};
}

async function quoteRoute(a,b,fetcher=fetch){
 const r=await ignRequest('navigation/itineraire',{resource:'bdtopo-osrm',start:a.join(','),end:b.join(','),profile:'car',optimization:'fastest',getSteps:'false',distanceUnit:'meter'},fetcher);
 if(!Number.isFinite(r.distance)||r.distance<0||r.distance>1500000||(r.distanceUnit&&r.distanceUnit!=='meter'))throw Error('Trajet indisponible');
 return r.distance;
}

async function handlePublicQuote(request,env,url,{response,readJson,hash,host},fetcher=fetch){
 const fail=(status,error)=>response(status,{error});
 if(url.hostname!==host||url.protocol!=='https:')return fail(404,'Route indisponible.');
 const isCatalog=url.pathname==='/api/avis/catalogue',isQuote=url.pathname==='/api/avis/devis';
 if(!isCatalog&&!isQuote)return fail(404,'Route inconnue.');
 if(isCatalog&&request.method!=='GET'||isQuote&&request.method!=='POST')return fail(405,'Méthode refusée.');
 if(isQuote&&request.headers.get('Origin')!==url.origin)return fail(403,'Origine refusée.');
 const db=env.REVIEWS_DB,secret=env.RS_ADMIN_KEY;
 if(!db||typeof secret!=='string'||secret.trim().length<32||secret.length>128||secret===env.REVIEWS_ADMIN_TOKEN)return fail(503,'Catalogue indisponible.');
 const q=(sql,...args)=>db.prepare(sql).bind(...args);
 const [catalog,setting]=await Promise.all([q("SELECT data,rev FROM rs_records WHERE id=? AND kind=?",'catalogue','catalogue').first(),q("SELECT data,rev FROM rs_records WHERE id=? AND kind=?",'settings','settings').first()]);
 const items=parseCatalogue(catalog?JSON.parse(catalog.data).lines:'');
 const cfg=setting?JSON.parse(setting.data):null;
 if(!items)return fail(503,'Catalogue temporairement indisponible.');
 const ready=!!items.length&&validTripSettings(cfg);
 if(isCatalog)return response(200,{items,revision:catalog?.rev||0,ready,reason:!items.length?'Tarifs du catalogue à renseigner.':!validTripSettings(cfg)?'Réglages de déplacement à renseigner.':''});
 if(!ready)return fail(503,'Le catalogue ou le tarif de déplacement doit être configuré.');
 const d=await readJson(request);
 if(!d||d.revision!==catalog.rev)return fail(409,'Catalogue actualisé. Fermez puis rouvrez le formulaire.');
 const selected=chooseItems(items,d.ids);
 if(!selected||typeof d.address!=='string'||d.address.trim().length<8||d.address.length>160||/[\u0000-\u001f\u007f]/.test(d.address))return fail(400,'Sélectionnez vos prestations et une adresse complète.');
 const now=Math.floor(Date.now()/1000),hour=Math.floor(now/3600),ip=request.headers.get('CF-Connecting-IP')||'unknown';
 const bucket=await hash(secret+':public-quote:'+hour+':'+ip);
 const limit=await q("INSERT INTO review_limits(bucket,hits,expires_at) VALUES (?,1,?) ON CONFLICT(bucket) DO UPDATE SET hits=hits+1 WHERE hits<10",bucket,(hour+2)*3600).run();
 if(!limit.success)return fail(503,'Calcul temporairement indisponible.');
 if(limit.meta.changes!==1)return fail(429,'Limite de calcul atteinte. Réessayez plus tard.');
 try{
  const [a,b]=await Promise.all([quotePoint(cfg.origin.trim(),fetcher),quotePoint(d.address.trim(),fetcher)]);
  if(normalizedAddress(b.label)!==normalizedAddress(d.address))return fail(409,'Adresse différente du résultat IGN. Sélectionnez de nouveau le lieu.');
  const going=await quoteRoute(a.xy,b.xy,fetcher),returning=cfg.way==='both'?await quoteRoute(b.xy,a.xy,fetcher):0;
  return response(200,{...calculateQuote(selected,cfg,going,returning),address:b.label});
 }catch{return fail(503,'Trajet non calculé. Vérifiez le lieu ou réessayez plus tard. Aucun montant de déplacement retenu.')}
}

export {parseCatalogue,validTripSettings,chooseItems,calculateQuote,handlePublicQuote};

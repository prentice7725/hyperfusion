import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {repoRoot,repoKey,stateHome,readJson,writeJson} from './platform.mjs';
import {redactText} from './redaction.mjs';

// A small per-repository memory: lessons, decisions, errors and preferences the lead wants to keep across tasks.
// Text is masked (personal data, secrets) before it is stored. Recall ranks by word overlap, fading with age.
export const TYPES=['lesson','decision','error','preference'];
export const MAX_TEXT=600,HALF_LIFE_DAYS=90,DUPLICATE=0.8;
const fail=(code,message)=>Object.assign(Error(message),{code});

const fileOf=(root,env)=>path.join(stateHome(env),'memory',`${repoKey(root)}.json`);
const load=file=>fs.existsSync(file)?readJson(file):{version:1,items:[]};
export const tokens=text=>new Set(String(text).toLowerCase().normalize('NFKC').split(/[^\p{L}\p{N}_]+/u).filter(t=>t.length>1));
export function similarity(a,b) {
 const x=tokens(a),y=tokens(b);
 if(!x.size||!y.size)return 0;
 let both=0;for(const t of x)if(y.has(t))both++;
 return both/(x.size+y.size-both);
}

export function remember(repoDir,{type,text,files=[]},{env=process.env,now=Date.now()}={}) {
 if(!TYPES.includes(type))throw fail('MEMORY',`type must be one of ${TYPES.join(', ')}`);
 if(typeof text!=='string'||!text.trim())throw fail('MEMORY','text is required');
 const counts={},clean=redactText(text.trim(),counts).slice(0,MAX_TEXT);
 const root=repoRoot(repoDir),file=fileOf(root,env),store=load(file);
 const at=new Date(now).toISOString();
 const same=store.items.find(i=>i.type===type&&similarity(i.text,clean)>=DUPLICATE);
 if(same){same.at=at;same.text=clean;same.files=[...new Set([...(same.files??[]),...files])];writeJson(file,store);return {id:same.id,updated:true};}
 const id=crypto.randomBytes(4).toString('hex');
 store.items.push({id,type,text:clean,files,at});
 writeJson(file,store);
 return {id,updated:false,masked:Object.values(counts).reduce((a,b)=>a+b,0)};
}

export function recall(repoDir,query,{limit=5,env=process.env,now=Date.now()}={}) {
 const root=repoRoot(repoDir),store=load(fileOf(root,env));
 return store.items.map(i=>{
  const age=(now-Date.parse(i.at))/86400000;
  const fileHit=(i.files??[]).some(f=>String(query).includes(f))?0.2:0;
  return {...i,score:+((similarity(i.text,query)+fileHit)*Math.pow(0.5,Math.max(0,age)/HALF_LIFE_DAYS)).toFixed(3)};
 }).filter(i=>i.score>0).sort((a,b)=>b.score-a.score).slice(0,limit);
}

export const list=(repoDir,{env=process.env}={})=>load(fileOf(repoRoot(repoDir),env)).items;

export function forget(repoDir,id,{env=process.env}={}) {
 const root=repoRoot(repoDir),file=fileOf(root,env),store=load(file);
 const before=store.items.length;
 store.items=store.items.filter(i=>i.id!==id);
 if(store.items.length===before)throw fail('MEMORY',`no memory ${id}`);
 writeJson(file,store);
 return {forgotten:id};
}

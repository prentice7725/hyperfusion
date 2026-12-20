import fs from 'node:fs';
import path from 'node:path';
import {stateHome,readJson,writeJson} from './platform.mjs';

// Built-in workers. One CLI can serve several workers that differ only in model and effort.
// fableOnly: Opus may work only when the lead is above it (Claude Fable). explicitOnly: never picked automatically.
export const MEMBERS={
 terra:{cli:'codex',vendor:'openai',model:'gpt-6.1-terra',effort:'medium'},
 grok:{cli:'grok',vendor:'xai',model:null,effort:'medium'},
 sonnet:{cli:'claude',vendor:'anthropic',model:'claude-sonnet-5-5',effort:'medium'},
 luna:{cli:'codex',vendor:'openai',model:'gpt-6-luna',effort:'xhigh'},
 haiku:{cli:'claude',vendor:'anthropic',model:'claude-haiku-5-5',effort:'max'},
 opus:{cli:'claude',vendor:'anthropic',model:'claude-opus-5-5',effort:'high',fableOnly:true},
 sol:{cli:'codex',vendor:'openai',model:'gpt-6.2-sol',effort:'medium',explicitOnly:true}
};
export const DEFAULT_ORDER=['terra','grok','sonnet','luna','haiku','opus','sol'];
export const CLIS={codex:{env:'HF_CODEX_BIN',binary:'codex'},grok:{env:'HF_GROK_BIN',binary:'grok'},claude:{env:'HF_CLAUDE_BIN',binary:'claude'}};
export const AUTH_PREFIXES={openai:['OPENAI_','CODEX_'],xai:['XAI_','GROK_'],anthropic:['ANTHROPIC_','CLAUDE_']};
export const DEFAULT_LEAD='claude-opus-5-5';
export const cliBinary=(cli,env=process.env)=>env[CLIS[cli].env]||CLIS[cli].binary;

const TOP_KEYS=['version','generated_at','note','members','reviewers','interview','lead','order'];
const MEMBER_KEYS=['enabled','model','reasoning_effort','note','seats','min_interval_s','until'];
const DATE=/^\d{4}-\d{2}-\d{2}$/;
const fail=(code,message)=>Object.assign(Error(message),{code});
export const dateKey=(d=new Date())=>new Date(d).toISOString().slice(0,10);

// HF_TEAM_FILE=off disables the team file (tests and one-off runs).
export function teamFilePath(env=process.env) {
 if(env.HF_TEAM_FILE==='off')return null;
 return env.HF_TEAM_FILE||path.join(stateHome(env),'team.json');
}

// Reads the version-1 file that older releases wrote. Keys this release no longer uses (seats, reviewers, interview) survive a rewrite.
export function validateTeam(v,where='team file') {
 if(!v||typeof v!=='object'||Array.isArray(v))throw fail('TEAM_FILE',`${where} must be a JSON object`);
 const extra=Object.keys(v).filter(k=>!TOP_KEYS.includes(k));
 if(extra.length)throw fail('TEAM_FILE',`${where} has unknown keys ${extra.join(', ')}`);
 if(!v.members||typeof v.members!=='object'||Array.isArray(v.members))throw fail('TEAM_FILE',`${where} needs a members object`);
 for(const [name,m] of Object.entries(v.members)){
  if(!m||typeof m!=='object')throw fail('TEAM_FILE',`members.${name} must be an object`);
  const bad=Object.keys(m).filter(k=>!MEMBER_KEYS.includes(k));
  if(bad.length)throw fail('TEAM_FILE',`members.${name} has unknown keys ${bad.join(', ')}`);
  if(m.enabled!==undefined&&typeof m.enabled!=='boolean')throw fail('TEAM_FILE',`members.${name}.enabled must be true or false`);
  if(m.until!==undefined&&!DATE.test(m.until))throw fail('TEAM_FILE',`members.${name}.until must be YYYY-MM-DD`);
 }
 if(v.lead!==undefined&&(typeof v.lead!=='string'||!v.lead))throw fail('TEAM_FILE','lead must be a model id');
 if(v.order!==undefined&&(!Array.isArray(v.order)||v.order.some(n=>!Object.hasOwn(MEMBERS,n))))throw fail('TEAM_FILE',`order may name only ${Object.keys(MEMBERS).join(', ')}`);
 return v;
}

export function loadTeam(file=teamFilePath()) {
 if(!file||!fs.existsSync(file))return null;
 let v;try{v=readJson(file);}catch(e){throw fail('TEAM_FILE',`${file} is not valid JSON (${e.message})`);}
 return validateTeam(v,file);
}

// Lead swap: the --lead flag, then HF_LEAD_MODEL, then the team file, then Opus.
export const leadModel=({flag,team,env=process.env}={})=>flag||env.HF_LEAD_MODEL||team?.lead||DEFAULT_LEAD;
const isFable=model=>/^claude-fable/.test(model);

// Every worker, with whether it can be used and why not. Order: the team file's order, then the default order.
export function roster({team=null,lead=DEFAULT_LEAD,now=new Date()}={}) {
 const order=[...new Set([...(team?.order??[]),...DEFAULT_ORDER])];
 const today=dateKey(now);
 return order.map(name=>{
  const base=MEMBERS[name],own=team?.members?.[name]??{};
  const model=own.model??base.model,effort=own.reasoning_effort??base.effort;
  let reason=null;
  if(team&&!team.members?.[name])reason='not in the team file';
  else if(own.enabled===false)reason='disabled in the team file';
  else if(own.until&&own.until<today)reason=`until ${own.until} has passed`;
  else if(model&&model===lead)reason='this is the lead model';
  else if(base.fableOnly&&!isFable(lead))reason='works only under a Fable lead';
  return {name,cli:base.cli,vendor:base.vendor,model,effort,available:!reason,auto:!reason&&!base.explicitOnly,
   ...(reason?{reason}:{}),...(own.until?{until:own.until}:{})};
 });
}

// The worker for a run: the named one if it is available, otherwise the first automatic one not excluded.
export function pickWorker({team=null,lead=DEFAULT_LEAD,worker=null,exclude=[],now=new Date()}={}) {
 const list=roster({team,lead,now});
 if(worker){
  const m=list.find(w=>w.name===worker);
  if(!m)throw fail('WORKER_UNKNOWN',`unknown worker ${worker}; choose from ${Object.keys(MEMBERS).join(', ')}`);
  if(!m.available)throw fail('WORKER_UNAVAILABLE',`${worker}: ${m.reason}`);
  return m;
 }
 const m=list.find(w=>w.auto&&!exclude.includes(w.name));
 if(!m)throw fail('WORKER_UNAVAILABLE','no worker is available; check `hf.mjs team`');
 return m;
}

// Team changes. The lead runs these only when the user asked for the change.
export function updateTeam(change,{file=teamFilePath(),now=new Date()}={}) {
 if(!file)throw fail('TEAM_FILE','the team file is off (HF_TEAM_FILE=off)');
 const team=loadTeam(file)??{version:1,members:Object.fromEntries(DEFAULT_ORDER.map(n=>[n,{enabled:true}]))};
 if(change.member){
  const {name,enabled,until,model,effort,note}=change.member;
  if(!Object.hasOwn(MEMBERS,name))throw fail('WORKER_UNKNOWN',`unknown worker ${name}`);
  const m={...team.members[name]};
  if(enabled!==undefined)m.enabled=enabled;
  if(until!==undefined){if(until==='none')delete m.until;else m.until=until;}
  if(model!==undefined)m.model=model;
  if(effort!==undefined)m.reasoning_effort=effort;
  if(note!==undefined)m.note=note;
  team.members[name]=m;
 }
 if(change.lead!==undefined){if(change.lead==='default')delete team.lead;else team.lead=change.lead;}
 if(change.order!==undefined)team.order=change.order;
 team.generated_at=new Date(now).toISOString();
 validateTeam(team,'updated team file');
 writeJson(file,team);
 return team;
}

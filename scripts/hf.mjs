#!/usr/bin/env node
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {isMain,resolveExecutable} from './platform.mjs';
import {CLIS,cliBinary,loadTeam,leadModel,roster,teamFilePath,updateTeam} from './team.mjs';
import {run} from './run.mjs';
import {remember,recall,forget,list} from './memory.mjs';

const USAGE=`Usage:
  hf.mjs doctor
  hf.mjs team [--lead MODEL]
  hf.mjs team set NAME on|off [--until YYYY-MM-DD|none] [--model ID] [--effort LEVEL] [--note TEXT]
  hf.mjs team lead MODEL|default
  hf.mjs team order NAME,NAME,...
  hf.mjs run REPO BRIEF.json [--worker NAME] [--lead MODEL]
  hf.mjs run REPO --continue RUN --feedback FILE
  hf.mjs memory recall REPO QUERY [--limit N]
  hf.mjs memory remember REPO --type lesson|decision|error|preference --text TEXT [--files a,b]
  hf.mjs memory list REPO
  hf.mjs memory forget REPO ID`;

export function parseArgs(argv) {
 const pos=[],flags={};
 for(let i=0;i<argv.length;i++){
  const a=argv[i];
  if(a.startsWith('--')){const k=a.slice(2);const v=argv[i+1]!==undefined&&!argv[i+1].startsWith('--')?argv[++i]:true;flags[k]=v;}
  else pos.push(a);
 }
 return {pos,flags};
}
const fail=(code,message)=>Object.assign(Error(message),{code});
const line=(w,installed)=>`${w.name}: ${w.available?(w.auto?'ready':'ready (pick with --worker)'):'off, '+w.reason}${installed===false?', CLI not installed':''} [${w.cli} ${w.model??'default'} ${w.effort}${w.until?' until '+w.until:''}]`;
const readText=f=>{if(typeof f!=='string')throw fail('USAGE','a file path is required');return fs.readFileSync(f,'utf8');};

function doctor() {
 const clis=Object.keys(CLIS).map(cli=>{
  try{
   const bin=resolveExecutable(cli,cliBinary(cli));
   const r=spawnSync(bin.executable,[...bin.prefix_args,'--version'],{encoding:'utf8',timeout:15000,windowsHide:true});
   return {cli,found:true,version:(r.stdout||r.stderr||'').trim().split('\n')[0].slice(0,80)||null};
  }catch(e){return {cli,found:false,reason:e.message};}
 });
 const team=loadTeam(),lead=leadModel({team});
 const found=new Set(clis.filter(c=>c.found).map(c=>c.cli));
 return {lead,team_file:teamFilePath(),clis,workers:roster({team,lead}).map(w=>line(w,found.has(w.cli)))};
}

export async function main(argv) {
 const [cmd,...rest]=argv;
 const {pos,flags}=parseArgs(rest);
 if(cmd==='doctor')return doctor();
 if(cmd==='team'){
  const [sub,a]=pos;
  if(!sub){const team=loadTeam(),lead=leadModel({flag:flags.lead,team});return {lead,team_file:teamFilePath(),workers:roster({team,lead}).map(w=>line(w))};}
  if(sub==='set'){
   const state=pos[2];
   if(!a||(state&&!['on','off'].includes(state)))throw fail('USAGE',USAGE);
   const v=k=>typeof flags[k]==='string'?flags[k]:undefined;
   updateTeam({member:{name:a,enabled:state?state==='on':undefined,until:v('until'),model:v('model'),effort:v('effort'),note:v('note')}});
   return main(['team']);
  }
  if(sub==='lead'&&a){updateTeam({lead:a});return main(['team']);}
  if(sub==='order'&&a){updateTeam({order:a.split(',').map(s=>s.trim()).filter(Boolean)});return main(['team']);}
  throw fail('USAGE',USAGE);
 }
 if(cmd==='run'){
  const [repo,briefFile]=pos;
  if(!repo)throw fail('USAGE',USAGE);
  if(flags.continue)return run(repo,{continueRun:flags.continue,feedback:readText(flags.feedback),lead:flags.lead});
  if(!briefFile)throw fail('USAGE',USAGE);
  let brief;try{brief=JSON.parse(readText(briefFile));}catch(e){throw fail('BRIEF',`cannot read the brief: ${e.message}`);}
  return run(repo,{brief,worker:typeof flags.worker==='string'?flags.worker:null,lead:flags.lead});
 }
 if(cmd==='memory'){
  const [sub,repo,...words]=pos;
  if(!repo)throw fail('USAGE',USAGE);
  if(sub==='recall')return recall(repo,words.join(' '),{limit:Number(flags.limit)||5});
  if(sub==='remember')return remember(repo,{type:flags.type,text:flags.text,files:typeof flags.files==='string'?flags.files.split(','):[]});
  if(sub==='list')return list(repo);
  if(sub==='forget'&&words[0])return forget(repo,words[0]);
  throw fail('USAGE',USAGE);
 }
 throw fail('USAGE',USAGE);
}

if(isMain(import.meta.url)){
 try{console.log(JSON.stringify(await main(process.argv.slice(2)),null,1));}
 catch(e){console.log(JSON.stringify({error:e.code??'ERROR',message:e.message,...(e.acceptance?{acceptance:e.acceptance}:{})},null,1));process.exitCode=1;}
}

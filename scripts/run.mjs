import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {git,repoRoot,repoKey,stateHome,sha256,readJson,writeJson} from './platform.mjs';
import {loadTeam,leadModel,pickWorker} from './team.mjs';
import {command,parse,runWorker,workerEnv,limitHit} from './workers.mjs';
import {redactText} from './redaction.mjs';

// One task, D style: the worker does the whole task alone, the runner checks it, the lead reviews the diff once.
// A task gets at most two rounds: the first run and one send-back. After that the lead takes over.
export const DEFAULT_MINUTES=15,MAX_MINUTES=60,MAX_ROUNDS=2;
const RUNNER=fileURLToPath(new URL('./acceptance-runner.mjs',import.meta.url));
const fail=(code,message,extra={})=>Object.assign(Error(message),{code,...extra});
const clip=(s,n)=>{s=String(s??'').trim();return s.length>n?s.slice(0,n)+' …':s;};
const safeRel=p=>typeof p==='string'&&p&&!path.isAbsolute(p)&&!p.split(/[\\/]/).includes('..');

export function validateBrief(b) {
 if(!b||typeof b!=='object'||Array.isArray(b))throw fail('BRIEF','the brief must be a JSON object');
 const extra=Object.keys(b).filter(k=>!['task','acceptance','protect','scope','minutes','baseline_green','worker'].includes(k));
 if(extra.length)throw fail('BRIEF',`unknown brief keys ${extra.join(', ')}`);
 if(typeof b.task!=='string'||!b.task.trim()||b.task.length>20000)throw fail('BRIEF','task must be a non-empty string of at most 20000 characters');
 if(!Array.isArray(b.acceptance)||!b.acceptance.length||b.acceptance.some(c=>typeof c!=='string'||!c.trim()))throw fail('BRIEF','acceptance must list at least one shell command');
 for(const k of ['protect','scope'])if(b[k]!==undefined&&(!Array.isArray(b[k])||!b[k].every(safeRel)))throw fail('BRIEF',`${k} must list repository-relative paths`);
 if(b.minutes!==undefined&&!(Number.isFinite(b.minutes)&&b.minutes>0&&b.minutes<=MAX_MINUTES))throw fail('BRIEF',`minutes must be between 1 and ${MAX_MINUTES}`);
 if(b.baseline_green!==undefined&&(typeof b.baseline_green!=='string'||!b.baseline_green.trim()))throw fail('BRIEF','baseline_green must give the reason the commands already pass');
 return b;
}

// Acceptance commands run in a separate supervised process with the filtered environment (no lead secrets).
export function acceptance(root,commands,{timeoutMs=10*60000,env=process.env}={}) {
 const r=spawnSync(process.execPath,[RUNNER],{input:JSON.stringify({root,commands,options:{timeout_ms:timeoutMs}}),encoding:'utf8',
  env:workerEnv(null,env),windowsHide:true,maxBuffer:256*1024*1024});
 if(r.status!==0)throw fail('ACCEPTANCE_RUNNER',clip(r.stderr||r.error?.message||'acceptance runner failed',300));
 return JSON.parse(r.stdout).map(x=>({command:x.command,status:x.status,...(x.code?{code:x.code}:{}),quiescent:x.quiescence?.quiescent!==false,
  ...(x.status==='pass'?{}:{tail:clip(x.output_failure_excerpt?`${x.output_failure_excerpt}\n…\n${x.output_tail.slice(-1500)}`:x.output_tail.slice(-2500),3000)})}));
}

// The whole working tree (tracked and untracked, minus ignored files) as a tree object, through a private index.
// The user's own index and working tree are never touched.
export function snapshot(root,indexFile) {
 const env={GIT_INDEX_FILE:indexFile};
 if(!fs.existsSync(indexFile))try{git(root,['read-tree','HEAD'],{env});}catch{/* no commits yet */}
 git(root,['add','-A','--','.'],{env});
 return git(root,['write-tree'],{env}).trim();
}

const hashes=(root,files=[])=>Object.fromEntries(files.map(f=>{const p=path.join(root,f);return [f,fs.existsSync(p)?sha256(fs.readFileSync(p)):'missing'];}));
function globRe(g) {
 g=g.replaceAll('\\','/').replace(/\/$/,'');
 if(!/[*?]/.test(g))return new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g,'\\$&')}(?:/.*)?$`);
 let re='';
 for(let i=0;i<g.length;i++){
  const c=g[i];
  if(c==='*'&&g[i+1]==='*'){re+=g[i+2]==='/'?'(?:.*/)?':'.*';i+=g[i+2]==='/'?2:1;}
  else if(c==='*')re+='[^/]*';else if(c==='?')re+='[^/]';else re+=c.replace(/[.+^${}()|[\]\\]/g,'\\$&');
 }
 return new RegExp(`^${re}$`);
}
export const inScope=(file,scope)=>!scope?.length||scope.some(g=>globRe(g).test(file));

export function buildPrompt({brief,round,feedback,resumed}) {
 const rules=[
  'Work alone until the task is done. Edit files in place.',
  'Do not commit, stage, push, stash, reset, switch branches or delete branches. Leave every change in the working tree.',
  ...(brief.protect?.length?[`Never modify these files: ${brief.protect.join(', ')}.`]:[]),
  ...(brief.scope?.length?[`Change only files under: ${brief.scope.join(', ')}.`]:[]),
  'Run the acceptance commands and the tests closest to your change. Do not run the whole test suite.',
  `You have about ${brief.minutes??DEFAULT_MINUTES} minutes.`,
  'Finish with a short plain-text summary: what you changed, what you ran and its result, and anything left undone.'
 ];
 const task=`## Task\n${brief.task.trim()}\n\n## Acceptance (must pass when you finish)\n${brief.acceptance.map(c=>`- \`${c}\``).join('\n')}\n\n## Rules\n${rules.map(r=>`- ${r}`).join('\n')}`;
 if(round===1)return task;
 const back=`## Lead review: changes needed\n${feedback.trim()}\n\nYour earlier changes are still in the working tree. Fix the points above, rerun the acceptance commands and summarize again.`;
 return resumed?`${back}\n\n## Rules\n${rules.map(r=>`- ${r}`).join('\n')}`:`${task}\n\n${back}`;
}

const runsDir=(root,env)=>path.join(stateHome(env),'runs',repoKey(root));
const newId=now=>`${new Date(now).toISOString().replace(/[-:]/g,'').replace('T','-').slice(0,15)}-${crypto.randomBytes(2).toString('hex')}`;

// run(repo, {brief}) starts a task; run(repo, {continueRun, feedback}) sends the last round back once.
export async function run(repoDir,{brief,worker=null,lead=null,continueRun=null,feedback=null,env=process.env,now=Date.now()}={}) {
 const started=Date.now();
 const root=repoRoot(repoDir),team=loadTeam(),leadId=leadModel({flag:lead,team,env});
 let round=1,prev=null,baseTree,protectHashes,red=null;
 if(continueRun){
  const prevFile=path.join(runsDir(root,env),String(continueRun).replace(/[^\w-]/g,''),'record.json');
  if(!fs.existsSync(prevFile))throw fail('RUN_UNKNOWN',`no run ${continueRun} for this repository`);
  prev=readJson(prevFile);
  if(prev.round>=MAX_ROUNDS)throw fail('ROUND_LIMIT','this task was already sent back once; take it over yourself');
  if(typeof feedback!=='string'||!feedback.trim())throw fail('FEEDBACK','a send-back needs feedback text');
  round=prev.round+1;brief=prev.brief;baseTree=prev.base_tree;protectHashes=prev.protect_hashes;worker=prev.worker;
 } else {
  validateBrief(brief);
  worker=worker??brief.worker??null;
  if(!brief.baseline_green){
   red=acceptance(root,brief.acceptance,{env});
   if(red.some(r=>!r.quiescent||r.status==='not_run'))throw fail('ACCEPTANCE_UNSUPERVISED','the acceptance commands could not be run under supervision',{acceptance:red});
   if(red.every(r=>r.status==='pass'))throw fail('ACCEPTANCE_ALREADY_GREEN','the acceptance commands already pass before any change; write a failing test first, or give baseline_green with the reason');
  }
  protectHashes=hashes(root,brief.protect);
 }
 const id=newId(now),dir=path.join(runsDir(root,env),id);
 fs.mkdirSync(dir,{recursive:true});
 const index=path.join(dir,'index');
 if(!baseTree)baseTree=snapshot(root,index);
 else fs.rmSync(index,{force:true});
 // What this round starts from. After a send-back it already holds the earlier round's changes.
 const startTree=prev?snapshot(root,index):baseTree;

 // Masking applies to everything sent to an outside worker: the task and the lead's feedback.
 const counts={};
 const masked={...brief,task:redactText(brief.task,counts)};
 const maskedFeedback=feedback?redactText(feedback,counts):null;
 const timeoutMs=Math.round((brief.minutes??DEFAULT_MINUTES)*60000);
 const tried=[];
 let w,turn,result;
 for(;;){
  try{w=pickWorker({team,lead:leadId,worker:worker??null,exclude:tried.map(t=>t.worker)});}
  catch(e){if(tried.length)e.message+=`; tried ${tried.map(t=>`${t.worker} (${t.reason})`).join(', ')}`;throw e;}
  const session=prev&&prev.worker===w.name?prev.session:null;
  const prompt=buildPrompt({brief:masked,round,feedback:maskedFeedback,resumed:!!session});
  const promptFile=path.join(dir,'prompt.md');
  fs.writeFileSync(promptFile,prompt);
  let cmd;
  try{cmd=command(w,{repo:root,prompt,promptFile,session,acceptance:brief.acceptance,env});}
  catch(e){if(round===1&&!worker&&e.code==='WORKER_UNAVAILABLE'){tried.push({worker:w.name,reason:e.message});continue;}throw e;}
  turn=await runWorker({bin:cmd.bin,args:cmd.args,stdin:cmd.stdin,cwd:root,env:workerEnv(w.vendor,env),timeoutMs});
  fs.writeFileSync(path.join(dir,`${w.name}.stdout.txt`),turn.stdout);
  fs.writeFileSync(path.join(dir,`${w.name}.stderr.txt`),turn.stderr);
  result=parse(w.cli,turn.stdout);
  if(result.ok&&!result.session)result.session=cmd.session;
  const limit=!result.ok?limitHit(`${turn.stderr}\n${result.message}`):null;
  const untouched=snapshot(root,path.join(dir,'probe-index'))===baseTree;
  fs.rmSync(path.join(dir,'probe-index'),{force:true});
  // A worker that hit its limit or never started, and changed nothing, hands the round to the next worker (first round, automatic pick only).
  if(round===1&&!worker&&turn.quiescent&&untouched&&(limit||turn.error)){tried.push({worker:w.name,reason:limit??turn.error});continue;}
  if(limit)result={...result,code:'WORKER_LIMIT',message:limit};
  break;
 }

 const afterTree=turn.quiescent?snapshot(root,index):null;
 const after=hashes(root,brief.protect);
 const protectedChanged=Object.keys(protectHashes).filter(f=>protectHashes[f]!==after[f]);
 let checks=[];
 if(turn.quiescent&&!protectedChanged.length)checks=acceptance(root,brief.acceptance,{env});
 const files=afterTree?git(root,['diff','--name-status','--no-renames',baseTree,afterTree]).trim().split('\n').filter(Boolean).map(l=>l.replace(/\t/,' ')):[];
 const outOfScope=files.map(l=>l.slice(2)).filter(f=>!inScope(f,brief.scope));
 if(afterTree)fs.writeFileSync(path.join(dir,'diff.patch'),git(root,['diff','--no-renames',baseTree,afterTree]));
 const stat=afterTree?git(root,['diff','--shortstat',baseTree,afterTree]).trim():'';

 let reason=null;
 if(!turn.quiescent)reason='WORKER_NOT_QUIESCENT';
 else if(protectedChanged.length)reason='PROTECTED_TEST_MODIFIED';
 // A worker that did not finish never passes, even with green acceptance: the brief or the feedback may be half done.
 else if(turn.timedOut)reason='WORKER_TIMEOUT';
 else if(!result.ok)reason=result.code??'WORKER_ERROR';
 else if(checks.some(c=>c.status!=='pass'))reason='ACCEPTANCE_FAILED';
 else if(!files.length||afterTree===startTree)reason='NO_CHANGES';
 const status=reason?'FAIL':'PASS';
 const minutes=+((Date.now()-started)/60000).toFixed(1);
 const next=status==='PASS'
  ?`Review the diff once (git diff, or the patch). If it needs changes, ${round<MAX_ROUNDS?'send it back once: hf.mjs run REPO --continue RUN --feedback FILE.':'make them yourself: the send-back is used up.'}`
  :round<MAX_ROUNDS?'Send it back once (hf.mjs run REPO --continue RUN --feedback FILE), start over with another worker (--worker), or take it over yourself.'
  :'Two rounds are used up: take the task over yourself.';
 const record={run:id,round,parent:prev?.run??null,worker:w.name,model:w.model,lead:leadId,status,reason,minutes,
  worker_minutes:+(turn.ms/60000).toFixed(1),timed_out:turn.timedOut,session:result.session??null,base_tree:baseTree,after_tree:afterTree,
  brief,protect_hashes:protectHashes,red_first:red,acceptance:checks,files,out_of_scope:outOfScope,protected_changed:protectedChanged,
  worker_error:result.ok?null:{code:result.code,message:result.message},worker_usage:result.usage??null,quiescence:turn.quiescence,
  masked:Object.values(counts).reduce((a,b)=>a+b,0),tried,at:new Date(now).toISOString()};
 writeJson(path.join(dir,'record.json'),record);
 const failed=checks.find(c=>c.status!=='pass');
 return {run:id,round,worker:w.name,status,...(reason?{reason}:{}),minutes,
  acceptance:checks.map(c=>({command:c.command,status:c.status})),...(failed?.tail?{failure:failed.tail}:{}),
  files,...(outOfScope.length?{out_of_scope:outOfScope}:{}),...(protectedChanged.length?{protected_changed:protectedChanged}:{}),
  ...(record.worker_error?{worker_error:record.worker_error}:{}),stat,patch:afterTree?path.join(dir,'diff.patch'):null,
  worker_summary:clip(result.text,1500),...(record.masked?{masked:record.masked}:{}),...(tried.length?{tried}:{}),next};
}

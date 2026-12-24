import crypto from 'node:crypto';
import {spawn} from 'node:child_process';
import {resolveExecutable,killTree,isWin} from './platform.mjs';
import {watchProcessTree} from './process-proof.mjs';
import {checkBashRule,denyRules} from './bash-policy.mjs';
import {AUTH_PREFIXES,cliBinary} from './team.mjs';

// Usage or rate limits. Only the CLI's own error output is checked, never the code the worker wrote.
export const LIMIT_TEXT=/usage[ _-]?limit|rate[ _-]?limit(?:ed|[ _-]?(?:reached|exceeded|error))|insufficient[ _-]?quota|exceeded (?:your|the) (?:current )?quota|quota (?:exceeded|exhausted)|resource[ _-]?exhausted|too many requests|out of credits|credit balance is too low/i;
export const limitHit=text=>String(text??'').split(/\r?\n/).find(l=>LIMIT_TEXT.test(l))?.trim().slice(0,200)??null;

// The worker's environment: what programs need to run plus that vendor's own credentials.
// The lead's shell may hold GITHUB_TOKEN, cloud keys or database URLs; a worker with a shell would read them.
// HF_ENV_PASS names extra variables to pass (comma separated).
const BASE=new Set(['PATH','PATHEXT','SYSTEMROOT','WINDIR','COMSPEC','HOME','USERPROFILE','HOMEDRIVE','HOMEPATH','APPDATA','LOCALAPPDATA',
 'PROGRAMDATA','PROGRAMFILES','PROGRAMFILES(X86)','PROGRAMW6432','COMMONPROGRAMFILES','TEMP','TMP','TMPDIR','USER','USERNAME','LOGNAME','SHELL','PSMODULEPATH',
 'LANG','LANGUAGE','TERM','COLORTERM','TZ','NO_COLOR','NODE_EXTRA_CA_CERTS','SSL_CERT_FILE','SSL_CERT_DIR','REQUESTS_CA_BUNDLE','CURL_CA_BUNDLE',
 'HTTP_PROXY','HTTPS_PROXY','NO_PROXY','ALL_PROXY','XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_CACHE_HOME','XDG_STATE_HOME','XDG_RUNTIME_DIR']);
export function workerEnv(vendor,env=process.env) {
 const extra=new Set((env.HF_ENV_PASS??'').split(',').map(s=>s.trim().toUpperCase()).filter(Boolean));
 const prefixes=['LC_',...(AUTH_PREFIXES[vendor]??[])];
 const out={};
 for(const [key,value] of Object.entries(env)){
  const k=key.toUpperCase();
  if(value!==undefined&&(BASE.has(k)||extra.has(k)||prefixes.some(p=>k.startsWith(p))))out[key]=value;
 }
 out.PYTHONDONTWRITEBYTECODE='1';
 return out;
}

// Claude and Grok workers may run only verification-shaped shell commands (bash-policy.mjs) plus the brief's
// acceptance commands that fit those shapes. Codex runs its shell inside its own workspace-write sandbox.
const TEST_PREFIXES=['node --test','npm test','npm run test','pnpm test','yarn test','pytest','python -m pytest','go test','cargo test','git status','git diff','git log','git show'];
export function allowRules(style,commands=[]) {
 const sp=style==='claude'?' ':'';
 const fits=c=>{try{checkBashRule(`Bash(${c})`);return true;}catch{return false;}};
 return [...new Set([...TEST_PREFIXES.flatMap(p=>[`Bash(${p})`,`Bash(${p}${sp}*)`]),...commands.filter(fits).map(c=>`Bash(${c})`)])];
}

// Builds {bin, args, stdin, files} for one worker turn. `session` is the id to resume, or null for a new session.
export function command(worker,{repo,prompt,promptFile,session=null,acceptance=[],maxTurns=80,env=process.env}) {
 const bin=resolveExecutable(worker.name,cliBinary(worker.cli,env));
 if(worker.cli==='codex'){
  const sandbox=env.HF_CODEX_WINDOWS_SANDBOX?['-c',`windows.sandbox="${env.HF_CODEX_WINDOWS_SANDBOX}"`]:[];
  // `codex exec resume` itself rejects --sandbox and --cd, so every option goes before the subcommand.
  const args=['exec','--sandbox','workspace-write','--cd',repo,...(worker.model?['--model',worker.model]:[]),
   ...(worker.effort?['-c',`model_reasoning_effort="${worker.effort}"`]:[]),...sandbox,'--json',...(session?['resume',session]:[]),'-'];
  return {bin,args,stdin:prompt,session};
 }
 if(worker.cli==='grok'){
  const id=session??crypto.randomUUID();
  const args=['--prompt-file',promptFile,'--output-format','json','--cwd',repo,'--max-turns',String(maxTurns),
   ...(worker.model?['--model',worker.model]:[]),...(worker.effort?['--reasoning-effort',worker.effort]:[]),
   session?'--resume':'--session-id',id,'--allow','Edit(**)',...allowRules('grok',acceptance).flatMap(r=>['--allow',r]),...denyRules('grok').flatMap(r=>['--deny',r])];
  return {bin,args,stdin:null,session:id,promptFile};
 }
 const id=session??crypto.randomUUID();
 const args=['-p','--model',worker.model,...(worker.effort?['--effort',worker.effort]:[]),'--safe-mode','--output-format','json',
  '--permission-mode','dontAsk','--allowedTools',['Read','Glob','Grep','Edit','Write',...allowRules('claude',acceptance)].join(','),
  '--disallowedTools',['Agent','Task','Skill','WebFetch','WebSearch','mcp__*',...denyRules('claude')].join(','),
  '--max-turns',String(maxTurns),session?'--resume':'--session-id',id];
 return {bin,args,stdin:prompt,session:id};
}

const err=(code,message)=>({ok:false,code,message});
// Each parser returns {ok, session, text, usage} or {ok:false, code, message}.
export function parse(cli,stdout) {
 if(cli==='codex'){
  let session=null,text=null,usage=null,done=false;
  for(const line of String(stdout).split(/\r?\n/)){
   if(!line.trim())continue;
   let e;try{e=JSON.parse(line);}catch{continue;}
   if(e.type==='thread.started')session=e.thread_id??session;
   if(e.type==='item.completed'&&e.item?.type==='agent_message')text=e.item.text??text;
   if(e.type==='turn.completed'){done=true;usage=e.usage??null;}
   if(e.type==='turn.failed'||e.type==='error')return err('WORKER_ERROR',String(e.error?.message??e.message??'Codex reported an error').slice(0,300));
  }
  return done?{ok:true,session,text:text??'',usage}:err('WORKER_ERROR','Codex did not complete its turn');
 }
 let e;try{e=JSON.parse(String(stdout).trim());}catch{return err('WORKER_ERROR',`${cli} did not print a JSON result`);}
 if(cli==='grok'){
  if(!e||e.type==='error')return err('WORKER_ERROR',String(e?.message??'Grok returned an error').slice(0,300));
  if(e.stopReason!=='end_turn')return err('WORKER_ERROR',`Grok stopped without finishing: ${e.stopReason}`);
  return {ok:true,session:e.sessionId,text:e.text??'',usage:e.usage??null};
 }
 if(!e||e.type!=='result'||e.is_error||e.subtype!=='success')return err('WORKER_ERROR',`Claude returned ${e?.subtype??'no result'}${typeof e?.result==='string'?': '+e.result.slice(0,300):''}`);
 return {ok:true,session:e.session_id,text:e.result??'',usage:e.usage??null};
}

// Runs one worker turn under process-tree supervision. Exit alone is not completion: the tree must be gone too.
export async function runWorker({bin,args,stdin,cwd,env,timeoutMs}) {
 const started=Date.now(),monitor=watchProcessTree({reap:true});
 let stdout='',stderr='',timedOut=false,alive=false,timer;
 const child=spawn(bin.executable,[...bin.prefix_args,...args],{cwd,env,windowsHide:true,detached:!isWin,stdio:[stdin===null?'ignore':'pipe','pipe','pipe']});
 child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
 child.stdout.on('data',d=>{stdout+=d;});child.stderr.on('data',d=>{stderr=(stderr+d).slice(-200000);});
 const outcome=await new Promise(resolve=>{
  child.once('spawn',()=>{
   alive=true;monitor.start(child.pid);
   timer=setTimeout(()=>{timedOut=true;killTree(child,{force:true,alive});},timeoutMs);
   if(stdin!==null){child.stdin.on('error',()=>{});child.stdin.end(stdin);}
  });
  child.once('error',e=>resolve({exitCode:null,error:e.message,exited:!child.pid}));
  child.once('exit',code=>{alive=false;resolve({exitCode:code,error:null,exited:true});});
 });
 clearTimeout(timer);
 const quiescence=child.pid?await monitor.finish({exited:outcome.exited}):{quiescent:true,reason:'not started'};
 child.stdout.destroy();child.stderr.destroy();
 return {...outcome,timedOut,stdout,stderr,quiescent:quiescence.quiescent,quiescence,ms:Date.now()-started};
}

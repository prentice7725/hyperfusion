import path from 'node:path';
import crypto from 'node:crypto';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {isMain,isWin,killTree,assertCommandLine} from './platform.mjs';
import {read,immutable,atomic,repo,snapshot,hash,changeFingerprint} from './artifact.mjs';
import {assertLease} from './writer-lease.mjs';
import {result as validateResult,consultResult} from './contracts.mjs';
import {adapter} from './adapters/index.mjs';
import {notify} from './notify.mjs';
import {executionAllowed} from './review-plan.mjs';
import {controlPath,ensureControl,acquireLock} from './control-dir.mjs';
import {settledSlots} from './read-only-plan.mjs';
import {workerEnv} from './worker-env.mjs';
import {MEMBERS} from './member-registry.mjs';
import {sandboxFailureFile} from './codex-sandbox.mjs';
import {limitHit,limitFailureFile} from './provider-limit.mjs';
import {verifyExecute,verifyConsult} from './dispatch-verify.mjs';
import {assertBudget} from './budgets.mjs';
import {printError} from './cli.mjs';
import {maskTransport} from './redaction.mjs';
import {watchProcessTree,recheckSurvivors} from './process-proof.mjs';
import {recordCompletion,controllerDigest} from './reconciliation.mjs';
import {openMonitor} from './worker-monitor.mjs';
import {defaultTimeout,implementTimeout} from './round-timeout.mjs';
import {createStallWatch,stallFile} from './stall-watch.mjs';
import {attachObserverPane,herdrEnabled} from './herdr-observer.mjs';
import {acquirePacing,intervalMs,cliOf,assertNotSuspended,suspensionHit,recordSuspension,suspensionMessage} from './worker-pacing.mjs';

const STATE_CLI=fileURLToPath(new URL('./fusion-state.mjs',import.meta.url));
// 한도에 걸린 실행을 남긴다. 컨트롤러는 이 기록이 있는 CLI의 일꾼·리뷰어를 이 작업 동안 고르지 않는다.
const recordLimit=(dir,tag,executor,round,message)=>{
 try{immutable(path.join(dir,limitFailureFile(tag)),{executor,cli:MEMBERS[executor]?.binary??null,round,source:'bridge',message:String(message).slice(0,600),at:new Date().toISOString()});}catch{/* 이미 기록됨 */}
};

const timeoutFor=(root,state,executor,override,role='implement',briefMs)=>{
 // 일꾼별 timeout_ms 설정이 있으면 그 값, 없으면 구현 40분·리뷰와 상담 20분(round-timeout.mjs).
 // 구현 라운드는 리드가 brief에 적은 round_timeout_ms를 먼저 보고, 운영자 설정값은 그 상한이 된다.
 const configured=state.configuration?.executors?.[executor]?.timeout_ms;
 const t=override??(role==='implement'?implementTimeout(briefMs,configured):configured??defaultTimeout(role));
 if(!Number.isSafeInteger(t)||t<1)throw Error('Invalid timeout');
 const budget=assertBudget(root,state);
 return budget.remaining_wall_ms===null?t:Math.min(t,budget.remaining_wall_ms);
};
// 호출 간격(팀 파일 min_interval_s)과 작업 경과 시간 상한. 기다림은 일꾼 실행 제한 시간에는 넣지 않고 경과 시간 상한에는 넣는다.
const pacingFor=(root,state,executor)=>{
 const budget=assertBudget(root,state);
 return {interval:intervalMs(state.configuration,executor),deadline:budget.remaining_wall_ms===null?null:Date.now()+budget.remaining_wall_ms};
};

// 일꾼 프로세스 하나를 감독하며 실행한다. tag는 산출물 이름(launch-<tag>.json 등)에 붙는다.
// marker: 이 프로세스가 컨트롤러가 띄운 일꾼임을 리드 가드가 알아보게 하는 값(lease 토큰의 해시나 상담 ID).
// 호스트 훅을 끌 수 없는 환경(Codex 관리형 훅, agy)에서 일꾼이 리드용 가드에 막히지 않게 한다.
// stallWatch: 정지 관측의 기준 시간(minGapMs, firstSignalMs, stallMs)과 작업 트리 확인 간격(treeIntervalMs). 관측만 하고 일꾼을 끊지 않는다.
async function supervise(root,dir,tag,request,{timeoutMs,maxBytes,proveQuiescence=false,signal,monitorQuietMs=120000,monitorIntervalMs=1000,marker={},pacing={interval:0,deadline:null},stallWatch={}}) {
 if(!Number.isSafeInteger(monitorQuietMs)||monitorQuietMs<1||!Number.isSafeInteger(monitorIntervalMs)||monitorIntervalMs<1)throw Error('Invalid monitor interval');
 const started=Date.now();
 if(signal?.aborted)throw Object.assign(Error('Bridge interrupted before launch'),{code:'AUTOPILOT_INTERRUPTED'});
 const masked=maskTransport(request);
 request=masked.request;
 assertCommandLine(request.cli.executable,[...(request.cli.prefix_args??[]),...request.cli.args]);
 immutable(path.join(dir,`redaction-${tag}.json`),masked.audit);
 const role=['implement','review','consult'].includes(request.role)?request.role:'implement';
 const round=Number.isSafeInteger(request.round)?request.round:0;
 let activity=null;
 try{
  activity=openMonitor({dir,tag:String(tag),quietMs:monitorQuietMs,identity:{task_id:String(request.task_id??''),round,run_id:crypto.randomUUID(),executor:String(request.executor??''),role}});
 }catch{activity=null;}
 const stallBase={task_id:String(request.task_id??''),round,executor:String(request.executor??''),role,tag:String(tag)};
 // 감시 기록 실패가 라운드의 성공·실패나 lease 처리를 바꾸면 안 된다.
 const guard=fn=>{try{if(activity)fn();}catch{/* observation only */}};
 // 일꾼이 끝난 뒤 남은 자손 중 감독 중에 관측한 바로 그 프로세스는 컨트롤러가 정리한다(그룹 밖으로 빠져나간 agy 도구 자식 등).
 // 계정 정지 기록이 있는 CLI는 띄우지 않는다. 호출 간격이 걸린 CLI는 이 컴퓨터에서 한 번에 하나만, 앞 실행이 끝나고 간격이 지난 뒤 띄운다.
 // 기다리는 동안 중단되면 실행 표식(launch-*.json)을 쓰지 않으므로 띄우지 않은 실행은 흔적이 없다.
 const cli=cliOf(request.executor);
 assertNotSuspended(cli);
 const pace=await acquirePacing(cli,{interval:pacing.interval,deadline:pacing.deadline,signal,
  meta:{task:String(request.task_id??''),tag:String(tag),repo:path.basename(root)},
  onWait:({ms,reason})=>guard(()=>activity.noteUntrusted('bridge',`pacing: waiting ${Math.ceil(ms/1000)}s for ${cli} (${reason})`))});
 if(pacing.deadline!==null)timeoutMs=Math.max(1,Math.min(timeoutMs,pacing.deadline-Date.now()));
 // 정지 관측(관측 전용). 진행 신호가 모두 멈춘 구간을 stall-<tag>.json에 남긴다. 실패해도 라운드에는 영향이 없다.
 const {treeIntervalMs=15000,...stallLimits}=stallWatch??{};
 let stall=null;const stallIdentity=stallBase;
 try{stall=createStallWatch({...stallLimits,startedAt:Date.now()});}catch{stall=null;}
 const watch=fn=>{try{if(stall)return fn();}catch{/* observation only */}return null;};
 const saveStall=report=>{try{atomic(path.join(dir,stallFile(tag)),{...stallIdentity,...report});}catch{/* observation only */}};
 const monitor=proveQuiescence?watchProcessTree({reap:true,onSample:rows=>watch(()=>stall.processes(rows))}):null;
 try{
  // create-once 실행 표식이 크래시나 재실행에서도 중복 프로세스를 막는다.
  immutable(path.join(dir,`launch-${tag}.json`),{executor:request.executor,bridge_pid:process.pid,session_id:request.cli.session_id,at:new Date().toISOString(),paced_ms:pace.paced_ms,timeout_ms:timeoutMs});
  if(request.cli.prompt_file)fs.writeFileSync(request.cli.prompt_file,request.prompt,{flag:'wx',mode:0o600});
  // 스키마처럼 CLI가 파일 경로로 받는 입력. 컨트롤러가 정한 경로에 한 번만 쓴다.
  for(const f of request.cli.extra_files??[])fs.writeFileSync(f.path,f.content,{flag:'wx',mode:0o600});
 }catch(e){pace.release();throw e;}
 let stdout='',stderr='',reason=null,child,killTimer,timer,activityTimer,treeTimer,treePending=null,treeLast=null,forceResolve,alive=false,exited=false,observer=null;
 const stop=(why,kind='timeout')=>{
  if(reason)return;
  reason=why;
  if(kind==='interrupted')guard(()=>activity.interrupt(why));
  else guard(()=>activity.timeout(why));
  killTree(child,{alive});
  killTimer=setTimeout(()=>{killTree(child,{force:true,alive});child?.stdout.destroy();child?.stderr.destroy();child?.stdin?.destroy();forceResolve?.({code:null,signal:'SUPERVISOR_ABORT'});},2000);
 };
 const onTerm=()=>stop('bridge interrupted','interrupted');
 process.on('SIGTERM',onTerm);process.on('SIGINT',onTerm);
 signal?.addEventListener('abort',onTerm);
 let exit;
 try {
  exit=await new Promise(resolve=>{
   forceResolve=resolve;
   // Windows에는 프로세스 그룹이 없어 detached를 쓰지 않고(새 콘솔이 뜬다) taskkill /T로 트리를 정리한다.
   // PWD를 작업 폴더로 고정한다. agy는 cwd나 --add-dir이 아니라 PWD로 workspace를 정하기도 하는데, 환경 정리에서 PWD가 빠지면 엉뚱한 곳을 본다.
   child=spawn(request.cli.executable,[...(request.cli.prefix_args??[]),...request.cli.args],{cwd:root,stdio:[request.stdin===undefined?'ignore':'pipe','pipe','pipe'],shell:false,env:{...workerEnv(request.executor),...marker,PWD:root},detached:!isWin,windowsHide:true});
   alive=!!child.pid;child.on('exit',()=>{alive=false;exited=true;});
   if(child.pid)monitor?.start(child.pid);
   if(child.pid)guard(()=>activity.started());
   // 선택 기능: Herdr 안이면 이 작업자의 모니터 화면을 별도 pane으로 연다. 실패해도 라운드에는 영향이 없다.
   // HYPERFUSION_HERDR가 없으면 자동 감지라 Herdr 밖에서는 아무것도 하지 않고 기록도 남기지 않는다. 1(강제)일 때만 건너뛴 사유를 남긴다.
   const herdr=herdrEnabled();
   if(child.pid&&activity&&(herdr.enabled||herdr.forced))observer=attachObserverPane({dir,tag:String(tag)}).then(r=>guard(()=>activity.noteUntrusted('bridge',r.attached?`herdr pane ${r.pane_id} attached`:`herdr pane skipped: ${r.reason}`)),()=>{});
   if(child.pid)activityTimer=setInterval(()=>{
    guard(()=>activity.tick());
    // 기준을 넘은 순간을 한 번 기록한다. 끊지 않는다.
    const hit=watch(()=>stall.tick());
    if(hit){saveStall(stall.report());guard(()=>activity.noteUntrusted('bridge',`stall watch (observe only): ${hit.kind} after ${Math.round(hit.flat_ms/1000)}s without output, CPU or tree change; the worker was not stopped`));}
   },monitorIntervalMs);
   // 구현 라운드만 작업 트리 변경을 본다. 첫 확인은 기준값만 잡는다. 앞 확인이 끝나지 않았으면 건너뛴다.
   if(child.pid&&stall&&role==='implement'&&Number.isSafeInteger(treeIntervalMs)&&treeIntervalMs>0)treeTimer=setInterval(()=>{
    if(treePending)return;
    treePending=changeFingerprint(root).then(fp=>{
     if(treeLast!==null&&fp!==treeLast)watch(()=>stall.progress('tree'));else watch(()=>stall.available('tree'));
     treeLast=fp;
    },()=>{watch(()=>stall.available('tree',false));}).finally(()=>{treePending=null;});
   },treeIntervalMs);
   if(child.pid)immutable(path.join(dir,`process-${tag}.json`),{executor:request.executor,pid:child.pid,process_group:isWin?null:child.pid,tree_kill:isWin?'taskkill /T /F':'process group',platform:process.platform,session_id:request.cli.session_id});
   child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
   child.on('error',e=>{reason='Executor spawn failed: '+e.message;});
   child.stdout.on('data',chunk=>{if(Buffer.byteLength(stdout)+Buffer.byteLength(chunk)>maxBytes)stop('Executor stdout limit exceeded');else{stdout+=chunk;guard(()=>activity.output('stdout',chunk));watch(()=>stall.progress('output'));}});
   child.stderr.on('data',chunk=>{if(Buffer.byteLength(stderr)+Buffer.byteLength(chunk)>maxBytes)stop('Executor stderr limit exceeded');else{stderr+=chunk;guard(()=>activity.output('stderr',chunk));watch(()=>stall.progress('output'));}});
   timer=setTimeout(()=>stop('Executor timeout'),timeoutMs);
   child.on('close',(code,signal)=>resolve({code,signal}));
   // 프롬프트를 stdin으로 받는 일꾼(Sonnet)만 파이프를 연다.
   if(request.stdin!==undefined){child.stdin.on('error',e=>{if(e.code!=='EPIPE')stop('Executor stdin failed: '+e.message);});child.stdin.end(request.stdin);}
  });
 } finally {
  clearTimeout(timer);clearTimeout(killTimer);clearInterval(activityTimer);clearInterval(treeTimer);process.off('SIGTERM',onTerm);process.off('SIGINT',onTerm);
  signal?.removeEventListener('abort',onTerm);
  // 잔존 자식을 정리한다. POSIX는 그룹 전체, Windows는 일꾼이 살아 있을 때만 트리 종료.
  // 그룹 밖으로 빠져나간 자손(Windows에서는 일꾼이 먼저 끝난 뒤 남은 자손)은 정지 증명 단계에서 감독 중 관측한 것만 정리하고, 그래도 남으면 리드가 확인한다.
  killTree(child,{force:true,alive});
  // 끝난 시각을 적고 간격 잠금을 놓는다. 다음 실행은 이 시각부터 간격을 잰다.
  pace.release();
 }
 await observer;
 await treePending;
 // 프로세스가 깨끗이 끝났는지만 적는다(ok). 작업 성공 여부가 아니다.
 if(stall&&exit){const report=watch(()=>stall.finish(Date.now(),{ok:!reason&&exit.code===0,code:exit.code??null,signal:exit.signal??null,reason:reason??null}));if(report)saveStall(report);}
 const proof=monitor?await monitor.finish({exited,aborted:exit.signal==='SUPERVISOR_ABORT'}):null;
 if(proof)immutable(path.join(dir,`quiescence-${tag}.json`),{...proof,executor:request.executor});
 let observation=null;
 guard(()=>{observation=activity.exit({code:exit?.code??null,signal:exit?.signal??''});});
 const seen=observation??{run_id:null,state:'UNKNOWN',telemetry_limited:true};
 immutable(path.join(dir,`envelope-${tag}.json`),{executor:request.executor,exit,reason,stdout,stderr,started_at:new Date(started).toISOString(),ended_at:new Date().toISOString(),wall_ms:Date.now()-started,paced_ms:pace.paced_ms,observation:{run_id:seen.run_id??null,state:seen.state??'UNKNOWN',telemetry_limited:seen.telemetry_limited===true,declares_success:false}});
 // 어댑터가 출력에서 원인을 알아보면(로그인 필요 등) 오류 문구에 조치를 덧붙인다. 실패 분류와 리드의 안내가 같은 문장을 본다.
 const fail=e=>{
  try{const hint=adapter(request.executor).diagnose?.(stdout,stderr);if(hint&&!e.message.includes(hint.slice(0,24)))e.message+=' — '+hint;}catch{}
  // 사용량·요금 한도는 stderr와 CLI 오류 메시지(어댑터가 오류 문구에 싣는다)에서만 찾는다. 일꾼의 작업 출력은 보지 않는다.
  const limit=limitHit(String(stderr??'').slice(-4000)+'\n'+e.message);
  if(limit&&!e.message.startsWith('PROVIDER_LIMIT'))e.message=`PROVIDER_LIMIT: ${request.executor} hit a usage or rate limit ("${limit}"); workers on the same CLI are skipped for the rest of this task — `+e.message;
  // 계정 정지 문구는 같은 범위(stderr와 오류 메시지)에서 찾는다. 종료 코드가 0이어도 실패로 끝난 실행이면 본다.
  // 이 컴퓨터의 모든 저장소에서 그 CLI를 막고, 이번 라운드는 한도에 걸렸을 때와 같은 길로 넘긴다.
  const banned=suspensionHit(cli,String(stderr??'').slice(-4000)+'\n'+e.message);
  if(banned){
   const r=recordSuspension(cli,banned,{executor:request.executor,task:String(request.task_id??''),repo:path.basename(root)});
   e.message=suspensionMessage(cli,r)+' — '+e.message;
   notify(`HyperFusion ${request.task_id??''}`,`${cli} account suspension reported; ${cli} is blocked on this machine`,{priority:'high'}).catch(()=>{});
  }
  e.quiescence=proof;throw e;
 };
 if(reason||exit.code!==0)fail(Error(reason||request.executor+' exited with code '+exit.code));
 let parsed;
 try{parsed=adapter(request.executor).parse(stdout,request);}catch(e){fail(e);}
 // Windows 일꾼은 경로를 역슬래시로 보고하기도 한다. 저장소 경로 표기(슬래시)로 맞춘 뒤 검증한다.
 // 역슬래시와 앞의 './'를 걷어 내 저장소 경로 표기로 맞춘다.
 const slash=p=>typeof p==='string'?p.replaceAll('\\','/').replace(/^(\.\/)+/,''):p;
 for(const k of ['files_read','files_changed'])if(Array.isArray(parsed.result?.[k]))parsed.result[k]=parsed.result[k].map(slash);
 if(Array.isArray(parsed.result?.findings))for(const f of parsed.result.findings)if(f)f.file=slash(f.file);
 immutable(path.join(dir,`usage-${tag}.json`),{executor:request.executor,session_id:parsed.session_id,role,round,run_id:seen.run_id,model:request.cli.model??null,model_family:request.cli.model_family??null,reasoning_effort:request.cli.reasoning_effort??null,started_at:new Date(started).toISOString(),wall_ms:Date.now()-started,...parsed.usage,cost_basis:'executor client-side report, not billed cost'});
 return {...parsed,quiescence:proof};
}

// 리드가 넘긴 구현 라운드 dispatch 한 건을 정확히 한 번 실행하고 결과를 검증해 남긴다.
export async function execute(root,{timeoutMs,maxBytes=8*1024*1024,proveQuiescence=false,signal,monitorQuietMs,monitorIntervalMs,stallWatch}={}) {
 root=repo(root);
 ensureControl(root);
 const state=read(controlPath(root,'state.json'));
 if(!executionAllowed(state))throw Error('No active executor round');
 const dir=controlPath(root,'tasks',state.task_id),n=state.iteration;
 // brief-N.json은 컨트롤러가 쓴 뒤 바뀌지 않는다. 리드가 정한 라운드 시간 제한을 여기서 읽는다.
 timeoutMs=timeoutFor(root,state,state.owner,timeoutMs,'implement',read(path.join(dir,`brief-${n}.json`)).round_timeout_ms);
 const request=read(path.join(dir,`dispatch-${n}.json`));
 const lease=assertLease(root,request.token);
 if(lease.owner!==state.owner||request.executor!==state.owner||lease.task_id!==state.task_id||lease.round!==n||request.task_id!==state.task_id||request.round!==n)throw Error('Executor writer provenance mismatch');
 let result,parsed;
 try{
  // 파일이 아니라 컨트롤러가 다시 만든 요청으로 실행한다. 달라졌으면 여기서 멈춘다.
  const verified=verifyExecute(root,state,dir,request,lease);
  parsed=await supervise(root,dir,n,{...request,...verified,role:'implement',round:n,task_id:state.task_id,executor:state.owner},{timeoutMs:timeoutFor(root,state,state.owner,timeoutMs),maxBytes,proveQuiescence,signal,monitorQuietMs,monitorIntervalMs,stallWatch,marker:{HF_WORKER_LEASE:hash(lease.token)},pacing:pacingFor(root,state,state.owner)});
  result=validateResult(parsed.result,request.task_id,request.round);
 }catch(e){
  if(/CODEX_WINDOWS_SANDBOX/.test(e?.message??'')){
   try{immutable(path.join(dir,sandboxFailureFile(n)),{executor:request.executor,cli:MEMBERS[request.executor]?.binary??null,round:n,source:'bridge',message:String(e.message).slice(0,600),at:new Date().toISOString()});}catch{/* 이미 기록됨 */}
  }
  if(/^(?:PROVIDER_LIMIT|ADAPTER_UNAVAILABLE: ACCOUNT_SUSPENDED)/.test(e?.message??''))recordLimit(dir,String(n),request.executor,n,e.message);
  await notify(`HyperFusion ${state.task_id}`,`${request.executor} round ${n} failed`,{priority:'high'});
  throw e;
 }
 immutable(path.join(dir,`session-${n}.json`),{executor:request.executor,session_id:parsed.session_id});
 immutable(path.join(dir,`result-${n}.json`),result);
 if(state.reconciliation&&parsed.quiescence?.quiescent===true)recordCompletion(root,dir,String(n),{task_id:state.task_id,round:n,executor:request.executor,controller_digest:controllerDigest(state)},['launch','process','envelope','quiescence','dispatch','brief','base','result','session'].map(k=>`${k}-${n}.json`));
 await notify(`HyperFusion ${state.task_id}`,`${request.executor} round ${n} done (${result.status})`);
 // 여기서 lease를 놓지 않는다. 리드가 finish 해야 한다. 정지가 증명됐으면 리드가 따로 확인하지 않도록 칠 명령을 그대로 준다.
 const stopped=parsed.quiescence?.quiescent===true;
 return {status:'RESULT_READY',executor:request.executor,task_id:state.task_id,round:n,result_file:path.join(dir,`result-${n}.json`),quiescence:parsed.quiescence,
  next_action:stopped?'Worker processes are proven stopped; run finish_command (the result is read automatically)'
   :parsed.quiescence?'Process shutdown was not proven; stop the remaining processes yourself, then finish with the writer token and quiescent:true'
   :'confirm quiescence, then fusion-state finish with writer token; result is read automatically',
  ...(stopped?{finish_command:`node "${STATE_CLI}" finish "${root}" --token ${request.token} --quiescent`}:{})};
}

// 상담(advisor/committee) 한 건의 위원을 병렬로 실행한다. writer lease 없이 읽기 전용으로 돈다.
export async function consult(root,id,{timeoutMs,maxBytes=8*1024*1024,proveQuiescence=false,signal,stallWatch}={}) {
 root=repo(root);
 ensureControl(root);
 const unlock=acquireLock(controlPath(root,'locks/consult-execution.lock'));
 try{
 const state=read(controlPath(root,'state.json'));
 const open=state.open_consult;
 if(!open||open.id!==id)throw Error('No open consult '+id);
 const dir=controlPath(root,'tasks',state.task_id);
 const slots=open.execution?.slots??2;
 const proofRequired=open.execution?.revision===1||open.members.length>slots||proveQuiescence;
 const runs=await settledSlots(open.members,slots,async m=>{
  const current=read(controlPath(root,'state.json'));
  if(signal?.aborted)throw Error('READ_ONLY_QUEUE_INTERRUPTED');
  if(controllerDigest(current)!==controllerDigest(state))throw Error('READ_ONLY_STATE_CHANGED');
  if(fs.existsSync(controlPath(root,'locks/writer.json'))||fs.existsSync(controlPath(root,'locks/acceptance.json')))throw Error('READ_ONLY_WRITER_OR_ACCEPTANCE_PRESENT');
  if(snapshot(root).digest!==open.digest)throw Error('READ_ONLY_TREE_CHANGED');
  const sent=read(path.join(dir,`consult-${id}-${m.member}.json`));
  const request={...sent,...verifyConsult(root,state,dir,sent,{id,member:m.member,executor:m.executor})};
  const parsed=await supervise(root,dir,`consult-${id}-${m.member}`,{...request,role:open.mode==='review'?'review':'consult',round:state.iteration,task_id:state.task_id,executor:m.executor},{timeoutMs:timeoutFor(root,state,m.executor,timeoutMs,'consult'),maxBytes,proveQuiescence:proofRequired,signal,stallWatch,marker:{HF_WORKER_CONSULT:String(id)},pacing:pacingFor(root,state,m.executor)});
  let result;try{result=consultResult(parsed.result,state.task_id,id,m.member,open.mode);}catch(error){error.quiescence=parsed.quiescence;throw error;}
  const file=path.join(dir,`consult-result-${id}-${m.member}.json`);
  immutable(file,result);
  if(proofRequired&&parsed.quiescence?.quiescent!==true)throw Object.assign(Error('READ_ONLY_SHUTDOWN_UNPROVEN'),{quiescence:parsed.quiescence});
  if(state.reconciliation&&parsed.quiescence?.quiescent===true){
   const tag=`consult-${id}-${m.member}`;
   recordCompletion(root,dir,tag,{task_id:state.task_id,round:state.iteration,executor:m.executor,controller_digest:controllerDigest(state)},[`launch-${tag}.json`,`process-${tag}.json`,`envelope-${tag}.json`,`quiescence-${tag}.json`,`${tag}.json`,`consult-${id}.json`,`consult-${id}-base.json`,`consult-result-${id}-${m.member}.json`]);
  }
  return {member:m.member,executor:m.executor,ok:true,recommended_verdict:result.recommended_verdict,findings:result.findings.length,result_file:file,quiescence:parsed.quiescence};
 },{stopOn:error=>error.quiescence?.quiescent!==true});
 const members=runs.map((r,i)=>r.status==='fulfilled'?r.value:{member:open.members[i].member,executor:open.members[i].executor,ok:false,error:r.reason.message,quiescence:r.reason.quiescence??null});
 for(const m of members)if(!m.ok&&/^(?:PROVIDER_LIMIT|ADAPTER_UNAVAILABLE: ACCOUNT_SUSPENDED)/.test(m.error??''))recordLimit(dir,`consult-${id}-${m.member}`,m.executor,state.iteration,m.error);
 await notify(`HyperFusion ${state.task_id}`,`${open.mode} ${id} done: `+members.map(m=>`${m.executor} ${m.ok?m.recommended_verdict:'failed'}`).join(', '));
 const stopped=members.every(m=>m.quiescence?.quiescent===true);
 return {status:'CONSULT_READY',consult_id:id,mode:open.mode,members,
  next_action:stopped?'Reviewer processes are proven stopped; run finish_command':'confirm quiescence, then fusion-state consult-finish',
  ...(stopped?{finish_command:`node "${STATE_CLI}" consult-finish "${root}" --quiescent`}:{})};
 }finally{unlock();}
}

// A reviewer whose process-tree proof failed only because named processes outlived the last check
// (2026-11-30 rep 5 L03: a conhost.exe born 17 s before Sol exited) leaves the consult open forever:
// the failed proof is immutable and consult-finish requires a passing one. recheckConsult looks for exactly
// the named survivors again and, when they and their children have gone, writes a separate passing proof
// (quiescence-recheck-consult-<id>-<member>.json). The first proof stays as it was. A proof that failed for
// any other reason (termination unconfirmed, table unavailable) is not rechecked.
export async function recheckConsult(root,id,{readTable,settle}={}) {
 root=repo(root);
 ensureControl(root);
 const unlock=acquireLock(controlPath(root,'locks/consult-execution.lock'));
 try{
  const state=read(controlPath(root,'state.json'));
  const open=state.open_consult;
  if(!open||open.id!==id)throw Error('No open consult '+id);
  const dir=controlPath(root,'tasks',state.task_id);
  const members=[];
  for(const m of open.members){
   const tag=`consult-${id}-${m.member}`,first=path.join(dir,`quiescence-${tag}.json`),again=path.join(dir,`quiescence-recheck-${tag}.json`);
   if(!fs.existsSync(path.join(dir,`launch-${tag}.json`))){members.push({member:m.member,executor:m.executor,status:'not_launched'});continue;}
   const proof=fs.existsSync(first)?read(first):null;
   if(proof?.quiescent===true){members.push({member:m.member,executor:m.executor,status:'proven'});continue;}
   if(fs.existsSync(again)&&read(again).quiescent===true){members.push({member:m.member,executor:m.executor,status:'rechecked'});continue;}
   const named=Array.isArray(proof?.remaining)?proof.remaining:[];
   if(proof?.reason!=='Supervised processes remain'||!named.length||!named.every(p=>Number.isSafeInteger(p?.pid)&&p.pid>0&&typeof p.created==='string'&&p.created)){
    members.push({member:m.member,executor:m.executor,status:'not_recheckable',reason:proof?.reason??'no proof recorded'});continue;
   }
   const out=await recheckSurvivors(named,{...(readTable?{readTable}:{}),...(settle?{settle}:{})});
   if(out.quiescent)immutable(again,{...out,executor:m.executor,first_proof:path.basename(first)});
   members.push({member:m.member,executor:m.executor,status:out.quiescent?'rechecked':'survivors_remain',remaining:out.remaining});
  }
  const stopped=members.every(m=>m.status!=='survivors_remain'&&m.status!=='not_recheckable');
  return {status:stopped?'CONSULT_RECHECKED':'CONSULT_SHUTDOWN_UNPROVEN',consult_id:id,members,
   next_action:stopped?'Reviewer processes are proven stopped; run finish_command':'Processes remain or the proof cannot be rechecked; inspect them, then recover or archive',
   ...(stopped?{finish_command:`node "${STATE_CLI}" consult-finish "${root}" --quiescent`}:{})};
 }finally{unlock();}
}

if(isMain(import.meta.url)) {
 try{
  const [root,flag,id]=process.argv.slice(2);
  // 명령줄 실행은 리드가 부른다. 프로세스 트리 정지를 여기서 증명해 리드가 직접 확인하지 않게 한다(오토파일럿과 같은 증명).
  const out=flag==='--consult'?await consult(root,id,{proveQuiescence:true}):flag==='--recheck-consult'?await recheckConsult(root,id):await execute(root,{proveQuiescence:true});
  console.log(JSON.stringify(out,null,2));
 }catch(e){printError(e);}
}

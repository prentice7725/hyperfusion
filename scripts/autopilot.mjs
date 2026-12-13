import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {run,regressionDueAtReview} from './fusion-state.mjs';
import {execute,consult,recheckConsult} from './executor-bridge.mjs';
import {read,repo,atomic,snapshot} from './artifact.mjs';
import {ignoredManifest,ignoredChanges} from './acceptance.mjs';
import {ensureControl,controlPath,acquireLock} from './control-dir.mjs';
import {isMain} from './platform.mjs';
import {readInput,printError,errorRecord} from './cli.mjs';
import {SCHEMA_VERSION} from './versions.mjs';
import {refreshAutomationMetrics} from './metrics.mjs';
import {environmentBlocked} from './contracts.mjs';
import {gatePacket} from './gate-packet.mjs';
import {designDue} from './design-packet.mjs';

// 정지 확인이 실패하면 이유와 남은 프로세스를 메시지에 남긴다(리드와 CI 로그에서 바로 보이게).
const proofText=q=>q?`${q.reason}${q.remaining?.length?`; remaining ${JSON.stringify(q.remaining.slice(0,5))}`:''}${q.checks?`; checks ${q.checks}`:''}`:'missing evidence';
const STOPS=new Set(['VERIFY','LEAD_DECISION_REQUIRED','DECISION_REQUIRED','BLOCKED','TAKEOVER_REQUIRED','RECOVERY_REQUIRED','CLOSE','ARCHIVED']);
const failure=(code,message)=>Object.assign(Error(message),{code});
// 이 라운드의 브리프에 회귀 검사가 있고, 지금 트리에 대한 통과 기록이 아직 없는가.
const regressionPending=(root,s)=>{
 const brief=read(controlPath(root,'tasks',s.task_id,`brief-${s.iteration}.json`));
 return Boolean(brief?.regression_tests)&&!(s.regression?.round===s.iteration&&s.regression.status==='pass'&&s.regression.tree_digest===s.post_digest);
};
// 리드가 읽고 판정해야 하는 정지. 여기서 멈추면 판정에 필요한 지적·코드 줄·일꾼 보고·수용 결과를 한 묶음(gate)으로 싣는다.
// 2026-12-09 large L01: 묶음이 없어 리드가 정지마다 6~14턴을 작업 폴더 탐색과 JSON·소스 읽기에 썼다(리드 토큰의 87~93%).
const GATE_STOPS=new Set(['AUTOPILOT_PENDING_REVIEW','AUTOPILOT_WORKER_INCOMPLETE','AUTOPILOT_ACCEPTANCE_UNVERIFIED','LEAD_DECISION_REQUIRED','DECISION_REQUIRED','TAKEOVER_REQUIRED','BLOCKED']);

// Uses the same controller actions as the lead. No decision, scope expansion or final verification. Recovery only through
// auto-recover: with discretion for a transient failure, or for a usage limit, which moves the round to another worker.
// recheck: options for the reviewer survivor recheck (tests pass a stand-in process table).
export async function autopilot(root,{max_steps=64,signal,recheck={}}={}) {
 if(!Number.isSafeInteger(max_steps)||max_steps<1||max_steps>256)throw failure('INVALID_INPUT','max_steps must be an integer from 1 to 256');
 if(signal!==undefined&&(typeof signal?.addEventListener!=='function'||typeof signal?.removeEventListener!=='function'))throw failure('INVALID_INPUT','signal must be an AbortSignal');
 root=repo(root);const control=ensureControl(root);
 const unlock=acquireLock(path.join(control,'locks/autopilot.lock'));
 let interrupted=signal?.aborted??false;
 const interrupt=()=>{interrupted=true;};
 process.on('SIGINT',interrupt);process.on('SIGTERM',interrupt);signal?.addEventListener('abort',interrupt);
 const state=()=>read(controlPath(root,'state.json'));
 let journal,file,task,steps=0;
 const event=(action,s)=>{
  steps++;journal.events.push({step:steps,action,round:s.iteration,phase:s.phase,owner:s.owner,at:new Date().toISOString()});atomic(file,journal);
 };
 const check=()=>{
  const s=state();
  if(s.task_id!==task)throw failure('AUTOPILOT_TASK_CHANGED','The active task changed; inspect both task records');
  if(interrupted)throw failure('AUTOPILOT_INTERRUPTED','Autopilot interrupted; inspect process and lease evidence before recovery');
  if(steps>=max_steps)throw failure('AUTOPILOT_STEP_LIMIT','Autopilot step limit reached; inspect status before continuing');
  return s;
 };
 const settle=(action,input)=>{check();const out=run(root,action,input);event(action,state());return out;};
 // 위임 리뷰를 한 번 돌린다: 리뷰 브리지를 실행하고, 모든 리뷰어의 프로세스 종료를 증명한 뒤 consult-finish.
 const runReview=async descriptor=>{
  check();
  const result=await consult(root,descriptor.consult_id,{proveQuiescence:true,signal});event('consult',state());
  // Failed reviewers may be replaced within controller caps, but only after verified shutdown.
  if(result.members.some(m=>m.quiescence?.quiescent!==true)){
   // A proof that failed only on named survivors is checked again for exactly those processes (rep 5 L03: a conhost.exe).
   const again=await recheckConsult(root,descriptor.consult_id,recheck);event('consult-recheck',state());
   if(again.status!=='CONSULT_RECHECKED')throw failure('AUTOPILOT_QUIESCENCE_REQUIRED',`Reviewer process-tree quiescence was not confirmed (${result.members.filter(m=>m.quiescence?.quiescent!==true).map(m=>`${m.executor}: ${proofText(m.quiescence)}`).join('; ')}; recheck: ${again.members.map(m=>`${m.executor} ${m.status}`).join(', ')}); retain consultation evidence`);
  }
  settle('consult-finish',{quiescent:true});
 };
 const stop=(reason,error)=>{
  const s=state();journal.finished_at=new Date().toISOString();journal.reason=reason;
  if(error)journal.error=errorRecord(error);
  if(error?.diagnostic)journal.gate_diagnostic=error.diagnostic;
  else if(reason==='LEAD_DECISION_REQUIRED'){
   try{journal.gate_diagnostic=run(root,'diagnose');}catch(e){journal.gate_diagnostic={eligible:false,reason_codes:['DIAGNOSTIC_ERROR'],error:errorRecord(e)};}
  }
  atomic(file,journal);
  let gate=null;
  if(GATE_STOPS.has(reason)&&s.task_id===task){
   try{gate=gatePacket(root,s,controlPath(root,'tasks',task),{reason});}catch(e){gate={unavailable:true,error:errorRecord(e)};}
   // 테이크오버에서는 지시형 후보를 같이 싣는다. 리드가 next를 따로 부르지 않고 바로 수정 목록을 쓴다.
   if(reason==='TAKEOVER_REQUIRED'&&gate&&!gate.unavailable){try{gate.takeover=run(root,'next').takeover??null;}catch(e){gate.takeover={unavailable:true,error:errorRecord(e)};}}
  }
  try{if(s.task_id===task)refreshAutomationMetrics(root,s);}catch(e){journal.metrics_error=errorRecord(e);atomic(file,journal);}
  // 복구 단계로 멈췄다면 왜 멈췄는지(프로세스 정지 미확인 등)를 함께 돌려준다. 호출한 쪽과 CI 로그에서 바로 보인다.
  return {status:'NEEDS_LEAD',task_id:task,phase:s.phase,owner:s.owner,round:s.iteration,reason,steps,
   ...(s.phase==='RECOVERY_REQUIRED'&&s.last_errors?.length?{last_errors:s.last_errors.slice(0,3).map(e=>String(e).slice(0,600))}:{}),
   next_action:error?'Inspect the journal and status; manually settle or recover before retrying.':run(root,'status',{summary:true}).next_action,journal_file:file,...(error?{error:journal.error}:{}),
   ...(journal.gate_diagnostic?{diagnostic:journal.gate_diagnostic}:{}),...(gate?{gate}:{})};
 };
 try {
  const initial=state();task=initial.task_id;
  if(initial.schema_version!==SCHEMA_VERSION)throw failure('LEGACY_STATE','Autopilot requires the current state schema');
  file=controlPath(root,'tasks',task,`autopilot-${crypto.randomUUID()}.json`);
  journal={task_id:task,initial_phase:initial.phase,started_at:new Date().toISOString(),events:[]};atomic(file,journal);
  try {
   for(;;){
    const s=state();
    if(s.task_id!==task)throw failure('AUTOPILOT_TASK_CHANGED','The active task changed');
    // 리드가 init에서 재량권(delegation)을 준 STANDARD 작업만: 컨트롤러가 조건을 전부 확인했을 때 승인하고 verify까지 이어 간다.
    // 조건이 하나라도 부족하면 승인하지 않고 이유와 함께 리드 게이트에서 멈춘다. 승인 기록은 delegated-policy로 표시된다.
    if(s.delegation&&s.phase==='LEAD_DECISION_REQUIRED'){
     // 리뷰어 자리가 비었으면(한도·장애) 컨트롤러가 다른 회사 모델로 채워 다시 리뷰한다. 못 채우면 이유와 함께 게이트에 남는다.
     if((s.review_results?.[s.iteration]??[]).some(r=>!r.ok)){
      let descriptor;
      try{descriptor=settle('auto-substitute-review',{});}
      catch(e){if(e.code==='AUTO_SUBSTITUTE_REFUSED')return stop('LEAD_DECISION_REQUIRED',e);throw e;}
      await runReview(descriptor);continue;
     }
     try{settle('policy-approve',{});}
     catch(e){if(e.code==='POLICY_NOT_ELIGIBLE')return stop('LEAD_DECISION_REQUIRED',e);throw e;}
     continue;
    }
    // 회귀 검사(regression_tests)는 리드를 부르기 전에 컨트롤러가 먼저 돌린다. 회귀가 있으면 일꾼에게 돌아가고(REDO), 통과하면 VERIFY에 남는다.
    // 2026-12-10 large L02: 리드가 수용 명령만 보고 닫아 기존 시험 두 개가 깨진 채로 CLOSE됐다.
    if(s.phase==='VERIFY'&&regressionPending(root,s)){settle('regression',{});continue;}
    if(s.delegation&&s.phase==='VERIFY'&&s.lead_decision?.authority?.source==='delegated-policy'&&s.lead_decision.round===s.iteration){
     settle('verify',{acceptance_satisfied:true});continue;
    }
    if(STOPS.has(s.phase))return stop(s.phase);
    check();
    if(s.open_consult)throw failure('AUTOPILOT_EXISTING_CONSULT','An earlier consultation requires lead settlement; it will not be relaunched');
    const dir=controlPath(root,'tasks',task);
    const brief=read(path.join(dir,s.iteration?`brief-${s.iteration}.json`:'initial-brief.json'));
    if(!brief.acceptance_commands?.length)throw failure('AUTOPILOT_ACCEPTANCE_REQUIRED','Add lead-approved acceptance_commands before running autopilot');
    // adaptive 모드는 auto_apply를 판정에 쓰지 않는다(리드 게이트에서 멈춘다). 그래서 값을 요구하면 샘플 설정(auto_apply:false)으로는
    // 시작조차 못 한다. classic 모드는 위임 판정을 그대로 적용하므로 계속 요구한다.
    const adaptive=s.configuration.review.strategy==='lead-gated-adaptive';
    if(!adaptive&&s.configuration.review.auto_apply!==true)throw failure('AUTOPILOT_REVIEW_REQUIRED','Autopilot requires review.auto_apply:true (or review.strategy "lead-gated-adaptive", which always stops at the lead gate)');
    // 오토파일럿의 실질적 관문은 수용 테스트다. 처음부터 통과하는 테스트로는 엉터리 결과도 통과하므로, 기준 트리에서 실패가 확인된(red) 명령만 받는다.
    const baseline=s.acceptance_baseline;
    // 보존(preserve) 작업은 red-first 대신 "수정 전에도 통과 + 보호 경로 불변"이 증거다. 보호 경로는 컨트롤러가 finish·verify에서 지킨다.
    const preserve=read(path.join(dir,'initial-brief.json')).verification?.kind==='preserve';
    if(baseline?baseline.status!==(preserve?'green-acknowledged':'red'):(s.phase!=='PLAN'||brief.acceptance_baseline_green))
     throw failure('AUTOPILOT_ACCEPTANCE_NOT_RED',preserve?`A preserve task needs acceptance_commands recorded as already passing (baseline: ${baseline?.status??'not checked'}); the lead must review this task`:`Autopilot needs acceptance_commands proven to fail on the untouched tree (baseline: ${baseline?.status??'not checked'}); the lead must review this task`);
    // 중·고난도 작업의 첫 라운드는 리드 설계가 있어야 보낸다. 리드가 init 다음 바로 autopilot을 불러도 여기서 멈추고,
    // next가 내는 design 입력 틀을 같이 돌려준다(리드가 next를 따로 부르지 않게).
    if(designDue(s,s.routing?.difficulty??read(path.join(dir,'initial-brief.json')).difficulty)){
     const out=stop('DESIGN_REQUIRED');
     try{out.design_step=run(root,'next');}catch(e){out.design_step={unavailable:true,error:errorRecord(e)};}
     return out;
    }
    if(['PLAN','REDO','ALTERNATIVE_REQUIRED'].includes(s.phase)){
     const input={...brief};delete input.executor;
     if(s.phase!=='PLAN')input.lead_feedback=s.last_auto_recovery?.round===s.iteration
      ?[`The previous attempt ended before it produced a result (${s.last_auto_recovery.reason}). Nothing was changed; start again from the brief.`]
      :'@review';
     settle('begin',input);continue;
    }
    if(s.phase==='EXECUTING'){
     if(s.owner==='lead')return stop('TAKEOVER_REQUIRED');
     if(fs.existsSync(path.join(dir,`launch-${s.iteration}.json`)))throw failure('AUTOPILOT_EXISTING_LAUNCH','A launch marker already exists; inspect quiescence and settle or recover manually');
     let result;
     try{result=await execute(root,{proveQuiescence:true,signal});}
     catch(e){
      // 재량권이 있는 작업: 결과 없이 끝난 일시 장애는 컨트롤러 증거(종료 증명, 트리 불변)가 맞으면 복구해서 다시 시도한다.
      // 사정이 맞지 않으면 지금까지처럼 쓰기 권한을 쥔 채 멈춘다.
      // 한도에 걸린 라운드는 재량권이 없어도 auto-recover로 다른 일꾼에게 넘긴다(같은 일꾼 재시도는 하지 않는다).
      const limited=/^PROVIDER_LIMIT/.test(e?.message??'');
      if((s.delegation||limited)&&e?.quiescence?.quiescent===true){
       try{settle('auto-recover',{error:e.message});continue;}
       catch(refusal){if(refusal.code!=='AUTO_RECOVER_REFUSED')throw refusal;}
      }
      throw e;
     }
     event('execute',state());
     if(result.quiescence?.quiescent!==true)throw failure('AUTOPILOT_QUIESCENCE_REQUIRED',`Supervisor could not confirm process-tree quiescence (${proofText(result.quiescence)}); retain the writer lease`);
     settle('finish',{token:s.writer.token,quiescent:true});continue;
    }
    if(s.phase==='REVIEW'){
     if(s.pending_review)throw failure('AUTOPILOT_PENDING_REVIEW',s.pending_review.not_converging
      ?`Delegated reviews keep rejecting ${s.pending_review.not_converging.criteria.join(', ')} (${s.pending_review.not_converging.rounds} earlier rounds); the lead reads the findings and decides. A finding whose input the criterion's words already cover is a named item even when its trigger (a platform, a git setting) is not mentioned. Pass with follow_ups when only cases the brief does not name remain; sending it back needs unmet_stated_items`
      :'A delegated verdict requires lead review');
     // 미완료 결과는 승인될 수 없으므로 리뷰어를 쓰기 전에 리드에게 넘긴다. 트리를 바꾼 라운드는 컨트롤러가 수용 명령을 돌렸으니
     // 그 결과를 먼저 확인해, AUTOPILOT_ACCEPTANCE_UNVERIFIED가 실제로 돌린 증거(실패·종료 증명 누락)를 가리키게 한다.
     const raw=read(path.join(dir,`raw-result-${s.iteration}.json`));
     // 환경만 막힌 blocked는 아래 수용 확인(이 라운드 통과·종료 증명·현재 트리)을 거쳐 위임 리뷰로 간다. 승인 여부는 리뷰어와 컨트롤러가 본다.
     const incomplete=raw.status!=='complete'&&!environmentBlocked(raw)?failure('AUTOPILOT_WORKER_INCOMPLETE',`The worker reported ${raw.status}${raw.needs_lead_decision?' and asked for a lead decision':''}; an incomplete result cannot be approved, so no reviewer was started. The lead answers it (REDO with lead_feedback, or another route)`):null;
     if(incomplete&&s.acceptance?.round!==s.iteration)throw incomplete;
     const acceptance=s.acceptance?.file?read(path.join(dir,s.acceptance.file)):null;
     if(s.acceptance?.round!==s.iteration||s.acceptance.status!=='pass'||s.acceptance.quiescent!==true
       ||!acceptance?.results?.length||!acceptance.results.every(r=>r.quiescence?.quiescent===true))
      throw failure('AUTOPILOT_ACCEPTANCE_UNVERIFIED','Acceptance evidence or process shutdown proof is missing, failed or skipped; the lead must inspect it');
     const ignored=s.acceptance.ignored_after?read(path.join(dir,s.acceptance.ignored_after)):null;
     if(s.acceptance.tree_digest!==snapshot(root).digest||!ignored||ignoredChanges(ignored,ignoredManifest(root,brief.acceptance_artifacts)).length)
      throw failure('AUTOPILOT_ACCEPTANCE_UNVERIFIED','The tree or ignored inputs changed after acceptance; the lead must inspect them');
     if(incomplete)throw incomplete;
     // 수용 테스트를 처음 통과한 라운드와 테이크오버 라운드는 리뷰어보다 회귀 검사를 먼저 돌린다(회귀면 리뷰어 없이 REDO).
     if(regressionDueAtReview(s,brief)){settle('regression',{});continue;}
     await runReview(settle('delegate-review',{}));continue;
    }
    throw failure('INVALID_PHASE','Autopilot cannot advance '+s.phase);
   }
  }catch(e){return stop(interrupted?'AUTOPILOT_INTERRUPTED':e.code??'OPERATION_FAILED',e);}
 }finally{
  process.off('SIGINT',interrupt);process.off('SIGTERM',interrupt);signal?.removeEventListener('abort',interrupt);unlock();
 }
}

if(isMain(import.meta.url)){
 try{const [root,file]=process.argv.slice(2);console.log(JSON.stringify(await autopilot(root,readInput(file))));}
 catch(e){printError(e);}
}

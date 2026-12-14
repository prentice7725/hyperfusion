import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {isMain,resolveExecutable} from './platform.mjs';
import {config,selectExecutor,CAP,APEX_ROUND_CAP,CONSULT_CAP,EXECUTORS,REVIEWERS,REVIEW_RUNS_PER_ROUND,REVIEW_CONVERGENCE_LIMIT,automaticImplementer,grantOnly,consultExecutorOptions} from './executor-config.mjs';
import {adapter} from './adapters/index.mjs';
import {route} from './router.mjs';
import {atomic,immutable,read,repo,snapshot,changes,git,hash,SAFE_DIFF,riskyGitConfig} from './artifact.mjs';
import {acquire,assertLease,release} from './writer-lease.mjs';
import {notify} from './notify.mjs';
import {loadProject,saveProject,teamConfig,activeMilestone,settleTask} from './project.mjs';
import {assertWorkflow,assertWorkflowTask,workflowInput} from './workflow-plan.mjs';
import {readOnlyPlan,selectReadOnly,workManifest} from './read-only-plan.mjs';
import {measure} from './metrics.mjs';
import {recordHostWindow} from './lead-usage.mjs';
import {presetTaskInput} from './installation.mjs';
import {assertVendor,vendorAllowed} from './vendor-policy.mjs';
import {workspaceOf,propose,deriveFromState} from './memory-policy.mjs';
import * as contract from './contracts.mjs';
import {readInput,printError} from './cli.mjs';
import {SCHEMA_VERSION,ARCHITECTURE,VERSION} from './versions.mjs';
import {assertAction,TERMINAL_PHASES,nextAction} from './state-policy.mjs';
import {report} from './report.mjs';
import {compactView} from './lead-view.mjs';
import {gatePacket,NOT_CONVERGING_RULE} from './gate-packet.mjs';
import {isPreserve,checkPreserve,protectedChanges,acceptanceTestsContext} from './preserve.mjs';
import {staticFeedback,staticCriteria,staticBaselineError,passingStaticRecord,STATIC_TIMEOUT_MS} from './static-gate.mjs';
import {selectRegressionTests,regressionFeedback,regressionCriteria,REGRESSION_TIMEOUT_MS,REGRESSION_BUDGET_MS,REGRESSION_FILE_TIMEOUT_MS} from './regression-check.mjs';
import {modifiedAcceptanceTests} from './acceptance-integrity.mjs';
import {hookObservation} from './hook-observation.mjs';
import {leadIdentity,leadPowers,assertLeadFamily} from './lead-host.mjs';
import {takeDelegation,sameDelegation,takeRedoDelegation,sameRedoDelegation,contractChanged,AUTO_RECOVERY_CAP,NON_RETRYABLE} from './delegation.mjs';
import {acTable,failureCriteria,prDraft,draftInputs,taskChangeEvidence,criterionIds} from './ac-trace.mjs';
import {collectRunUsage} from './usage-accounting.mjs';
import {quotaReport} from './quota-policy.mjs';
import {validateLimits,assertBudget,budgetStatus} from './budgets.mjs';
import {ensureControl,isLegacy,migrate,controlRoot,controlPath,acquireLock} from './control-dir.mjs';
import {ignoredManifest,ignoredChanges,runCommands,failureFeedback,globRegex,operatorIgnoredAllow,passingAcceptanceRecord} from './acceptance.mjs';
import {readRoundMonitors,formatWatch} from './worker-monitor.mjs';
import {changeReport,changeReportFile} from './change-report.mjs';
import {readStatusLine} from './status-line.mjs';
import {takeReconciliation,reconciliationPlan,publicPlan,operationName,revalidateProcesses,assertReconciliationGrant} from './reconciliation.mjs';
import {captureFindings,recordFindingMap,findingLedger,findingSummary,safeFindingSummary,revisionPacket,resolveFinding,findingDispositions} from './finding-ledger.mjs';
import {evidencePacket,evidenceSearch} from './evidence-index.mjs';
import {gateCollector} from './gate-diagnostics.mjs';
import {resumePacket,inspectionControl} from './resume-packet.mjs';
import {captureRoundBase,roundDelta} from './round-delta.mjs';
import {sameFamilyIn,FAMILY_RULES_POLICY} from './review-plan.mjs';
import {planReview,panelSeats,reviewCoverage,takeAssignment,sameAssignment,samePlan,aggregateVerdicts,initialGrant,sameGrant,assertImplementRound,implementDispatch,makeGrant,explicitImplementation,PAIRED_REVIEW_POLICY} from './review-plan.mjs';
import {apexMember,specialistMember,reservedMembers,excludedMembers,delegableOwners,memberFamilyOf} from './team-roles.mjs';
import {gradeOf,MEMBERS} from './member-registry.mjs';
import {SANDBOX_REPORT,sandboxFailureFile,WORKER_TEMP_DIR} from './codex-sandbox.mjs';
import {LIMIT_FAILURE_FILE,limitFailureFile} from './provider-limit.mjs';
import {independent,memberEligible} from './model-registry.mjs';
import {suspension,suspensionMessage,seatAllowed,seatRefusal} from './worker-pacing.mjs';
import {briefStyle} from './worker-brief.mjs';
import {validDesign,designDigest,designItemOf,designDue} from './design-packet.mjs';

const BRIDGE=fileURLToPath(new URL('./executor-bridge.mjs',import.meta.url));
// 상담 위원에게 직접 넣어 주는 diff의 최대 길이. 12,000자로는 리뷰어가 변경 대부분을 보지 못했다.
// 프롬프트를 명령줄로 넘기는 일꾼(agy)은 Windows 길이 제한 때문에 어댑터가 더 작은 contextDiffMax를 준다.
const CONTEXT_DIFF_MAX=100000;
// 위원에게 넘기는 수용 명령 출력 꼬리의 길이.
const CONTEXT_OUTPUT_TAIL=1500;

// Opus 리드 상태 기계. 원칙: 일꾼에게 예산이 남아 있는 한 리드는 코드를 만지지 않는다.
//
// 구성
//   openControl   한 번의 호출에 필요한 상태와 보조 함수(예산, 교체 순서, 저장)를 묶는다.
//   액션 함수들    init, archive, status, consult, ... 각각 하나의 명령을 처리한다.
//   run           잠금을 잡고 알맞은 액션으로 보낸다.

// 역할 이름을 사람이 읽는 이름으로(sol → Sol). 오류 문구가 이전과 같게 나오게 한다.
const display=name=>name?name[0].toUpperCase()+name.slice(1):'(none)';
const orList=(list,comma='')=>list.length<2?list.join(''):`${list.slice(0,-1).join(', ')}${comma} or ${list.at(-1)}`;
// grant 전용이면서 일반 구현 명단에 없는 일꾼(Opus 리드면 Sol)은 adaptive 작업에서 이름으로만 받는다.
const pickExecutor=(configuration,adaptive,name)=>adaptive&&grantOnly(configuration).includes(name)&&!EXECUTORS.includes(name)?name:selectExecutor(configuration,name);

function openControl(root) {
  // 제어 파일은 작업 폴더 밖에 둔다. 일꾼의 편집 도구가 닿지 않는 곳이어야 범위 검사를 믿을 수 있다.
  const dir=ensureControl(root);
  // 컨트롤러 명령끼리 겹치지 않도록 배타적으로 만든다. 이미 있으면 EEXIST로 실패한다.
  const guard=path.join(dir,'locks/control.lock');
  const releaseLock=acquireLock(guard);

  const stateFile=path.join(dir,'state.json');
  const c={root,dir,s:null,action:''};

  c.load=()=>{c.s=fs.existsSync(stateFile)?read(stateFile):null;};
  c.save=()=>atomic(stateFile,c.s);
  c.unlock=releaseLock;
  c.taskdir=()=>path.join(dir,'tasks',c.s.task_id);
  // 한 번만 쓰는 작업 산출물.
  c.art=(name,value)=>immutable(path.join(c.taskdir(),name),value);
  c.optional=name=>{
    const file=path.join(c.taskdir(),name);
    return fs.existsSync(file)?read(file):null;
  };
  c.writerHeld=()=>fs.existsSync(path.join(dir,'locks/writer.json'));

  // 일꾼 예산과 교체 순서
  c.pool=()=>c.s.configuration.external.available;
  // APEX 자리와 일반 명단 밖의 grant 일꾼(Codex의 Sol)은 APEX 라운드 상한으로 센다.
  c.apexCounted=owner=>owner===apexMember(c.s.configuration)||(owner!=='lead'&&CAP[owner]===undefined);
  c.budget=owner=>c.apexCounted(owner)?(c.s.apex_rounds??0)<APEX_ROUND_CAP:c.s.attempts[owner]<CAP[owner];
  // 옵트인 작업의 Sonnet/Sol은 승인 없는 자동 후보가 아니다. 예산이 남아도 구현 라운드를 열지 않는다.

  // 배치 판단은 실행 파일 존재만 확인한다. 도움말 프로브의 일시적 실패로 예산을 버리지 않는다.
  const installMemo=new Map();
  // 이 작업에서 이미 샌드박스에 막혔거나 사용량·요금 한도에 걸린 CLI. 같은 CLI의 일꾼·리뷰어는 이 작업 동안 쓰지 않는다.
  c.cliBlocked=name=>{
    const cli=MEMBERS[name]?.binary;
    if(!cli)return null;
    // 계정 정지 기록은 작업이 아니라 이 컴퓨터 단위다. 운영자가 풀 때까지 모든 작업에서 그 CLI를 쓰지 않는다.
    const banned=suspension(cli);
    if(banned)return suspensionMessage(cli,banned);
    if(!c.s?.task_id)return null;
    let files=[];try{files=fs.readdirSync(c.taskdir()).filter(f=>/^sandbox-failure-\d+\.json$/.test(f)||LIMIT_FAILURE_FILE.test(f)).sort();}catch{return null;}
    for(const f of files){
      let r;try{r=read(path.join(c.taskdir(),f));}catch{continue;}
      if(r?.cli!==cli)continue;
      return f.startsWith('limit-')
        ?`ADAPTER_UNAVAILABLE: PROVIDER_LIMIT: ${r.executor} hit a usage or rate limit in round ${r.round} (${f}), so ${cli} workers and reviewers are skipped for the rest of this task`
        :`ADAPTER_UNAVAILABLE: CODEX_WINDOWS_SANDBOX: ${r.executor} round ${r.round} was blocked by the Codex Windows sandbox (${f}), so ${cli} workers are skipped for the rest of this task`;
    }
    return null;
  };
  c.installError=name=>{
    const blocked=c.cliBlocked(name);
    if(blocked)return blocked;
    if(!installMemo.has(name)){
      try{
        const a=adapter(name);
        resolveExecutable(name,a.binary());
        // 설치돼 있어도 이 PC에서 실제로 일을 못 하면(Codex의 Windows 샌드박스가 프로세스를 못 띄움 등) 설치 안 된 것과 같이 다룬다.
        a.preflight?.({root:c.root});
        installMemo.set(name,null);
      } catch(err){
        installMemo.set(name,err.message);
      }
    }
    return installMemo.get(name);
  };
  // 예산이 남아 있고 설치도 돼 있어서 실제로 일을 시킬 수 있는 일꾼.
  c.canWork=name=>{
    if(!vendorAllowed(c.s.configuration,name))return false;
    if(c.s?.configuration?.review?.strategy==='lead-gated-adaptive'&&grantOnly(c.s.configuration).includes(name)){
      const grant=c.s.implement_grant;
      return !!(c.budget(name)&&grant&&grant.executor===name&&grant.role==='implement'&&grant.round==null&&grant.set_by==='controller'&&!c.installError(name));
    }
    if(!automaticImplementer(c.s.configuration,name)&&!(reservedMembers(c.s.configuration).includes(name)&&explicitImplementation(c.s,name)))return false;
    return c.budget(name)&&!c.installError(name);
  };
  c.unavailable=()=>Object.fromEntries(c.pool().map(e=>[e,c.installError(e)]).filter(([,message])=>message));
  c.idleWorkers=()=>c.pool().filter(c.canWork);
  // 일꾼이 하나라도 남아 있으면 리드 takeover는 금지.
  // 지시형 테이크오버(lead-directed takeover)를 맡을 수 있는 일꾼. 예산은 리드의 테이크오버 1회분을 쓰므로 일꾼 예산은 보지 않는다.
  // 팀 파일에서 뺀 일꾼, 허용되지 않은 회사, 설치나 실행이 안 되는 일꾼은 뺀다. 리드 계열을 위해 남겨 둔 일꾼(reserved)은 뒤로 보낸다.
  c.directedCandidates=()=>{
    const conf=c.s.configuration,reserved=reservedMembers(conf);
    const order=name=>(reserved.includes(name)?100:0)+(DIRECTED_ORDER.indexOf(name)+1||50);
    return EXECUTORS.filter(n=>vendorAllowed(conf,n)&&!excludedMembers(conf).includes(n)&&!c.installError(n)).sort((x,y)=>order(x)-order(y));
  };
  c.takeoverOrBlocked=()=>{
    const allowed=c.s.configuration.lead_takeover&&c.budget('lead')&&!c.idleWorkers().length;
    return allowed?'TAKEOVER_REQUIRED':'BLOCKED';
  };
  // 현재 일꾼이 소진되거나 반복 실패하면: 다른 일꾼 → 같은 일꾼 재시도 → 리드 takeover → BLOCKED 순.
  c.exhausted=()=>{
    if(c.s.owner==='lead')return 'BLOCKED';
    if(c.pool().some(e=>e!==c.s.owner&&c.canWork(e)))return 'ALTERNATIVE_REQUIRED';
    if(c.canWork(c.s.owner))return 'REDO';
    return c.takeoverOrBlocked();
  };
  // 작업 전체의 범위. 시작 brief와 지금까지 라운드 brief의 경로를 합친 것에 리드가 허용한 예외를 더한다.
  c.allowedPaths=()=>{
    const paths=[];
    const briefs=[c.optional('initial-brief.json'),...Array.from({length:c.s.iteration},(_,i)=>c.optional(`brief-${i+1}.json`))];
    for(const b of briefs)paths.push(...(b?.scope?.paths??[]));
    return [...paths,...c.exceptionPaths()];
  };
  // 리드가 받아들인 범위 밖 경로. 공유 git 설정 예외는 받아들인 뒤에 명령을 실행하는 항목이 생기면 더는 인정하지 않는다
  // (예외가 "그 파일은 앞으로 무엇이 들어와도 된다"가 되면 안 된다). 이 검사는 git 설정 예외가 있을 때만 git을 부른다.
  c.exceptionPaths=()=>{
    const paths=(c.s.scope_exceptions??[]).map(e=>e.path);
    if(!paths.some(p=>GIT_CONTROL_EXCEPTIONS.has(p)))return paths;
    return gitConfigRisk(c.root).length?paths.filter(p=>!GIT_CONTROL_EXCEPTIONS.has(p)):paths;
  };
  c.inScope=(file,paths)=>paths.some(p=>file===p||file.startsWith(p+'/'));
  // 최초 기준선(init 시점)과 비교해 허용 범위 밖에 있는 변경 파일.
  c.outsideBaseline=snap=>{
    const baseline=read(path.join(c.taskdir(),'baseline.json'));
    const allowed=c.allowedPaths();
    return changes(baseline,snap).filter(f=>!c.inScope(f,allowed));
  };
  // 배치 순서에서 방금 반려된 일꾼 다음부터 돌아가며 후보를 늘어놓는다(자기 자신은 맨 끝).
  c.rotation=()=>{
    const order=[...new Set([...c.s.routing.candidates,...c.pool()])].filter(e=>c.pool().includes(e));
    const at=order.indexOf(c.s.owner);
    return [...order.slice(at+1),...order.slice(0,at+1)];
  };
  return c;
}

const memoryOn=c=>!!workspaceOf(c.s.configuration);

// 작업이 끝나면(CLOSE/BLOCKED) 실패→원인→수정→검증 흐름을 기억 후보로 뽑아 장부에 올린다.
function harvest(c) {
  if(!memoryOn(c))return;
  for(const candidate of deriveFromState(c.s,c.taskdir())){
    propose(c.root,c.s.task_id,[candidate],{role:'protocol',verified:candidate.verified});
  }
}

// 작업이 CLOSE나 BLOCKED가 된 순간 한 번 하는 정산. 어떤 경로로 끝났든(review, decide, recover, verify) 똑같이 부른다.
// 지표, 프로젝트 마일스톤, 기억 후보 순서로 하고, 하나가 실패해도 나머지는 계속한다. 실패는 숨기지 않고 상태에 남긴다.
function finalizeTask(c,outcome) {
  const s=c.s;
  let dirty=false;
  // router가 일꾼 실적을 배우는 재료다. 빠지면 학습이 조용히 멈추므로 실패를 기록한다.
  try{
    recordHostWindow(c.root,s);
    measure(c.root);
  } catch(e){
    s.metrics_error=`metrics not recorded: ${e.message}`;
    dirty=true;
  }
  if(s.project){
    try{
      if(settleTask(s.project.source_root??c.root,s.task_id,outcome,c.root)==='checkpoint_due'){
        notify(`HyperFusion ${s.project.name}`,`milestone ${s.project.milestone} finished; checkpoint report due`,{priority:'high'});
      }
    } catch(e){
      s.project_error=`project milestone not updated: ${e.message}`;
      dirty=true;
    }
  }
  // 선택 기능이라 마지막에 한다. 실패해도 위 정산에는 영향이 없다.
  try{
    harvest(c);
  } catch(e){
    s.memory_error=`memory candidates not extracted: ${e.message}`;
    dirty=true;
  }
  if(dirty)c.save();
}

// 리드가 판단해야 하는 단계로 넘어갈 때 알린다.
const NEEDS_LEAD=['BLOCKED','TAKEOVER_REQUIRED','DECISION_REQUIRED','LEAD_DECISION_REQUIRED'];

function afterTransition(c,before) {
  const s=c.s;
  if(!s||s.schema_version!==SCHEMA_VERSION||s.phase===before)return;
  if(['CLOSE','BLOCKED'].includes(s.phase)){s.ended_at=new Date().toISOString();c.save();}
  if(s.phase==='CLOSE')finalizeTask(c,'closed');
  if(s.phase==='BLOCKED')finalizeTask(c,'blocked');
  if(NEEDS_LEAD.includes(s.phase)){
    notify(`HyperFusion ${s.task_id}`,`needs the lead: ${s.phase} after ${s.owner} round ${s.iteration}`,{priority:'high'});
  }
}

// ── init ────────────────────────────────────────────────────────────

function init(c,input) {
  const observedHooks=hookObservation(c.root);
  let configuration=config(c.root);

  // 프로젝트가 있으면 사용자가 승인한 팀으로, 현재 마일스톤에 계획된 작업만 시작한다.
  const bindingFile=controlPath(c.root,'workflow-parent.json');
  const binding=fs.existsSync(bindingFile)?read(bindingFile):null;
  const projectRoot=binding?.source_root??c.root;
  const project=loadProject(projectRoot);
  if(binding&&(binding.task_id!==input.task_id||project?.status!=='ACTIVE'))throw Error('WORKFLOW: worktree binding is not active');
  let projectTask=null;
  if(project&&project.status!=='COMPLETE'){
    if(project.status!=='ACTIVE'){
      throw Error('PROJECT_NOT_APPROVED: show the team report to the user and record their approval (project.mjs approve)');
    }
    assertWorkflow(projectRoot,project);
    const milestone=activeMilestone(project);
    if(!milestone){
      const due=project.milestones.find(m=>['checkpoint_due','reported'].includes(m.status));
      throw Error(due
        ?`PROJECT_CHECKPOINT_PENDING: ${due.id} is finished; report the checkpoint and record the user's ack`
        :'No active milestone');
    }
    const planned=milestone.tasks.find(t=>t.id===input.task_id);
    if(!planned){
      const open=milestone.tasks.filter(t=>t.status==='planned').map(t=>t.id).join(', ')||'none';
      throw Error(`Task ${input.task_id} is not in milestone ${milestone.id}; planned: ${open} (add tasks with project.mjs amend)`);
    }
    if(project.workflow){
      assertWorkflowTask(projectRoot,project,planned.id,c.root,{reserved:!!binding});
      if(binding&&(binding.task_id!==planned.id||binding.digest!==project.workflow.digest))throw Error('WORKFLOW: invalid worktree binding');
      input=workflowInput(projectRoot,project,planned,input);
    }else if(planned.status!=='planned')throw Error(`Project task ${planned.id} is ${planned.status}`);
    configuration=teamConfig(project,configuration);
    input={task_kind:planned.kind,...(planned.difficulty?{difficulty:planned.difficulty}:{}),...input};
    input=presetTaskInput(project.preset,input);
    projectTask={...planned,milestone:milestone.id,project:project.name};
  }

  // 리드는 호스트가 정하고 작업 동안 고정한다(R7). 역할과 리뷰 정책은 이 모델로 계산한다.
  const lead=leadIdentity(c.root,configuration);
  const powers=leadPowers(lead);
  configuration={...configuration,lead_model:lead.model,...(lead.enforced?{lead:'host'}:{}),...(powers.takeover?{}:{lead_takeover:false})};
  configuration=opusSeat(configuration);
  const adaptive=configuration.review?.strategy==='lead-gated-adaptive';
  // Sol(일반 명단 밖의 grant 일꾼)은 승인 작업에서만 init이 이 이름을 받는다.
  const requested=pickExecutor(configuration,adaptive,input.executor);
  if(requested!=='auto')assertVendor(configuration,requested);
  // 예전 버전의 기록이 작업 폴더 안(.fusion)에 있으면 새 작업을 시작하지 않는다. 일꾼이 그 폴더를 고칠 수 있기 때문이다.
  if(isLegacy(c.root)){
    throw Error(`LEGACY_CONTROL_DIR: records are inside the workspace (${controlRoot(c.root)}), where workers can edit them. Run: node fusion-state.mjs migrate REPO`);
  }
  // 끝난 작업(완료, 막힘, 보관) 뒤에는 새 작업을 시작할 수 있다. 막힌 작업의 기록은 그대로 남는다.
  if(c.s&&!TERMINAL_PHASES.includes(c.s.phase))throw Error('Existing unfinished task; inspect/recover');
  const assignment=takeAssignment(configuration,input);
  const delegation=takeDelegation(configuration,assignment,input);
  const redoDelegation=takeRedoDelegation(configuration,assignment,input);
  const reconciliation=takeReconciliation(input);
  if(!powers.delegation&&(delegation||redoDelegation))throw Error(`DELEGATION: a grade ${lead.grade} lead (${lead.host}, ${lead.model}) cannot grant delegated approval; run the task without delegation or verify the host hooks`);
  const grant=initialGrant(assignment);
  if(grant&&requested!==grant.executor&&requested!=='auto')throw Error(`ROLE_GATE: ${assignment.strategy} starts with ${display(grant.executor)}`);
  const gated=grantOnly(configuration).includes(requested);
  if(adaptive&&gated&&grant?.executor!==requested)throw Error(requested===apexMember(configuration)?`ROLE_GATE: ${display(requested)} implements only an APEX round`:`ROLE_GATE: ${display(requested)} needs an unconsumed controller implement grant`);
  if(gated&&!grant&&!automaticImplementer(configuration,requested))throw Error(`ROLE_GATE: ${display(requested)} requires adaptive controller authorization`);
  if(input&&Object.hasOwn(input,'design'))throw Error('DESIGN: the init brief cannot carry a design; record it with the design command in PLAN');
  input=contract.brief(input);
  const readOnly=readOnlyPlan(input.read_only,input.scope);
  for(const job of readOnly?.subtasks??[]){
    if(projectTask&&!project.team.some(t=>t.member===job.executor))throw Error('READ_ONLY_PLAN: executor is not on the approved project team: '+job.executor);
    if(!configuration.external.available.includes(job.executor)&&!configuration.review.reviewers.includes(job.executor))throw Error('READ_ONLY_PLAN: executor is not enabled: '+job.executor);
    assertVendor(configuration,job.executor);
  }
  if(input.verification)checkPreserve(c.root,input);
  const limits=validateLimits({...configuration.limits,...validateLimits(input.limits)});
  if(readOnly?.subtasks.length&&!limits.max_wall_ms)throw Error('READ_ONLY_PLAN: planned subtasks require a task wall-time limit');
  if(c.writerHeld())throw Error('Existing writer; recover first');
  const pendingDir=path.join(c.dir,'tasks',input.task_id);
  if(fs.existsSync(pendingDir)){
    // benchmark start may reserve only usage metadata before implementation.
    // A previously initialized task still has other artifacts and cannot reuse
    // its ID. This exception never authorizes reuse of a completed window.
    const windowPath=path.join(pendingDir,'host-usage-window.json');
    const window=fs.existsSync(windowPath)?read(windowPath):null;
    const files=fs.readdirSync(pendingDir);
    if(window?.benchmark?.arm!=='hyperfusion'||window?.benchmark?.case_id!==input.task_id||window.ended_at
      ||files.some(n=>!['host-usage-window.json','lead-usage.json'].includes(n)))throw Error('Task ID already used');
  }

  // auto면 router가 고르고, 명시 지정이면 그 일꾼을 맨 앞에 두고 router 순서를 예비로 붙인다.
  let routing;
  if(requested==='auto'){
    routing={mode:'auto',...route(c.root,configuration,input)};
  } else {
    const suggestion=route(c.root,configuration,input,{probe:false});
    routing={
      mode:'explicit',...suggestion,executor:requested,
      candidates:[requested,...suggestion.candidates.filter(e=>e!==requested)],
      reason:`lead override; router suggested ${suggestion.executor} (${suggestion.reason})`
    };
  }

  if(grant){
    const rest=routing.candidates.filter(e=>e!==grant.executor&&!grantOnly(configuration).includes(e));
    routing={...routing,mode:'authorized',executor:grant.executor,candidates:[grant.executor,...rest],reason:`controller implement grant for ${grant.executor}; ${routing.reason}`};
  } else if(adaptive){
    const gatedNames=grantOnly(configuration);
    const candidates=routing.candidates.filter(e=>!gatedNames.includes(e));
    const executor=candidates.includes(routing.executor)?routing.executor:candidates[0];
    if(!executor)throw Error('ADAPTER_UNAVAILABLE: no routed executor is installed');
    routing={...routing,executor,candidates,reason:gatedNames.includes(routing.executor)?`${routing.reason}; ${gatedNames.join(' and ')} are not automatic implementers`:routing.reason};
  }
  const executor=routing.executor;
  const delegable=delegableOwners(configuration);
  if(delegation&&!delegable.includes(executor))throw Error(`DELEGATION: ${executor} is not an automatic implementer; delegate only ${orList(delegable)} rounds`);
  if(redoDelegation&&!delegable.includes(executor))throw Error(`REDO_DELEGATION: ${executor} is not an automatic implementer; delegate rejections only for ${orList(delegable)} rounds`);
  const base=snapshot(c.root);
  c.s={
    schema_version:SCHEMA_VERSION,architecture:ARCHITECTURE,package_version:VERSION,configuration,routing,limits,...(readOnly?{read_only:readOnly}:{}),
    initial_executor:executor,active_executor:executor,owner:null,
    attempts:Object.fromEntries([...EXECUTORS,'lead'].map(e=>[e,0])),
    sessions:Object.fromEntries(EXECUTORS.map(e=>[e,null])),
    task_id:input.task_id,phase:'PLAN',communication_language:'en',hook_observation:observedHooks,
    hooks_observed:observedHooks.hooks_observed,warnings:[observedHooks.warning,lead.warning].filter(Boolean),lead_identity:lead,
    ...(assignment?{assignment,review_preview:{...planReview(executor,assignment),provisional:true}}:{}),
    ...(delegation?{delegation}:{}),
    ...(redoDelegation?{redo_delegation:redoDelegation}:{}),
    ...(reconciliation?{reconciliation}:{}),
    ...(grant?{implement_grant:grant}:{}),
    lead:configuration.lead,lead_target_model:configuration.lead_model,lead_model:null,
    iteration:0,base_commit:base.head,baseline_dirty:!!base.status,
    writer:null,reviews:[],escalations:[],result_failures:0,started_at:new Date().toISOString(),
    ...(projectTask?{project:{name:projectTask.project,milestone:projectTask.milestone,task:projectTask.id,...(project.workflow?{workflow_digest:project.workflow.digest,source_root:projectRoot}:{})}}:{})
  };
  if(acceptanceBaseline(c,input,base)===false)return c.s;
  if(staticBaseline(c,input,base)===false)return c.s;
  // 보존 작업은 수정 전에도 통과하는 명령이어야 한다. 실패하는 명령이면 보존이 아니라 red-first 작업이다.
  if(isPreserve(input)&&c.s.acceptance_baseline?.status!=='green-acknowledged'){
    throw Error('VERIFICATION: a preserve task needs acceptance_commands that already pass on the untouched tree; these fail, so use red-first (drop verification and acceptance_baseline_green)');
  }
  c.art('initial-brief.json',input);
  c.art('hook-observation.json',c.s.hook_observation);
  c.art('baseline.json',base);
  if(assignment)c.art('assignment.json',assignment);
  if(delegation)c.art('delegation.json',delegation);
  if(redoDelegation)c.art('redo-delegation.json',redoDelegation);
  if(reconciliation)c.art('reconciliation-grant.json',reconciliation);
  if(readOnly)c.art('read-only-plan.json',readOnly);
  if(grant)c.art(`implement-grant-${grant.revision}.json`,grant);
  c.save();
  try{recordHostWindow(c.root,c.s);}catch(e){c.s.host_usage_error='host usage binding unavailable';c.save();}

  if(projectTask){
    const p=loadProject(projectRoot);
    const task=p.milestones.flatMap(m=>m.tasks).find(t=>t.id===projectTask.id);
    task.status='active';
    task.started_at=c.s.started_at;
    saveProject(projectRoot,p);
  }
  return c.s;
}

// ── archive / status ────────────────────────────────────────────────

function archive(c,input) {
  const s=c.s;
  if(input.quiescent!==true||typeof input.reason!=='string'||!input.reason.trim()){
    throw Error('Archive requires stopped processes and a reason');
  }
  if(c.writerHeld())assertLease(c.root,input.token);
  // 막혔거나 끝난 작업을 정리하는 것이면 프로젝트에는 그 결과를 그대로 남긴다.
  const outcome={BLOCKED:'blocked',CLOSE:'closed'}[s.phase]??'archived';
  c.art(`archive-${crypto.randomUUID()}.json`,{reason:input.reason,previous:s,current:snapshot(c.root)});
  if(c.writerHeld())release(c.root,input.token);
  s.writer=null;
  fs.rmSync(acceptanceMarker(c),{force:true});
  s.phase='ARCHIVED';
  c.save();
  if(s.project)settleTask(s.project.source_root??c.root,s.task_id,outcome,c.root);
  return s;
}

function status(c,input={}) {
  const s=c.s;
  const remaining=Object.fromEntries(Object.keys(CAP).map(k=>[k,CAP[k]-s.attempts[k]]));
  if(input.summary===true&&input.monitor===true)throw Error('status summary and monitor are separate views');
  // 감시는 작업 단계와 별개다. 성공을 선언하지 않고, summary 계약에도 필드를 넣지 않는다.
  if(input.monitor===true)return {task_id:s.task_id,monitors:readRoundMonitors(c.taskdir()),declares_success:false};
  if(input.summary===true)return {task_id:s.task_id,phase:s.phase,owner:s.owner,remaining,next_action:nextAction(s.phase,!!s.open_consult,s),
    ...(s.acceptance?{acceptance:{round:s.acceptance.round,stage:s.acceptance.stage,status:s.acceptance.status}}:{})};
  return {
    ...s,
    lease_present:c.writerHeld(),
    current_digest:snapshot(c.root).digest,
    remaining:Object.fromEntries(Object.keys(CAP).map(k=>[k,CAP[k]-s.attempts[k]])),
    consult_remaining:CONSULT_CAP-(s.consult_runs??0),
    // 설정에는 있지만 이 PC에 설치되지 않았거나 플래그가 맞지 않는 일꾼. 배치와 takeover 판단에서 빠진다.
    unavailable:c.unavailable(),budget:budgetStatus(c.root,s)
  };
}

// 이번 라운드 변경 파일 중 위험 경로(review.risk_paths)에 맞는 것. 컨트롤러 기록(validation)으로만 계산한다.
// init 때 고정된 설정을 쓰므로 일꾼이 저장소 설정을 고쳐도 바뀌지 않는다.
function roundRisk(c) {
  const s=c.s,globs=s.configuration.review?.risk_paths??[];
  if(!s.iteration)return [];
  const changed=taskChangeEvidence(c.taskdir(),s).changed;
  const res=globs.map(globRegex);
  return [...new Set([...changed.filter(f=>res.some(re=>re.test(f))),...(s.acceptance_test_changes??[])])].sort();
}

// ── 상담(advisor / committee)과 위임 리뷰 ────────────────────────────

// 리뷰어가 보는 일꾼 결과. 사실(상태, 바꾼 파일)과 일꾼이 스스로 인정한 미해결 항목만 남기고 나머지 주장은 뺀다.
const REVIEW_SUBJECT_KEYS=['status','files_changed','unresolved','needs_lead_decision'];
function reviewSubject(raw) {
  if(!raw)return null;
  const kept=Object.fromEntries(REVIEW_SUBJECT_KEYS.filter(k=>k in raw).map(k=>[k,raw[k]]));
  return {...kept,claims_withheld:Object.keys(raw).filter(k=>!REVIEW_SUBJECT_KEYS.includes(k)&&!['task_id','round'].includes(k)).sort()};
}

function consult(c,input) {
  const s=c.s;
  const mode=input.mode;
  if(!['advisor','committee','review'].includes(mode))throw Error('Consult mode must be advisor, committee or review');
  if(c.writerHeld())throw Error('Writer still present; recover');
  if(s.read_only&&JSON.stringify(c.optional('read-only-plan.json'))!==JSON.stringify(s.read_only))throw Error('READ_ONLY_PLAN: frozen record mismatch');
  const selected=selectReadOnly(s,input);

  assertBudget(c.root,s);
  if(mode==='review'){
    input={question:`Review round ${s.iteration} by ${s.owner} against every success criterion and give the verdict.`,...input};
    if((s.review_runs?.[s.iteration]??0)>=REVIEW_RUNS_PER_ROUND){
      throw Error(`Delegated review cap reached for round ${s.iteration}; review it yourself`);
    }
  }
  if(typeof input.question!=='string'||!input.question.trim())throw Error('Consult requires a concrete question');
  if(input.focus!==undefined&&!(Array.isArray(input.focus)&&input.focus.every(x=>typeof x==='string')))throw Error('Invalid focus');
  const adaptive=mode==='review'&&s.configuration.review.strategy==='lead-gated-adaptive';
  let adaptivePlan=null;
  let size=mode==='committee'?2:1;
  if(selected)size=selected.length;
  const explicit=input.executors!==undefined;
  let picks,panel=null;
  if(s.phase==='LEAD_DECISION_REQUIRED'){
    // 게이트에서 다시 위임할 수 있는 건 리뷰어가 끝내지 못한 자리(한도·장애)와, 리드가 다시 보고 싶은 반려다.
    // 반려는 리드가 사유를 적고 다른 모델에게 다시 맡길 수 있다(구현자 제외, 같은 리뷰어 재사용 금지).
    const records=s.review_results?.[s.iteration]??[];
    const reopenable=explicit&&typeof input.substitution_reason==='string'&&input.substitution_reason.trim()&&records.some(r=>r.ok&&!r.superseded&&r.verdict!=='pass');
    if(!adaptive||!(records.some(r=>!r.ok)||reopenable))throw Error('Invalid phase LEAD_DECISION_REQUIRED for delegate-review: no mandatory reviewer failed this round; to get a second opinion on a rejection, name executors with a substitution_reason');
  }
  if(adaptive){
    const recorded=c.optional('assignment.json');
    if(!sameAssignment(recorded,s.assignment))throw Error('ADAPTIVE_REVIEW: assignment does not match the controller record');
    adaptivePlan=planReview(s.owner,s.assignment,{risk:roundRisk(c)});
    if(adaptivePlan.reviewers.length===1&&adaptivePlan.reviewers[0]==='lead'){
      throw Error('ADAPTIVE_REVIEW: this round requires a direct lead review; delegated reviewers are refused');
    }
    if(adaptivePlan.reviewers.includes(s.owner))throw Error('ADAPTIVE_REVIEW: self-review is refused');
    // 끝난 리뷰는 남기고, 빈 자리만 기본 리뷰어나 리드가 고른 다른 모델로 채운다.
    const records=(s.review_results?.[s.iteration]??[]).filter(r=>r.ok&&!r.superseded);
    // 반려한 리뷰어(근거가 있어도)는 리드가 이름과 사유를 적으면 다른 모델로 교체할 수 있다. 교체된 판정은 지우지 않고 superseded로 남긴다.
    const replaces=explicit&&typeof input.substitution_reason==='string'&&input.substitution_reason.trim()&&s.phase==='LEAD_DECISION_REQUIRED'
      ?records.filter(r=>r.verdict!=='pass').map(r=>r.executor):[];
    const kept=records.filter(r=>!replaces.includes(r.executor)).map(r=>r.executor);
    const reviewed=(s.review_results?.[s.iteration]??[]).filter(r=>r.ok).map(r=>r.executor);
    panel=panelSeats(adaptivePlan,{asked:explicit?input.executors:undefined,kept,reviewed,failed:[...(s.review_failed?.[s.iteration]??[]),...replaces],reason:input.substitution_reason});
    panel.replaces=replaces;
    for(const e of panel.reviewers)if(!REVIEWERS.includes(e))throw Error('Consult executors must be named from '+REVIEWERS.join(', '));
    picks=panel.reviewers;
    size=picks.length;
  }
  if(mode!=='review'&&(s.consult_runs??0)+size>CONSULT_CAP){
    throw Error(`Consult cap reached (${CONSULT_CAP} member runs per task)`);
  }

  // 상담·리뷰에는 구현 일꾼 외에 리뷰 전용 인력(Sol)도 부를 수 있다.
  const hire=e=>{
    if(e==='auto'||!REVIEWERS.includes(e))throw Error('Consult executors must be named from '+REVIEWERS.join(', '));
    if(!c.pool().includes(e)&&!s.configuration.review.reviewers.includes(e)){
      throw Error('Not enabled in external.available or review.reviewers: '+e);
    }
    return e;
  };
  // adaptive는 위에서 필수 리뷰어를 정했다. 설정 목록으로 빼거나 순서를 바꾸지 않는다.
  if(selected){picks=selected.map(t=>hire(t.executor));}
  else if(!adaptive&&explicit){
    if(!Array.isArray(input.executors)||input.executors.length!==size||new Set(input.executors).size!==size){
      throw Error(`${mode} needs ${size} distinct executor(s)`);
    }
    picks=input.executors.map(hire);
    // 자기 작업은 자기가 리뷰하지 않는다.
    if(mode==='review'&&picks.includes(s.owner)){
      throw Error(`${s.owner} implemented round ${s.iteration}; pick a different reviewer`);
    }
  } else if(!adaptive&&mode==='review'){
    const failed=s.review_failed?.[s.iteration]??[];
    picks=s.configuration.review.reviewers.filter(e=>e!==s.owner&&!failed.includes(e));
  } else if(!adaptive){
    // 기본: 방금 일한 일꾼은 뒤로. 자기 작업을 자기가 검사하지 않게 하고, 위원회는 서로 다른 모델로 꾸린다.
    const order=[...new Set([...s.routing.candidates,...c.pool()])].filter(e=>c.pool().includes(e));
    picks=[...order.filter(e=>e!==s.owner),...order.filter(e=>e===s.owner)];
  }

  const members=[];
  for(const e of picks){
    if(members.length===size)break;
    if(!vendorAllowed(s.configuration,e)){if(explicit||adaptive)assertVendor(s.configuration,e);continue;}
    // 이 작업에서 한도에 걸린 CLI의 리뷰어는 건너뛴다(기본 순서의 다음 리뷰어로). 리드가 직접 고른 경우는 거절한다.
    const limited=c.cliBlocked(e);
    if(limited&&/PROVIDER_LIMIT|ACCOUNT_SUSPENDED/.test(limited)){if(explicit||adaptive)throw Error(limited);continue;}
    // 팀 파일의 자리 제한. 자동 선택은 건너뛰고, 리드가 고르거나 필수 리뷰어면 거절한다(리뷰어 수를 줄이지 않는다).
    const seat=mode==='review'?'review':'consult';
    if(!seatAllowed(s.configuration,e,seat)){if(explicit||adaptive)throw Error(seatRefusal(e,seat));continue;}
    let cli;
    try{cli=adapter(e).probe(s.configuration.executors[e]??{},{fresh:true});adapter(e).preflight?.({root:c.root});}
    catch(err){if(explicit||adaptive)throw err;continue;}
    members.push({member:'m'+(members.length+1),executor:e,cli});
  }
  if(members.length<size){
    const who=mode==='review'?`reviewer other than ${s.owner}`:'worker(s)';
    throw Error(`ADAPTER_UNAVAILABLE: ${mode} needs ${size} installed ${who}`);
  }

  const id='c'+((s.consults?.length??0)+1);
  const n=s.iteration;
  const latest=c.optional(`brief-${n}.json`)??c.optional('initial-brief.json');
  const consultBase=snapshot(c.root);
  const cumulative=taskChangeEvidence(c.taskdir(),s,consultBase);
  const changed=cumulative.changed;
  // 읽기 전용 위원(Sonnet은 Bash도 없다)이 diff를 볼 수 있게 직접 넣어 준다. 새 파일은 목록만 있으므로 직접 읽어야 한다.
  const diff=changed.length?git(c.root,['diff',...SAFE_DIFF,'HEAD','--',...changed]):'';
  // 리뷰어에게는 작성자의 주장(요약, 테스트 통과 보고, 위험 평가)과 이전 리뷰어의 판정·사유를 주지 않는다.
  // 결론을 건네면 결론의 승인이 돌아온다. 테스트 결과는 컨트롤러가 직접 돌린 controller_acceptance로 본다.
  // 상담(advisor, committee)은 원인 분석에 작업 경과가 필요하므로 그대로 준다.
  const raw=n?c.optional(`raw-result-${n}.json`):null;
  const acceptanceTests=acceptanceTestsContext(c.root,c.optional('initial-brief.json'));
  const context={
    round:n,last_worker:s.owner,last_result:mode==='review'?reviewSubject(raw):raw,changed_files:changed,
    round_changed_files:n?(c.optional(`validation-${n}.json`)?.changed??[]):[],unattributed_changes:cumulative.unattributed_changes,
    ...(n?{controller_acceptance:acceptanceContext(c,latest,consultBase)}:{}),
    // 위임 리뷰어는 보호된 수용 테스트 본문도 본다. 테스트는 diff 밖이라 따로 주지 않으면 읽지 않는다.
    ...(mode==='review'&&acceptanceTests?{acceptance_tests:acceptanceTests}:{}),
    recent_reviews:s.reviews.slice(-3).map(r=>mode==='review'?{owner:r.owner,round:r.round,blocking_criteria:r.blocking_criteria}
      :{owner:r.owner,round:r.round,verdict:r.verdict,blocking_criteria:r.blocking_criteria,rationale:r.rationale}),
    ...(mode==='review'&&earlierFindings(s)?{earlier_findings:earlierFindings(s)}:{}),
    ...contractCorrections(c,n),
    // 리드 설계(design-packet.mjs)는 계약의 일부라 리뷰어·상담 위원 모두에게 준다.
    ...(s.design?{design:recordedDesign(c)}:{})
  };

  // 모든 위원의 dispatch를 먼저 만든다. 하나라도 실패하면(예: Windows 명령줄 길이) 상태를 바꾸지 않는다.
  const manifests={};
  const requests=members.map((m,index)=>{
    const a=adapter(m.executor);
    const max=Math.min(CONTEXT_DIFF_MAX,a.contextDiffMax??Infinity),cut=diff.length>max;
    const memberContext={...context,diff:diff.slice(0,max),diff_truncated:cut,
      diff_note:'git diff HEAD of all net task changes since base-1, including recovered/inter-round changes; review every changed file. unattributed_changes are not verified worker contributions. Pre-existing dirty content can appear in the HEAD diff; base-1 is the task baseline. Untracked new files are not shown, read them directly'
        +(cut?`. The diff was cut at ${max} characters: read the rest of each changed file directly (or run git diff HEAD -- <file>) before judging it`:'')};
    const brief={
      task_id:s.task_id,round:n,repo_root:c.root,lead_model:s.configuration.lead_model,objective:latest.objective,scope:selected?{...latest.scope,paths:selected[index].paths}:latest.scope,
      constraints:latest.constraints,success_criteria:latest.success_criteria,allowed_actions:['read'],
      ...(latest.prior_experience?{prior_experience:latest.prior_experience}:{}),
      consult:{id,mode,member:m.member,question:input.question,focus:selected?.[index]?.focus??input.focus??[],context:memberContext,
       work_manifest:manifests[m.member]=workManifest({mode,member:m.member,scope:latest.scope,focus:input.focus,digest:consultBase.digest,subtask:selected?.[index],workflowDigest:s.project?.workflow_digest})}
    };
    const d=a.dispatch(brief,{token:'consult',owner:m.executor},{
      session:a.newSession(),resume:false,probe:m.cli,
      promptFile:path.join(c.taskdir(),`prompt-consult-${id}-${m.member}.txt`),
      options:consultExecutorOptions(s.configuration,m.executor,{reasoning_effort:panel?.effort?.[m.executor],mode})
    });
    return [m.member,{transport:'executor-cli',kind:'consult',executor:m.executor,...d,task_id:s.task_id,consult_id:id,member:m.member}];
  });

  const base=snapshot(c.root);
  if(base.digest!==consultBase.digest)throw Error('READ_ONLY_PLAN: tree changed while preparing consult');
  let storedPlan=null;
  if(adaptive){
    storedPlan={version:1,task_id:s.task_id,round:n,owner:s.owner,criticality:adaptivePlan.criticality,strategy:adaptivePlan.strategy,review_policy:adaptivePlan.review_policy,reviewers:[...adaptivePlan.reviewers],effort:adaptivePlan.effort,risk:adaptivePlan.risk,revision:s.assignment.revision,baseline_digest:base.digest};
    const prior=c.optional(`review-plan-${n}.json`);
    if(prior){
      if(!samePlan(prior,storedPlan)||prior.baseline_digest!==base.digest)throw Error('ADAPTIVE_REVIEW: frozen review plan does not match this round snapshot');
    }else c.art(`review-plan-${n}.json`,storedPlan);
    // 파일의 계획은 기본 리뷰어로 고정하고, 이번 위임에서 실제로 앉힌 리뷰어는 따로 남긴다.
    storedPlan={...storedPlan,reviewers:[...panel.reviewers],effort:panel.effort,planned:[...adaptivePlan.reviewers],kept:panel.kept,substitutes:panel.substitutes,substitution_reason:panel.substitution_reason,...(panel.replaces?.length?{replaces:panel.replaces}:{})};
  }
  const roster=members.map(({member,executor})=>({member,executor}));
  const execution={revision:1,slots:s.read_only?.slots??2,manifests,prompt_hashes:Object.fromEntries(requests.map(([member,request])=>[member,hash(request.prompt)]))};
  c.art(`consult-${id}-base.json`,base);
  for(const [member,request] of requests)c.art(`consult-${id}-${member}.json`,request);
  c.art(`consult-${id}.json`,{id,mode,question:input.question,focus:input.focus??[],members:roster,phase:s.phase,execution,
    ...(panel?{planned:storedPlan.planned,substitutes:panel.substitutes,substitution_reason:panel.substitution_reason}:{})});

  if(mode==='review')s.review_runs={...(s.review_runs??{}),[n]:(s.review_runs?.[n]??0)+1};
  else s.consult_runs=(s.consult_runs??0)+size;
  if(selected)s.read_only_used=[...(s.read_only_used??[]),...selected.map(t=>t.id)];
  s.hint=null;
  s.open_consult={id,mode,members:roster,digest:base.digest,started_at:new Date().toISOString(),execution,...(storedPlan?{adaptive:true,plan:storedPlan}:{})};
  c.save();
  return {
    consult_id:id,mode,members:roster,command:process.execPath,args:[BRIDGE,c.root,'--consult',id],
    next_action:'run command once, then consult-finish with quiescent:true'
  };
}

// 리드가 contract_change:true로 기록한 결정은 계약(목표·성공 기준)을 고친 것이다. 리뷰어가 고치기 전 문구로 판정하지 않게 그 사유를 넘긴다.
// 리뷰어에게 결론을 건네지 않는다는 원칙은 그대로다: 넘기는 것은 계약 정정이지 작업에 대한 판정이 아니다.
function contractCorrections(c,n) {
  const list=[];
  for(let r=1;r<=n;r++){
    const d=c.optional(`lead-decision-${r}.json`);
    if(d?.contract_change===true)list.push({round:d.round,decision:d.decision,rationale:d.rationale});
    // 리뷰어가 'decision'을 요구해 리드가 decide로 남긴 결정도 계약 해석이다. 넘기지 않으면 다음 리뷰어가 같은 지적을 다시 올려
    // 라운드마다 DECISION_REQUIRED에 멈춘다(L03 HF: Sol이 리드가 이미 정리한 두 계약 사항을 세 라운드 연속 다시 올렸다).
    const decided=c.optional(`decision-${r}.json`);
    if(typeof decided?.decision==='string'&&decided.decision.trim())list.push({round:r,decision:decided.decision.slice(0,4000),source:'lead decide'});
  }
  return list.length?{contract_corrections:list}:{};
}

// A reviewer is proven stopped by its own process-tree proof, or by a later recheck that the survivors that proof
// named have exited (executor-bridge recheckConsult). The first proof is never rewritten.
function consultStopped(c,id,member) {
  return c.optional(`quiescence-consult-${id}-${member}.json`)?.quiescent===true
    ||c.optional(`quiescence-recheck-consult-${id}-${member}.json`)?.quiescent===true;
}

function consultFinish(c,input) {
  const s=c.s;
  const open=s.open_consult;
  if(!open)throw Error('No open consult');
  if(input.quiescent!==true)throw Error('Confirm consult workers and children stopped');
  const unlock=acquireLock(path.join(c.dir,'locks/consult-execution.lock'));
  try{
  if(open.execution?.revision===1&&open.members.some(m=>fs.existsSync(path.join(c.taskdir(),`launch-consult-${open.id}-${m.member}.json`))&&!consultStopped(c,open.id,m.member)))throw Error(`PROCESS_SHUTDOWN_UNPROVEN: retain open consult; if the proof named surviving processes, run executor-bridge.mjs <repo> --recheck-consult ${open.id} to prove they have exited; otherwise confirm stopped processes and recover/archive before further work`);

  const base=read(path.join(c.taskdir(),`consult-${open.id}-base.json`));
  const now=snapshot(c.root);
  // 읽기 전용 약속을 실제로 지켰는지 전후 스냅샷으로 확인한다. 어기면 그 답변은 버린다.
  const violated=now.digest!==base.digest;
  const touched=changes(base,now);
  const results=[];
  const members=open.members.map(m=>{
    const file=path.join(c.taskdir(),`consult-result-${open.id}-${m.member}.json`);
    if(!fs.existsSync(file))return {...m,ok:false};
    if(open.execution?.revision===1&&!consultStopped(c,open.id,m.member))return {...m,ok:false,reason:'PROCESS_SHUTDOWN_UNPROVEN'};
    const r=read(file);
    if(!violated){
      results.push({...r,executor:m.executor});
      if(open.mode==='review')captureFindings(c.root,s,c.taskdir(),{file:path.basename(file),round:s.iteration,digest:open.digest,reviewer:m.executor,verdict:r.recommended_verdict,blocking:r.blocking_criteria,findings:r.findings},base);
    }
    return {
      ...m,ok:!violated,recommended_verdict:r.recommended_verdict,confidence:r.confidence,
      findings:r.findings.length,blockers:r.findings.filter(x=>x.severity==='blocker').length
    };
  });
  const record={id:open.id,mode:open.mode,members,violated,touched,finished_at:new Date().toISOString()};
  c.art(`consult-${open.id}-finish.json`,record);
  s.consults=[...(s.consults??[]),record];
  s.open_consult=null;
  if(violated){
    s.phase='RECOVERY_REQUIRED';
    s.last_errors=['Consult modified the tree: '+(touched.join(', ')||'HEAD/index')];
  }

  let applied=null;
  if(open.mode==='review'&&!violated)applied=open.adaptive?applyAdaptiveReview(c,open,results,now):applyDelegatedReview(c,open,members[0],results[0]);
  c.save();
  return {...record,results,phase:s.phase,...(applied?{review:applied}:{}),finding_summary:safeFindingSummary(s,c.taskdir())};
  }finally{unlock();}
}

// 옵트인 리뷰. 합의·불일치·누락 모두 리드 게이트에서 멈춘다. auto_apply와 adopt는 이 판정을 적용하지 않는다.
function applyAdaptiveReview(c,open,results,now) {
  const s=c.s;
  const plan=open.plan;
  const raw=read(path.join(c.taskdir(),`raw-result-${s.iteration}.json`));
  const byExecutor=new Map(results.filter(Boolean).map(r=>[r.executor,r]));
  // 앞선 위임에서 끝난 리뷰는 그대로 두고, 이번 자리의 결과를 붙인다.
  // 이번 위임이 교체한 반려는 판정에서 빼되 기록에는 superseded로 남긴다(리드 승인 때 다시 본다).
  const replaced=plan.replaces??[];
  const prior=s.review_results?.[s.iteration]??[];
  const superseded=prior.filter(r=>r.superseded||r.ok&&replaced.includes(r.executor)).map(r=>({...r,superseded:true}));
  const kept=prior.filter(r=>r.ok&&!r.superseded&&!replaced.includes(r.executor));
  const fresh=plan.reviewers.map(executor=>{
    const result=byExecutor.get(executor);
    if(!result)return {executor,ok:false,verdict:null,digest:open.digest,consult_id:open.id};
    let verdict=result.recommended_verdict;
    let blocking=Array.isArray(result.blocking_criteria)?result.blocking_criteria:[];
    let evidence=contract.rejectionEvidence(verdict,result.findings);
    if(verdict==='pass'&&!approvableResult(s,raw)){
      verdict='redo';
      blocking=['worker reported '+raw.status];
      evidence=true;
    }
    return {executor,ok:true,verdict,evidence,blocking_criteria:blocking,summary:result.summary,confidence:result.confidence,findings:result.findings??[],digest:open.digest,consult_id:open.id,
      ...((plan.substitutes??[]).includes(executor)?{substitute:true,substitution_reason:plan.substitution_reason}:{})};
  });
  const records=[...kept,...fresh];
  s.review_results={...(s.review_results??{}),[s.iteration]:[...superseded,...records]};
  const decision=aggregateVerdicts(records);
  const listed=records.map(r=>({executor:r.executor,verdict:r.verdict,digest:r.digest}));
  let recommendation=null,pass_forbidden=true,note;
  if(decision.status==='reviewer_failed'){
    const missing=records.filter(r=>!r.ok).map(r=>r.executor);
    s.review_failed={...(s.review_failed??{}),[s.iteration]:[...new Set([...(s.review_failed?.[s.iteration]??[]),...missing])]};
    note=`mandatory reviewer did not finish (${missing.join(', ')}); delegate-review again with executors other than ${s.owner} and a substitution_reason, or decide with your own diff review`;
  } else if(decision.status!=='unanimous'||records.some(r=>r.digest!==s.post_digest)){
    note='mandatory reviews disagree or the digest does not match the round; a pass is not synthesized';
  } else {
    recommendation={pass:'APPROVE',redo:'REDO',alternative:'REASSIGN_OTHER',decision:'ESCALATE'}[decision.verdict]??null;
    pass_forbidden=decision.verdict!=='pass';
    note=pass_forbidden?'the panel is not a unanimous pass; APPROVE is refused':'unanimous pass on the round digest; a lead-decision is required and APPROVE does not CLOSE';
  }
  if(superseded.length){
    note+=`; ${superseded.map(r=>r.executor).join(', ')} rejected this round and was replaced on the lead's request: APPROVE needs a substitute pass plus your own diff review and overrule_reason`;
  }
  // 위치가 있는 blocker·major 지적이 없는 반려는 추천으로 올리지 않는다. 리드가 읽고 REDO하거나 직접 리뷰 후 overrule한다.
  const unsupported=records.filter(r=>r.ok&&r.evidence===false).map(r=>r.executor);
  if(unsupported.length){
    if(records.filter(r=>r.ok&&r.verdict!=='pass').every(r=>r.evidence===false))recommendation=null;
    note+=`; rejection without file:line blocker/major evidence from ${unsupported.join(', ')} is advisory: read it, then REDO or overrule after your own diff review`;
  }
  // 반려 위임: 전원 redo이고 근거·한도 조건이 모두 맞으면 리드 대신 같은 일꾼에게 돌려보낸다. 하나라도 부족하면 이유를 남기고 게이트로 간다.
  if(decision.status==='unanimous'&&decision.verdict==='redo'&&s.redo_delegation){
    const check=autoRedoEvaluation(c,records,now);
    if(check.eligible)return autoRedo(c,records,check,open.id);
    note+=`; delegated rejection not applied (${check.unmet.join('; ')})`;
  }
  return openLeadGate(c,{recommendation,pass_forbidden,reviewers:listed,panel_status:decision.status,verdict:decision.status==='unanimous'?decision.verdict:null,consult_id:open.id,note});
}

// 반려 위임 조건을 컨트롤러 기록만으로 확인한다. 상태를 바꾸지 않는다.
// 리뷰어의 판정은 이미 전원 redo로 모였다. 여기서는 그 판정이 리드 없이 적용해도 될 만큼 근거가 있고, 권한·한도 안인지만 본다.
// now: consult-finish's snapshot of this same action (only controller code has run since).
function autoRedoEvaluation(c,records,now) {
  const s=c.s,n=s.iteration,d=s.redo_delegation,unmet=[],passed=[];
  const need=(ok,name,why)=>{(ok?passed:unmet).push(ok?name:why);return ok;};
  if(!need(sameRedoDelegation(c.optional('redo-delegation.json'),d),'redo delegation record matches','the redo delegation record does not match the controller record'))return {eligible:false,unmet,passed};
  need(sameAssignment(c.optional('assignment.json'),s.assignment)&&s.assignment?.criticality==='standard'&&s.assignment?.strategy==='external_primary','standard task','the task is not a STANDARD external_primary task');
  need(delegableOwners(s.configuration).includes(s.owner),'automatic implementer',`${s.owner} is not an automatic implementer`);
  need(gradeOf(s.owner)!=='B','A-tier owner',`${s.owner} is a B-tier worker; a rejected B-tier round goes to an A-tier worker`);
  const used=(s.auto_redos??[]).length;
  need(used<d.max_redos,'within the delegated rejection limit',`${used} delegated rejections already used (limit ${d.max_redos})`);
  need(!c.writerHeld(),'no writer','a writer is still present');
  need(now.digest===s.post_digest,'tree unchanged since the round','the tree changed after the round');
  const all=s.review_results?.[n]??[];
  need(!all.some(r=>r.superseded),'no replaced rejection','a rejection was replaced; the lead has to read it');
  const plan=planReview(s.owner,s.assignment,{risk:roundRisk(c)});
  need(!plan.reviewers.includes('lead'),'delegated reviewers exist','this round requires the lead\'s own review');
  // reviewCoverage는 pass만 센다. 여기서는 필수 자리마다 이 digest에서 끝난 판정이 있는지 본다(대체 리뷰어로 채운 자리는 리드에게).
  const finished=new Set(records.filter(r=>r.ok&&r.digest===s.post_digest&&r.executor!==s.owner).map(r=>r.executor));
  const missing=plan.reviewers.filter(e=>e!=='lead'&&!finished.has(e));
  need(!missing.length,'every mandatory review finished',`a mandatory review is missing (${missing.join(', ')})`);
  need(records.length>0&&records.every(r=>r.ok&&r.verdict==='redo'&&r.digest===s.post_digest),'every reviewer asked for redo on this digest','not every reviewer asked for redo on this round\'s digest');
  need(records.every(r=>r.evidence===true),'file:line blocker/major evidence','a rejection has no file:line blocker or major finding');
  const brief=c.optional(`brief-${n}.json`),initial=c.optional('initial-brief.json');
  const ids=new Set(criterionIds(initial?.success_criteria));
  const cited=r=>(r.blocking_criteria??[]).length>0&&r.blocking_criteria.every(x=>{const m=String(x).match(/\bAC\d+\b/gi);return !!m&&m.every(id=>ids.has(id.toUpperCase()));});
  need(records.every(cited),'every blocking criterion names a known AC','a blocking criterion does not name an AC id from the brief');
  const scope=brief?.scope?.paths??[];
  const outside=[...new Set(records.flatMap(r=>(r.findings??[]).filter(f=>f&&['blocker','major'].includes(f.severity)).map(f=>String(f.file??''))).filter(f=>!f||!c.inScope(f.replaceAll('\\','/'),scope)))];
  need(!outside.length,'findings point inside the scope',`a finding points outside scope.paths: ${outside.slice(0,3).join(', ')||'(no file)'}`);
  const changed=brief&&initial?contractChanged(initial,brief):['(brief missing)'];
  need(!changed.length,'contract unchanged',`the contract changed since init: ${changed.join(', ')}`);
  need(!repeatedCriteria(s,panelBlocking(records)).length,'no repeated rejection','the same criterion was rejected twice; the lead decides');
  const raw=c.optional(`raw-result-${n}.json`);
  need(raw?.status==='complete'&&raw.needs_lead_decision!==true,'worker reported complete','the worker did not report complete or asked for a lead decision');
  need(c.budget(s.owner),'worker round budget left',`${s.owner} has no round budget left`);
  need(!c.cliBlocked(s.owner),'worker can run here',`${s.owner} is blocked in this task (Codex Windows sandbox or a usage limit)`);
  need(!budgetStatus(c.root,s).reason,'within budget','the task budget is exhausted');
  return {eligible:unmet.length===0,unmet,passed};
}

// 컨트롤러가 반려 위임에 따라 REDO를 기록한다. 리드의 lead-decision REDO와 같은 단계로 가고, 기록에는 delegated-policy로 남긴다.
function autoRedo(c,records,check,consult_id) {
  const s=c.s,n=s.iteration,d=s.redo_delegation;
  const blocking=panelBlocking(records);
  const findings=records.flatMap(r=>Array.isArray(r.findings)?r.findings:[]);
  const rationale=`Sent back by the delegated rejection policy ${d.policy} (granted at init: ${d.reason}): every mandatory reviewer asked for redo on ${blocking.join(', ')} with file:line evidence. The lead did not read this round.`;
  const record={
    decision:'REDO',requested_decision:'REDO',rationale,baseline_digest:s.post_digest,contract_change:false,
    round:n,owner:s.owner,required_reviewer:null,next_executor:null,consumed_usage:roundUsage(c),implementation_usage:roundUsage(c),decision_usage:null,
    authority:{source:'delegated-policy',policy:d.policy,granted_by:d.granted_by,delegation_revision:d.revision,observed_model:null,model_verified:false},
    reviewers:records.map(r=>r.executor),consult_id,policy_checks:check.passed
  };
  const file=`lead-decision-${n}.json`;
  c.art(file,record);
  s.lead_decision={...record,file};
  s.reviews.push({verdict:'redo',rationale,blocking_criteria:blocking,commands_run:['delegated-rejection'],independent_diff_review:true,
    reviewed_by:'delegated-policy',lead_decision:'REDO',owner:s.owner,round:n,findings});
  s.auto_redos=[...(s.auto_redos??[]),{round:n,owner:s.owner,reviewers:records.map(r=>r.executor),blocking_criteria:blocking,
    findings:findings.filter(f=>f&&['blocker','major'].includes(f.severity)).length,file}];
  s.pending_review=null;
  s.phase='REDO';
  c.save();
  return {status:'auto_redo',decision:'REDO',authority:'delegated-policy',blocking_criteria:blocking,used:s.auto_redos.length,limit:d.max_redos,
    phase:s.phase,next_action:'begin with lead_feedback "@review" (the findings go to the same worker)'};
}

// classic의 자동 교체 규칙과 같은 판정: 같은 일꾼이 직전 반려와 같은 수용 기준(AC ID)으로 또 반려되면 교체 대상이다.
function repeatedCriteria(s,blocking) {
  const prev=s.reviews.filter(r=>r.owner===s.owner&&r.verdict!=='pass').at(-1);
  if(!prev||!blocking.length)return [];
  const before=new Set((prev.blocking_criteria??[]).flatMap(contract.criterionKeys));
  return [...new Set(blocking.flatMap(contract.criterionKeys))].filter(k=>before.has(k));
}
const panelBlocking=records=>[...new Set(records.filter(r=>r.ok&&r.verdict!=='pass').flatMap(r=>r.blocking_criteria??[]).filter(x=>typeof x==='string'&&x.trim()))];
// APEX는 외부 최상위(Opus 리드면 Sol)에 남는다. 그 밖에는 REASSIGN_OTHER로 넘길 수 있는 일꾼이 있을 때만 교체를 권한다.
// B급 일꾼이 반려되면 A급으로만 넘긴다(쓸 수 있는 A급이 없을 때만 다른 일꾼).
const swapTargets=(c,s)=>{
  if(s.owner===apexMember(s.configuration))return [];
  const all=delegableOwners(s.configuration).filter(x=>x!==s.owner&&c.pool().includes(x)&&c.canWork(x));
  const upper=gradeOf(s.owner)==='B'?all.filter(x=>gradeOf(x)==='A'):[];
  return upper.length?upper:all;
};
// 배치표 순번에서 다음 일꾼을 고른다. 방금 반려된 일꾼이 B급이면 A급을 먼저 고른다.
const promote=(owner,rotation)=>gradeOf(owner)==='B'?rotation.find(e=>gradeOf(e)==='A')??rotation[0]:rotation[0];
// 반려된 B급 라운드: 같은 일꾼 REDO 대신 A급 승급을 권하고, REDO는 리드가 이유를 남길 때만 받는다.
const promotion=(c,s)=>gradeOf(s.owner)==='B'?swapTargets(c,s).filter(x=>gradeOf(x)==='A'):[];
// 일꾼이 라운드 상한에 닿았을 때 리드에게 남은 길. 같은 일꾼 REDO는 다음 begin에서 'round cap reached'로 막히므로 후보에서 뺀다.
// 순서는 권하는 순서다: 다른 외부 일꾼 → Sonnet(승인 grant가 필요) → 리드 판단/중단.
const exhaustedOptions=(c,s)=>{
  const targets=swapTargets(c,s);
  return [...(targets.length?[`REASSIGN_OTHER (${targets.join(', ')})`]:[]),
    ...(specialistMember(s.configuration)&&s.owner!==specialistMember(s.configuration)&&s.assignment?.strategy!=='sol_apex'&&c.budget(specialistMember(s.configuration))?['REASSIGN_TO_SONNET']:[]),'ESCALATE','BLOCK'];
};

// 반려 위임으로 돌려보낸 라운드의 이력. 같은 AC가 이번 라운드에도 반려됐는지(still_rejected)를 함께 보여 준다.
function delegatedRedos(s) {
  const now=new Set(panelBlocking(s.review_results?.[s.iteration]??[]).flatMap(contract.criterionKeys));
  return s.auto_redos.map(r=>({...r,still_rejected:[...new Set(r.blocking_criteria.flatMap(contract.criterionKeys))].filter(k=>now.has(k))}));
}

// 증거 파일의 위치만 넘긴다. diff 본문이나 모델 호출은 넣지 않는다.
function leadEvidence(c,consult_id) {
  const n=c.s.iteration;
  const names=[`validation-${n}.json`,`raw-result-${n}.json`,`post-${n}.json`,`brief-${n}.json`,`review-plan-${n}.json`,`assignment.json`,`usage-${n}.json`];
  if(consult_id)names.push(`consult-${consult_id}-base.json`,`consult-${consult_id}-finish.json`);
  return names.filter(name=>fs.existsSync(path.join(c.taskdir(),name)));
}

function openLeadGate(c,{recommendation,pass_forbidden,reviewers,panel_status,verdict,consult_id,note}) {
  const s=c.s,n=s.iteration;
  const dispatch=c.optional(`dispatch-${n}.json`),brief=c.optional(`brief-${n}.json`),validation=c.optional(`validation-${n}.json`);
  const runs=collectRunUsage(c.root,s).filter(r=>r.round===n||consult_id&&r.tag.startsWith(`consult-${consult_id}-`));
  const plan=planReview(s.owner,s.assignment,{risk:roundRisk(c)});
  const coverage=reviewCoverage(plan,s.review_results?.[n]??[],s.post_digest);
  const repeated=repeatedCriteria(s,panelBlocking(s.review_results?.[n]??[]));
  if(repeated.length&&recommendation==='REDO'&&swapTargets(c,s).length){
    recommendation='REASSIGN_OTHER';
    note+=`; ${s.owner} was rejected again on ${repeated.join(', ')}, so another worker is recommended`;
  } else if(recommendation==='REDO'&&promotion(c,s).length){
    recommendation='REASSIGN_OTHER';
    note+=`; ${s.owner} is a B-tier worker, so the rejected round is promoted to an A-tier worker (${promotion(c,s).join(', ')})`;
  }
  // 샌드박스에 막혔거나 한도에 걸린 CLI의 일꾼에게 REDO를 권하지 않는다. 그대로 재시도하면 똑같이 막힌다.
  if(recommendation==='REDO'&&c.cliBlocked(s.owner)){
    recommendation=exhaustedOptions(c,s)[0].split(' ')[0];
    note+=/PROVIDER_LIMIT/.test(c.cliBlocked(s.owner))
      ?`; ${s.owner} hit a usage or rate limit, so REDO is not offered (${recommendation} instead)`
      :`; ${s.owner} was blocked by the Codex Windows sandbox, so REDO is not offered (${recommendation} instead)`;
  }
  // 상한에 닿은 일꾼에게 REDO를 권하지 않는다. lead-decision도 어차피 거절하므로 패킷 단계에서 처음부터 교체를 권한다.
  if(recommendation==='REDO'&&!c.budget(s.owner)){
    recommendation=exhaustedOptions(c,s)[0].split(' ')[0];
    note+=`; ${s.owner} has no round budget left, so REDO is not offered (${recommendation} instead)`;
  }
  const evidence=leadEvidence(c,consult_id);
  // 일꾼의 샌드박스·환경이 막아서 돌지 못한 테스트. 통과로 세지 않으므로 리드가 직접 확인할 것으로 올린다.
  const environmentFailures=(c.optional(`raw-result-${n}.json`)?.tests??[]).filter(contract.environmentFailure).slice(0,10)
    .map(t=>({command:String(t.command).slice(0,200),environment_error:String(t.environment_error).slice(0,300)}));
  const acceptance=c.optional(`acceptance-${n}-finish.json`);
  if(acceptance)evidence.push(`acceptance-${n}-finish.json`);
  // 작업 유형을 넘는 구조 변경이 있을 때만 패킷에 올린다(관측 전용: 추천과 pass 가능 여부는 바꾸지 않는다).
  const structure=c.optional(changeReportFile(n));
  const overProfile=structure&&!structure.judgement?.ok?{profile:structure.profile_declared,fits:structure.fits,
    blocked:structure.judgement.blocked.slice(0,10).map(x=>`${x.type} ${x.path}: ${x.detail}`),needs_approval:structure.judgement.needs_approval.slice(0,10).map(x=>`${x.type} ${x.path}: ${x.detail}`),
    not_measured:structure.unverified,file:changeReportFile(n)}:null;
  if(overProfile)evidence.push(changeReportFile(n));
  for(const run of runs)if(run.file)evidence.push(run.file);
  const packet={version:1,finding_summary:safeFindingSummary(s,c.taskdir()),task_id:s.task_id,round:n,owner:s.owner,model:dispatch?.cli?.model??null,
    effort:implementDispatch(s,s.owner).options.reasoning_effort??null,criticality:s.assignment?.criticality??'standard',
    base_commit:s.base_commit,baseline_digest:s.post_digest,changed_files:taskChangeEvidence(c.taskdir(),s).changed,
    round_changed_files:validation?.changed??[],unattributed_changes:taskChangeEvidence(c.taskdir(),s).unattributed_changes,
    acceptance:acceptance?{status:acceptance.status,quiescent:acceptance.quiescent===true,file:`acceptance-${n}-finish.json`}:{status:'not_recorded'},
    criteria:(brief?.success_criteria??[]).slice(0,36).map(text=>String(text).slice(0,180)),panel_status,
    ...(environmentFailures.length?{environment_failures:environmentFailures}:{}),
    ...(overProfile?{structure_over_profile:overProfile}:{}),
    ...(s.auto_redos?.length?{delegated_redos:delegatedRedos(s)}:{}),
    review_gaps:coverage.gaps,repeated_criteria:repeated,risk_paths:plan.risk,unsupported_rejections:(s.review_results?.[n]??[]).filter(r=>r.ok&&r.evidence===false).map(r=>r.executor),planned_reviewers:plan.reviewers,substitutes:coverage.substitutes,same_family_reviewers:coverage.same_family,
    quota:quotaReport(c.root),usage:runs.map(r=>({executor:r.executor,role:r.role,tokens:r.tokens,cost_usd:r.cost_usd,file:r.file})),
    decision_authority:{source:'host-controller',observed_model:s.lead_model??null,model_verified:false},
    recommendation,pass_forbidden,note,consult_id,reviewers,evidence:[...new Set(evidence)]};
  // 리뷰어를 바꿔 다시 위임하면 게이트가 다시 열린다. 앞선 패킷은 감사 기록으로 남기고 새 파일에 쓴다.
  const first=`lead-packet-${n}.json`;
  const file=fs.existsSync(path.join(c.taskdir(),first))?`lead-packet-${n}-${consult_id??'direct'}.json`:first;
  c.art(file,packet);
  s.pending_review=null;
  s.phase='LEAD_DECISION_REQUIRED';
  s.lead_packet={round:n,file,recommendation,pass_forbidden};
  c.save();
  return {status:'lead_gate',panel_status,verdict,recommendation,pass_forbidden,reviewers,phase:s.phase,next_action:'lead-decision'};
}

// 이번 위임 반려의 기준이 모두, 앞선 라운드의 위임 반려에 이미 REVIEW_CONVERGENCE_LIMIT번 이상 나왔는지 본다.
// 리드가 직접 내린 판정은 세지 않는다. 일꾼이 바뀌어도 센다(L01 run 10: 일꾼 여섯이 같은 AC2로 열여섯 번 반려됐다).
export function nonConverging(s,verdict,blocking) {
  if(!['redo','alternative'].includes(verdict)||!Array.isArray(blocking)||!blocking.length)return null;
  const keysOf=r=>(r.blocking_criteria??[]).flatMap(contract.criterionKeys);
  const earlier=s.reviews.filter(r=>r.consult_id&&r.verdict!=='pass'&&r.round<s.iteration);
  const keys=[...new Set(blocking.flatMap(contract.criterionKeys))];
  if(!keys.every(k=>earlier.filter(r=>keysOf(r).includes(k)).length>=REVIEW_CONVERGENCE_LIMIT))return null;
  const hit=earlier.filter(r=>keysOf(r).some(k=>keys.includes(k)));
  return {criteria:keys,rounds:new Set(hit.map(r=>r.round)).size,
    history:hit.slice(-6).map(r=>({round:r.round,owner:r.owner,blocking_criteria:(r.blocking_criteria??[]).map(x=>String(x).slice(0,200))}))};
}

// 그림자 제안: 위임 판정이 리드에게 보류될 때 컨트롤러라면 무엇을 골랐을지 적어 두고, 리드가 정하면 비교한다.
// 리드 결정을 대신하지 않는다. 자동으로 넘길 종류를 고르기 전에 일치율을 재는 기록이다(tools/benchmark-report.mjs가 센다).
// status는 상태 전체를 보여 주므로 상태에 넣지 않고 작업 폴더 파일로만 둔다(리드가 제안을 보고 따라가면 일치율이 부풀려진다).
// 규칙: 위험 경로의 pass와 auto_apply가 꺼져 보류된 판정은 위임 판정을 그대로 따른다. 근거 없는 반려와 수렴하지 않는 반려는
// 이번 라운드 수용 테스트가 현재 트리에서 통과했으면 pass(남은 지적은 follow_ups), 아니면 위임 판정을 따른다.
const SHADOW_RULE='shadow-v1';
const shadowName=(s,consultId,decided=false)=>`shadow-${s.iteration}-${consultId}${decided?'-decided':''}.json`;
// 측정 기록이므로 쓰다가 실패해도 컨트롤러 동작은 그대로 간다.
function writeShadow(c,reason,delegated) {
  try{writeShadowRecord(c,reason,delegated);}catch{}
}
function writeShadowRecord(c,reason,delegated) {
  const s=c.s,acc=s.acceptance;
  if(!delegated.consult_id)return;
  const accepted=acc?.round===s.iteration&&acc.status==='pass'&&acc.quiescent===true&&acc.tree_digest===s.post_digest;
  const follow=['rejection_without_evidence','not_converging'].includes(reason)&&accepted;
  c.art(shadowName(s,delegated.consult_id),{rule:SHADOW_RULE,round:s.iteration,owner:s.owner,reason,consult_id:delegated.consult_id,
    reviewed_by:delegated.reviewed_by,delegated_verdict:delegated.verdict,acceptance_passed:accepted,
    proposed:follow?'pass':delegated.verdict,
    basis:follow?'acceptance passed on this tree; the remaining findings become follow_ups':'adopt the delegated verdict',at:new Date().toISOString()});
}
// 리드의 판정을 제안과 비교해 적는다. 일치는 통과냐 되돌림이냐로 본다(redo와 alternative는 둘 다 되돌림).
// id는 판정을 적용하기 전에 읽어 둔다(applyReview가 pending_review를 비운다). 적용이 실패하면 부르지 않는다.
function settleShadow(c,id,actual,by) {
  try{settleShadowRecord(c,id,actual,by);}catch{}
}
function settleShadowRecord(c,id,actual,by) {
  const s=c.s;
  if(!id)return;
  const proposal=c.optional(shadowName(s,id));
  if(!proposal||c.optional(shadowName(s,id,true)))return;
  const passOf=v=>v==='pass'||v==='APPROVE';
  c.art(shadowName(s,id,true),{rule:proposal.rule,round:s.iteration,reason:proposal.reason,consult_id:id,proposed:proposal.proposed,
    actual,decided_by:by,matched:passOf(proposal.proposed)===passOf(actual),at:new Date().toISOString()});
}

// 다시 하는 리뷰의 기준: 이번 라운드 전에 blocker·major 지적과 함께 반려된 마지막 리뷰의 그 지적들. 리뷰어가 지적마다
// origin(earlier·regression·new)을 가르는 데 쓴다. 컨트롤러 반려(수용·정적·회귀)는 지적이 없으므로 기준이 되지 않는다.
const blockingSeverity=f=>['blocker','major'].includes(f?.severity);
export function earlierFindings(s) {
  const last=(s.reviews??[]).findLast(r=>r.round<s.iteration&&r.verdict!=='pass'&&(r.findings??[]).some(blockingSeverity));
  if(!last)return null;
  return {round:last.round,reviewed_by:last.reviewed_by,
    findings:last.findings.filter(blockingSeverity).slice(0,16).map(f=>({file:f.file,line:f.line,severity:f.severity,issue:String(f.issue??'').slice(0,400)}))};
}
// 다시 하는 리뷰에서 남은 blocker·major가 모두 new(앞선 리뷰가 이미 읽은 코드에서 새로 찾은 것)이고 수용 테스트가 이 트리에서
// 통과했으면, 반려를 pass로 바꾸고 그 지적을 follow_ups로 남긴다. origin이 없는 지적은 막는 쪽(earlier)으로 본다.
// 2026-12-11 large L01·L02: 리뷰가 라운드마다 새 blocker를 내 일꾼 예산과 테이크오버를 다 쓰고 BLOCKED로 끝났다.
function convergedRejection(c,verdict,findings) {
  const s=c.s;
  if(!['redo','alternative'].includes(verdict)||!earlierFindings(s))return null;
  const blocking=(findings??[]).filter(blockingSeverity);
  if(!blocking.length||blocking.some(f=>f.origin!=='new'))return null;
  // 리드 설계의 엣지 케이스를 빠뜨렸다는 지적([E3] …)은 origin과 상관없이 막는다. 설계는 계약의 일부다.
  const design=recordedDesign(c);
  if(design&&blocking.some(f=>designItemOf(f,design)))return null;
  const acc=s.acceptance;
  if(acc?.round!==s.iteration||acc.status!=='pass'||acc.quiescent!==true||acc.tree_digest!==s.post_digest)return null;
  return {follow_ups:blocking.slice(0,20).map(f=>`${f.file}:${f.line} [${f.severity}] ${String(f.issue).trim()}`.slice(0,500)),new_findings:blocking.length};
}

// 위임 리뷰어의 결과를 판정으로 바꿔 적용한다.
function applyDelegatedReview(c,open,member,result) {
  const s=c.s;
  if(!result){
    // 리뷰어가 결과를 못 냈으면 다음 리뷰어를 쓰거나 리드가 직접 본다.
    s.review_failed={...(s.review_failed??{}),[s.iteration]:[...(s.review_failed?.[s.iteration]??[]),member.executor]};
    return {status:'reviewer_failed',executor:member.executor,next_action:'delegate-review again (another reviewer) or review it yourself'};
  }
  const raw=read(path.join(c.taskdir(),`raw-result-${s.iteration}.json`));
  let verdict=result.recommended_verdict;
  let blocking=result.blocking_criteria;
  const converged=convergedRejection(c,verdict,result.findings);
  if(converged){verdict='pass';blocking=[];}
  // 일꾼이 미완료라고 보고한 라운드는 리뷰어가 pass를 줘도 통과시킬 수 없다(환경만 막힌 blocked는 approvableResult가 따로 본다).
  if(verdict==='pass'&&!approvableResult(s,raw)){
    verdict='redo';
    blocking=['worker reported '+raw.status];
  }
  const evidence=blocking!==result.blocking_criteria||contract.rejectionEvidence(verdict,result.findings);
  const delegated={
    verdict,rationale:result.summary,blocking_criteria:blocking,
    commands_run:['delegated read-only review by '+member.executor],independent_diff_review:true,
    reviewed_by:member.executor,consult_id:open.id,confidence:result.confidence,findings:result.findings,
    ...(converged&&verdict==='pass'?{follow_ups:converged.follow_ups,
      converged:{reviewer_verdict:result.recommended_verdict,reviewer_blocking:result.blocking_criteria,new_findings:converged.new_findings,
        rule:'re-review: only earlier and regression findings block; acceptance passed on this tree, so the new findings became follow_ups'}}:{})
  };
  // 위험 경로를 건드린 라운드의 pass는 auto_apply여도 리드가 직접 확인한다.
  const risk=roundRisk(c);
  if(verdict==='pass'&&risk.length){
    s.pending_review={...delegated,risk_paths:risk};
    writeShadow(c,'risk_paths',delegated);
    return {status:'pending',reason:'risk_paths',risk_paths:risk,
      next_action:'read the diff of the risky files yourself; review {"adopt":true} to apply the pass, or give your own verdict'};
  }
  // 위치가 있는 blocker·major 지적이 없는 반려는 auto_apply여도 바로 적용하지 않고 리드에게 넘긴다.
  if(!evidence){
    s.pending_review={...delegated,evidence:false};
    writeShadow(c,'rejection_without_evidence',delegated);
    return {status:'pending',reason:'rejection_without_evidence',
      next_action:'read the findings; review {"adopt":true} to apply the rejection anyway, or give your own verdict'};
  }
  // 위임 리뷰가 같은 기준을 라운드마다 다시 반려하면 자동으로 돌려보내지 않는다.
  // 리드가 지금까지의 반려 사유와 diff를 읽고 다시 보낼지, 남은 지적을 후속 작업으로 돌릴지 정한다.
  const stuck=nonConverging(s,verdict,blocking);
  if(stuck){
    s.pending_review={...delegated,not_converging:stuck};
    writeShadow(c,'not_converging',delegated);
    return {status:'pending',reason:'not_converging',criteria:stuck.criteria,history:stuck.history,
      decision_rule:NOT_CONVERGING_RULE,
      next_action:`delegated reviews already rejected ${stuck.criteria.join(', ')} in ${stuck.rounds} earlier rounds and are not converging: read the findings and the diff yourself and apply decision_rule. Pass with follow_ups when only cases the brief does not name remain; send it back (review {"adopt":true} or your own verdict) only with unmet_stated_items naming the brief's unmet items`};
  }
  if(!s.configuration.review.auto_apply){
    s.pending_review=delegated;
    writeShadow(c,'manual',delegated);
    return {status:'pending',next_action:'review with {"adopt":true} or your own verdict'};
  }
  try{
    applyReview(c,delegated);
    return {status:'applied',verdict,reviewed_by:member.executor,phase:s.phase};
  } catch(e){
    if(s.phase!=='REVIEW'){
      // 적용하다 트리 변경이 드러나 이미 복구 단계다. 이 판정은 낡았으므로 보류하지 않고, review는 이 단계에서 받지도 않는다.
      s.pending_review=null;
      return {status:'recovery_required',error:e.message,phase:s.phase,next_action:'recover first (the tree changed since the round finished), then review the round again'};
    }
    s.pending_review=delegated;
    return {status:'needs_lead',error:e.message,next_action:'review with {"adopt":true} after fixing, or give your own verdict'};
  }
}

// ── 일꾼 투입 ───────────────────────────────────────────────────────

// 2026-11-30 rep 4 L03: Grok round 3 made the fixes, then waited on extra test files until the 40-minute timeout and
// returned no result. Round 4 got the same findings with no word about the tree, re-checked everything for 37 minutes
// and changed nothing. The note names what the unfinished round left so the next worker starts from it.
// Only a round with no result counts: a result, even a failed one, already tells the lead what was done.
const UNFINISHED_FILES=20;
function unfinishedRoundNote(c,start) {
  const s=c.s,n=s.iteration;
  // A result recorded by finish (raw-result-N) counts too: the lead can pass the result in by hand.
  if(n<1||c.optional(`result-${n}.json`)||c.optional(`raw-result-${n}.json`))return null;
  const base=c.optional(`base-${n}.json`);
  if(!base?.files)return null;
  const changed=changes(base,start);
  if(!changed.length)return null;
  const run=c.optional(`envelope-${n}.json`);
  const reason=String(run?.reason??(Number.isInteger(run?.exit?.code)?`exit code ${run.exit.code}`:'no run record')).replace(/\s+/g,' ').slice(0,120);
  const shown=changed.slice(0,UNFINISHED_FILES),more=changed.length-shown.length;
  // Only a timeout says the round ran out of time; rep 5 L03 round 1 ended on a provider capacity error (exit code 0),
  // and blaming a long test run there was wrong.
  const timedOut=/time(?:d)?\s*out/i.test(String(run?.reason??''));
  return `Controller note: round ${n} (${s.owner}) ended without a result (${reason}) after changing ${shown.join(', ')}${more?` and ${more} more`:''}. `
    +'Those changes are still in the tree. Read them first and finish from there; do not start over or re-verify work that is already done.'
    +(timedOut?' Run only the acceptance commands in this brief, not other test files: that round ran out of time.':'');
}

// 2026-12-02 rep 5 L03: round 2 (Terra) asked whether a protected test or the brief wins (needs_decision). The acceptance
// run then hit unrelated host processes, the lead's recover sent the round straight to REDO, and nobody read the question.
// The lead's round-3 orders contradicted the same test, and round 3 spent 30 minutes asking it again.
// A round whose result asked the lead and that neither a review nor a decide answered keeps its question open:
// the next begin refuses until the lead records an answer with decide, and that answer goes to the worker first.
function workerQuestion(c) {
  const s=c.s,n=s.iteration;
  if(n<1)return null;
  const r=c.optional(`result-${n}.json`)??c.optional(`raw-result-${n}.json`);
  if(!r||(r.needs_lead_decision!==true&&r.status!=='needs_decision'))return null;
  const text=[r.summary,...(Array.isArray(r.unresolved)?r.unresolved:[])].filter(x=>typeof x==='string'&&x.trim()).join(' ').replace(/\s+/g,' ').slice(0,1200);
  return {round:n,owner:s.owner,text:text||'no question text given',
    answered:!!(c.optional(`review-${n}.json`)||c.optional(`decision-${n}.json`)),decision:c.optional(`decision-${n}.json`)?.decision??null};
}

function begin(c,input) {
  const s=c.s;
  // R7: 라운드마다 리드 계열이 init 때와 같은지 본다. 같은 계열 안의 모델 변경은 기록만 한다.
  const leadChange=assertLeadFamily(c.root,s.lead_identity);
  // 첫 라운드에 입력이 없으면 init 때 받은 brief를 그대로 쓴다(next가 권하는 것과 같다). 리드가 같은 내용을 다시 넘기지 않아도 된다.
  if(s.phase==='PLAN'&&(!input||!Object.keys(input).length))input=c.optional('initial-brief.json')??input;
  if(input?.read_only!==undefined&&JSON.stringify(readOnlyPlan(input.read_only,input.scope??c.optional('initial-brief.json')?.scope))!==JSON.stringify(s.read_only??null))throw Error('READ_ONLY_PLAN: permissions are fixed at init');
  if(s.project?.workflow_digest){
    const root=s.project.source_root??c.root,p=loadProject(root);assertWorkflow(root,p);
    if(p.workflow.digest!==s.project.workflow_digest)throw Error('WORKFLOW: task plan changed');
    const planned=p.milestones.flatMap(m=>m.tasks).find(t=>t.id===s.task_id);
    if(planned?.status!=='active')throw Error('WORKFLOW: task is not active');
    input=workflowInput(root,p,planned,input);
  }
  if(input?.reconciliation!==undefined)throw Error('RECONCILIATION_GRANT: reconciliation can only be granted at init');
  if(input?.delegation!==undefined)throw Error('DELEGATION: the lead grants discretion only at init; it cannot be added or changed in a later brief');
  if(input?.redo_delegation!==undefined)throw Error('REDO_DELEGATION: the lead delegates rejections only at init; it cannot be added or changed in a later brief');
  const initialBrief=c.optional('initial-brief.json'),initialVerification=initialBrief?.verification;
  if(input&&!Object.hasOwn(input,'verification')&&initialVerification){
    const inherited=Object.fromEntries(['verification','acceptance_commands','acceptance_map','acceptance_timeout_ms','acceptance_artifacts','acceptance_baseline_green']
      .filter(key=>initialBrief[key]!==undefined).map(key=>[key,initialBrief[key]]));
    input={...inherited,...input};
  }
  // 정적 검사는 init의 계약이다. 뒤 브리프가 static_commands를 빠뜨려도 관문이 사라지지 않게 처음 값을 이어받는다.
  // 회귀 검사도 init의 계약이다(regression-check.mjs).
  if(input&&!Object.hasOwn(input,'regression_tests')&&initialBrief?.regression_tests)input={regression_tests:initialBrief.regression_tests,...input};
  if(input&&!Object.hasOwn(input,'static_commands')&&initialBrief?.static_commands){
    input={...Object.fromEntries(['static_commands','static_timeout_ms','static_protect'].filter(k=>initialBrief[k]!==undefined).map(k=>[k,initialBrief[k]])),...input};
  }
  // 리드 설계는 PLAN의 design 명령으로만 정한다. begin은 기록된 설계를 모든 구현 라운드에 싣는다.
  // 지난 brief-N.json을 그대로 넘기면 같은 design이 들어 있으므로 받아 주고, 다른 설계는 거절한다.
  const designed=recordedDesign(c);
  if(input&&Object.hasOwn(input,'design')&&(!designed||designDigest(validDesign(input.design))!==s.design.digest))
    throw Error('DESIGN: record the design with the design command in PLAN; it is fixed once the first round begins');
  if(input&&designed)input={...input,design:designed};
  input=contract.brief(input);
  if(JSON.stringify(input.verification??null)!==JSON.stringify(initialVerification??null))throw Error('VERIFICATION_CONTRACT_CHANGED: protection must be declared at init and cannot change between rounds');
  if(input.task_id!==s.task_id)throw Error('Task ID mismatch');
  if(c.writerHeld())throw Error('Writer still present; recover');
  const start=snapshot(c.root);
  if(s.iteration>0&&s.post_digest&&start.digest!==s.post_digest){
    s.phase='RECOVERY_REQUIRED';s.last_errors=['Tree drift before begin; inspect the cumulative diff and recover before starting another round'];c.save();
    throw Error(s.last_errors[0]);
  }
  try{assertBudget(c.root,s);}catch(e){if(e.code==='BUDGET_EXCEEDED'){s.phase='BLOCKED';s.budget_error=e.message;c.save();}throw e;}

  let owner;
  const adaptive=s.configuration.review?.strategy==='lead-gated-adaptive';
  // 지시형 테이크오버: 리드는 수정 목록(lead_feedback)만 쓰고, 그 목록을 일꾼이 적용한다. 리드가 직접 고치면 턴마다 맥락 전체를 다시 읽는다
  // (2026-12-09 large L01: standard는 리드 토큰의 18%, lean은 40%가 테이크오버 구간이었다).
  let directed=false;
  if(s.phase==='TAKEOVER_REQUIRED'){
    if(typeof input.takeover_reason!=='string'||!input.takeover_reason.trim())throw Error('Takeover requires a recorded reason');
    if(input.executor===undefined||input.executor==='lead')owner='lead';
    else{
      const candidates=c.directedCandidates();
      if(!candidates.includes(input.executor))throw Error(`DIRECTED_TAKEOVER: ${input.executor} cannot take a directed takeover here; candidates: ${JSON.stringify(candidates)} (omit executor to edit as the lead)`);
      if(!Array.isArray(input.lead_feedback)&&!['@review','@findings'].includes(input.lead_feedback))throw Error('DIRECTED_TAKEOVER: lead_feedback must be your fix list for the worker');
      owner=input.executor;directed=true;
    }
  } else if(s.phase==='ALTERNATIVE_REQUIRED'){
    // 지정이 없으면 배치표에서 방금 반려된 일꾼 다음 순번부터 돌아가며 예산 있는 일꾼을 투입한다.
    // Sol은 배치표에 없다. 승인된 재지시만 명시 이름으로 받는다.
    const pick=input.executor===undefined||input.executor==='auto';
    // 리드 결정이 이 라운드의 다음 작성자를 묶었으면 배치표가 그 결정을 바꾸지 않는다.
    const decided=s.lead_decision?.round===s.iteration?s.lead_decision.next_executor??null:null;
    if(decided&&!pick&&input.executor!==decided)throw Error('ROLE_GATE: this alternative is bound to '+decided);
    owner=decided
      ?pickExecutor(s.configuration,adaptive,decided)
      :pick
        ?promote(s.owner,c.rotation().filter(e=>e!==s.owner&&c.canWork(e)))
        :pickExecutor(s.configuration,adaptive,input.executor);
    if(!owner&&pick){
      // 예산이 남은 일꾼이 있어도 설치돼 있지 않으면 쓸 수 없다. 이 단계에 갇히지 않게 다음 단계(takeover 또는 BLOCKED)로 옮긴다.
      s.phase=c.exhausted();
      c.save();
      throw Error(`No installed alternative executor with budget (unavailable: ${JSON.stringify(c.unavailable())}); phase is now ${s.phase}`);
    }
    if(!owner)throw Error('No alternative executor with budget');
    if(owner===s.owner)throw Error('Alternative requires a different executor than the one just rejected');
  } else {
    owner=s.phase==='PLAN'?s.active_executor:s.owner;
    if(c.installError(owner)){
      s.phase=c.exhausted();
      c.save();
      if(s.phase!=='ALTERNATIVE_REQUIRED')throw Error(`ADAPTER_UNAVAILABLE: ${owner}; phase is now ${s.phase}`);
      const requested=input.executor;
      if(requested===undefined||requested===owner||requested==='auto'){
        throw Error(`ADAPTER_UNAVAILABLE: ${owner}; phase is now ALTERNATIVE_REQUIRED; retry begin with an available executor`);
      }
      owner=pickExecutor(s.configuration,adaptive,requested);
    }
    if(input.executor!==undefined&&input.executor!==owner)throw Error('Executor switch requires an alternative verdict');
  }

  let revision=null;
  if(input.lead_feedback==='@findings'){
    revision=revisionPacket(s,c.taskdir());input={...input,lead_feedback:revision.feedback};
  }
  // "@review": 직전 리뷰의 반려 사유와 파일·줄 지적을 그대로 명령서로 쓴다. 리드가 diff를 다시 읽지 않아도 된다.
  if(input.lead_feedback==='@review'){
    const last=s.reviews.at(-1);
    const located=(last?.findings??[])
      .filter(f=>['blocker','major'].includes(f.severity))
      // 재현이 있으면 그대로 붙인다. 일꾼은 그것을 먼저 시험으로 만들어 repro_results에 보고한다(WORKER_REPRO).
      .map(f=>({file:f.file,...(f.line?{line:f.line}:{}),comment:`${f.issue}${f.suggestion?' → '+f.suggestion:''}${typeof f.repro==='string'&&f.repro.trim()?` [repro: ${f.repro.trim().slice(0,600)}]`:''}`}));
    const unmet=(last?.blocking_criteria??[])
      .map(criterion=>`Unmet: ${criterion}${last.rationale?' ('+last.rationale.slice(0,200)+')':''}`);
    // 수용 테스트 실패로 컨트롤러가 되돌린 라운드는 실패 출력이 곧 명령서다.
    const machine=[...(last?.static_feedback??[]),...(last?.acceptance_feedback??[]),...(last?.regression_feedback??[])];
    const items=machine.length?[...located,...machine]:[...located,...unmet];
    if(!items.length)throw Error('Last review has no findings or blocking criteria to forward; write lead_feedback yourself');
    input={...input,lead_feedback:items};
  }
  // 일꾼이 리드에게 물은 라운드는 답(decide)을 받기 전에 다시 보내지 않고, 답은 다음 일꾼에게 맨 먼저 간다.
  const question=s.phase!=='PLAN'?workerQuestion(c):null;
  if(question&&!question.answered)throw Error(`WORKER_QUESTION_UNANSWERED: round ${question.round} (${question.owner}) asked for a lead decision and no review or decide answered it: "${question.text}". Record the answer with decide {decision}; it is sent to the next worker first. If the question no longer applies, say so in the decision.`);
  if(question?.decision&&Array.isArray(input.lead_feedback))input={...input,lead_feedback:[`Lead answer to the question round ${question.round} asked: ${String(question.decision).slice(0,2000)}`,...input.lead_feedback]};
  // 결과 없이 끝난 라운드가 트리를 바꿔 두었으면 다음 일꾼에게 그 사실을 먼저 알린다.
  const unfinished=s.phase!=='PLAN'&&owner!=='lead'&&Array.isArray(input.lead_feedback)?unfinishedRoundNote(c,start):null;
  if(unfinished)input={...input,lead_feedback:[unfinished,...input.lead_feedback]};
  if(s.phase!=='PLAN'&&owner!=='lead')contract.feedback(input.lead_feedback);
  for(const key of ['task_criticality','assignment_strategy','assignment_reason','authorized_implementer','implement_grant','role_for_round','review_policy']){
    if(input[key]!==undefined)throw Error('ROLE_GATE: implement grants are controller records, not brief fields');
  }
  const pending=assertImplementRound(s,owner);
  const manual=input.executor===owner||explicitImplementation(s,owner);
  if(owner!=='lead'&&!directed&&!pending&&!automaticImplementer(s.configuration,owner)&&!(reservedMembers(s.configuration).includes(owner)&&manual)){
    throw Error('ROLE_GATE: '+owner+' is not an eligible automatic implementer');
  }
  if(pending){
    const recorded=c.optional(`implement-grant-${pending.revision}.json`);
    if(!sameGrant(recorded,pending))throw Error('ROLE_GATE: implement grant does not match the controller record');
  }
  if(!c.budget(directed?'lead':owner))throw Error((directed?'lead takeover':owner)+' round cap reached');

  const round=s.iteration+1;
  if(owner!=='lead')assertVendor(s.configuration,owner);
  const a=owner==='lead'?null:adapter(owner);
  const session=a?(s.sessions[owner]??a.newSession()):null;
  const resume=!!(a&&s.sessions[owner]);
  const promptFile=path.join(c.taskdir(),`prompt-${round}.txt`);
  // coding_policy와 brief_style은 작업 설정에서만 온다. 리드 브리프의 같은 키는 덮어쓴다.
  const brief={...input,repo_root:c.root,round,coding_policy:s.configuration.coding_policy,brief_style:briefStyle(s.configuration.worker_brief,owner),lead_model:s.configuration.lead_model,...(directed?{lead_directed:true}:{})};
  const planned=implementDispatch(s,owner);

  // 프로브와 인자 검증은 lease 획득·시도 소모 전에 끝낸다.
  // 실패해도 phase와 시도 예산을 유지해 같은 일꾼으로 다시 시작할 수 있다.
  const cli=a?a.probe(planned.options,{fresh:true}):null;
  if(a)a.dispatch(brief,{token:'pending',owner},{session,resume,probe:cli,promptFile,options:planned.options,apexGrant:planned.apexGrant,granted:planned.granted});

  if(acceptanceBaseline(c,input)===false)return s;
  if(staticBaseline(c,input)===false)return s;
  // Probes and baseline checks run before the lease. Do not absorb writes from
  // that interval into a fresh worker baseline either.
  const base=snapshot(c.root);
  if(base.digest!==start.digest){
    s.phase='RECOVERY_REQUIRED';s.last_errors=['Tree drift before begin (during preflight); inspect and recover'];c.save();
    throw Error(s.last_errors[0]);
  }
  const lease=acquire(c.root,s.task_id,round,owner);
  if(s.owner!==owner)s.result_failures=0;
  s.hint=null;
  s.phase='EXECUTING';
  s.writer=lease;
  s.iteration=round;
  s.owner=owner;
  s.implementation_selection={executor:owner,source:directed?'lead-directed':manual?'explicit':pending?'controller-grant':'automatic',round};
  if(pending)s.implement_grant={...pending,round};
  if(leadChange)(s.lead_model_changes??=[]).push({round,...leadChange,observed_at:new Date().toISOString()});
  if(directed)s.attempts.lead++;
  else if(c.apexCounted(owner))s.apex_rounds=(s.apex_rounds??0)+1;else s.attempts[owner]++;
  if(directed)(s.directed_takeovers??=[]).push({round,executor:owner,reason:input.takeover_reason.trim().slice(0,500)});
  if(a){
    s.active_executor=owner;
    if(session)s.sessions[owner]=session;
  }
  if(s.assignment)s.review_preview={...planReview(owner,s.assignment,{risk:roundRisk(c)}),provisional:true};
  c.save();
  c.art(`brief-${round}.json`,input);
  c.art(`base-${round}.json`,base);
  // 라운드 전부터 있던 일꾼 임시 폴더는 사용자 것으로 보고 finish가 지우지 않는다.
  if(fs.existsSync(path.join(c.root,WORKER_TEMP_DIR)))c.art(`worker-temp-preexisting-${round}.json`,{path:WORKER_TEMP_DIR});
  // 재검수용 라운드 diff의 기준. 보조 기록이라 실패해도 라운드를 막지 않는다(round-diff가 미기록으로 알린다).
  if(round>=2){try{c.art(`round-base-${round}.json`,captureRoundBase(c.root,base));}catch{}}
  // 수용 테스트를 돌릴 라운드는 무시된 파일의 기준선도 남긴다. 일꾼이 거기 코드를 심었는지 실행 전에 비교한다.
  if(input.acceptance_commands||input.static_commands)c.art(`ignored-base-${round}.json`,ignoredManifest(c.root,input.acceptance_artifacts));

  const request=a
    ?{
      transport:'executor-cli',executor:owner,command:process.execPath,args:[BRIDGE,c.root],
      ...a.dispatch(brief,lease,{session,resume,probe:cli,promptFile,...implementDispatch(s,owner)}),
      task_id:s.task_id,round,token:lease.token,...(s.assignment?{review_preview:s.review_preview}:{})
    }
    :{transport:'lead-takeover',brief,token:lease.token};
  if(revision)c.art(`revision-packet-${round}.json`,revision);
  c.art(`dispatch-${round}.json`,request);
  return request;
}

// 승인할 수 있는 일꾼 결과: complete이거나, 환경만 막힌 blocked이면서 이 라운드의 컨트롤러 수용 실행이
// 종료 증명과 함께 현재 트리에서 통과한 경우. 위임 자동 승인(policyEvaluation)은 여전히 complete만 받는다.
function approvableResult(s,raw) {
  if(raw?.status==='complete')return true;
  const a=s.acceptance;
  return contract.environmentBlocked(raw)&&a?.round===s.iteration&&a.status==='pass'&&a.quiescent===true&&!!s.post_digest&&a.tree_digest===s.post_digest;
}

// 일꾼 임시 폴더(Windows 샌드박스 TEMP 우회)는 일꾼이 멈춘 뒤 컨트롤러가 지운다. 라운드 전부터 있던 폴더, 링크는 건드리지 않는다.
// 남겨 두면 안의 git 저장소가 스냅샷을 깨뜨린다("Submodules/directories unsupported by M0", 2026-11-06 L01 run 9).
function clearWorkerTemp(c,n) {
  const dir=path.join(c.root,WORKER_TEMP_DIR);
  let st;try{st=fs.lstatSync(dir);}catch{return;}
  if(!st.isDirectory()||c.optional(`worker-temp-preexisting-${n}.json`))return;
  try{fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});c.art(`worker-temp-${n}.json`,{path:WORKER_TEMP_DIR,removed:true});}
  catch(e){c.art(`worker-temp-${n}.json`,{path:WORKER_TEMP_DIR,removed:false,error:String(e?.message??e).slice(0,300)});}
}

function finish(c,input) {
  const s=c.s;
  assertLease(c.root,input.token);
  if(input.quiescent!==true)throw Error('Confirm worker and children stopped');

  const n=s.iteration;
  if(input.result===undefined){
    if(s.owner==='lead')throw Error('Lead takeover finish requires an explicit result');
    input={...input,result:read(path.join(c.taskdir(),`result-${n}.json`))};
  }
  const base=read(path.join(c.taskdir(),`base-${n}.json`));
  clearWorkerTemp(c,n);
  const post=snapshot(c.root);
  c.art(`raw-result-${n}.json`,input.result??null);
  c.art(`post-${n}.json`,post);
  // 일꾼이 "샌드박스가 하위 프로세스를 막아 테스트를 못 돌렸다"고 보고하면 브리지 실패와 같은 신호다.
  const blockedTest=s.owner!=='lead'&&MEMBERS[s.owner]?.binary==='codex'
    ?(Array.isArray(input.result?.tests)?input.result.tests:[]).find(t=>contract.environmentFailure(t)&&SANDBOX_REPORT.test(String(t.environment_error))):null;
  if(blockedTest&&!fs.existsSync(path.join(c.taskdir(),sandboxFailureFile(n))))
    c.art(sandboxFailureFile(n),{executor:s.owner,cli:'codex',round:n,source:'worker-report',message:String(blockedTest.environment_error).slice(0,600),at:new Date().toISOString()});

  // 브리지가 기록한 세션 ID를 묶는다. 이미 다른 ID가 있으면 바꾸지 않는다.
  const sessionFile=path.join(c.taskdir(),`session-${n}.json`);
  if(s.owner!=='lead'&&fs.existsSync(sessionFile)){
    const id=read(sessionFile).session_id;
    if(s.sessions[s.owner]&&s.sessions[s.owner]!==id)throw Error('Session rebinding requires recovery');
    s.sessions[s.owner]=id;
  }

  const changed=changes(base,post);
  const errors=[];
  try{contract.result(input.result,s.task_id,n);}catch(e){errors.push(e.message);}
  const brief=read(path.join(c.taskdir(),`brief-${n}.json`));
  const accepted=c.exceptionPaths();
  const outside=changed.filter(f=>!c.inScope(f,[...brief.scope.paths,...accepted]));
  if(outside.length)errors.push('Out of scope: '+outside.join(', '));
  const gitControl=outside.filter(f=>GIT_CONTROL_EXCEPTIONS.has(f));
  if(gitControl.length)errors.push(`${gitControl.join(', ')} changed during the round (git commands such as push -u, checkout -b or worktree add, another worktree, or the worker can do this). If the change is yours or harmless, recover with allow_out_of_scope [{path:"${gitControl[0]}", reason}]; it is accepted only while the git config has no entries that run commands`);
  // 실패한 라운드가 남긴 범위 밖 파일은 복구해도 자동으로 되돌리지 않는다. 그래서 다음 라운드의 기준선에 섞여 들어가
  // 라운드 단위 비교만으로는 다시 걸리지 않는다. 지적된 파일을 기록해 두고 되돌려지거나 허용될 때까지 계속 막는다.
  const baseline=read(path.join(c.taskdir(),'baseline.json'));
  const stillChanged=new Set(changes(baseline,post));
  const allowed=c.allowedPaths();
  s.open_violations=[...new Set([...(s.open_violations??[]),...outside])].filter(f=>stillChanged.has(f)&&!c.inScope(f,allowed));
  const lingering=s.open_violations.filter(f=>!outside.includes(f));
  if(lingering.length){
    errors.push(`Earlier out-of-scope changes still present: ${lingering.join(', ')}; revert them, or record them with recover allow_out_of_scope [{path, reason}]`);
  }
  const guarded=protectedViolations(c,post);
  s.acceptance_test_changes=modifiedAcceptanceTests(baseline,post,c.optional('initial-brief.json'));
  if(guarded.length)errors.push(`ACCEPTANCE_TEST_MODIFIED: Protected by verification.${c.optional('initial-brief.json')?.verification?.kind} (tests and fixtures must not change): ${guarded.join(', ')}; revert them`);
  if(post.head!==base.head||post.index_hash!==base.index_hash)errors.push('HEAD/index changed');
  if(!errors.length&&JSON.stringify([...new Set(input.result.files_changed)].sort())!==JSON.stringify(changed)){
    errors.push('Declared changes differ from snapshot');
  }
  s.post_digest=post.digest;
  s.last_errors=errors;
  c.art(`validation-${n}.json`,{changed,errors,acceptance_test_changes:s.acceptance_test_changes,
    warnings:s.acceptance_test_changes.length?['ACCEPTANCE_TEST_MODIFIED: acceptance PASS is not independent evidence after existing verification inputs changed']:[]});

  if(errors.length){
    s.result_failures++;
    s.phase='RECOVERY_REQUIRED';
    c.save();
    return s;
  }
  recordFindingMap(c.root,s,c.taskdir(),post);
  // 변경 종류 보고(관측 전용): 작업이 지금까지 들인 구조 변경(새 의존성·테이블·소스 파일 등)을 남긴다. 실패해도 라운드에는 영향이 없다.
  try{c.art(changeReportFile(n),changeReport(c.root,{changed:[...stillChanged].sort(),profile:brief.change_profile,task_id:s.task_id,round:n,executor:s.owner}));}catch{/* observation only */}
  // 일꾼이 제안한 교훈은 장부에만 올린다. 리드가 승인해야 기억에 저장된다.
  // 기억 장부는 선택 기능이다. 실패해도 이미 검증을 통과한 라운드를 버리지 않고 사실만 남긴다.
  if(memoryOn(c)&&input.result.memory_candidates?.length){
    try{
      // 최대 3건. 객체가 아닌 항목은 propose가 건너뛰고, 모양이 틀린 항목은 invalid로 사유와 함께 장부에 남는다.
      propose(c.root,s.task_id,input.result.memory_candidates.slice(0,3),{role:'worker',executor:s.owner,round:n});
    } catch(e){
      s.memory_error=`worker lessons not recorded: ${e.message}`;
    }
  }
  // 일꾼이 미완료(blocked·needs_decision·failed)라고 해도 트리를 바꿨으면 수용 명령을 돌려 증거로 남긴다.
  // 승인 거절은 그대로다(review·lead-decision·위임 리뷰가 미완료 결과의 pass를 막는다).
  const complete=input.result.status==='complete';
  const run=complete||changed.length>0;
  // 정적 검사가 먼저 돈다. 보호 설정 파일이 바뀌었으면 돌리지 않고 리드에게 올린다(자동으로 되돌리지 않는다).
  const configChanged=brief.static_commands&&run?staticConfigChanges(c,brief,post):[];
  const st=brief.static_commands&&run
    ?(configChanged.length?staticConfigRecord(c,brief,'finish',configChanged):staticRun(c,brief,'finish',c.optional(`ignored-base-${n}.json`),{known:post}))
    :null;
  // 정적 기록이 없으면 여기서 멈추지 않는다. 예산 소진은 수용 기록(not_run)을 남긴 뒤 아래에서 멈춘다.
  if(st&&acceptanceHalt(c,st))return s;
  // 정적 검사가 무시된 파일(린터 캐시 등)을 바꿨을 수 있다. 정적 검사는 돌기 전에 같은 비교를 통과했으므로 그 뒤를 기준으로 삼는다.
  const accRef=st?.ignored_after?c.optional(st.ignored_after):c.optional(`ignored-base-${n}.json`);
  const acc=brief.acceptance_commands&&run
    ?acceptanceRun(c,brief,'finish',accRef,{known:post}):null;
  if(acceptanceHalt(c,acc))return s;
  s.result_failures=0;
  s.phase='REVIEW';
  c.save();
  release(c.root,input.token);
  s.writer=null;
  c.save();
  // 수용 테스트가 실패한 일꾼 라운드는 리드가 볼 필요 없이 실패 출력과 함께 같은 일꾼에게 되돌린다.
  // 일반 반려와 같은 규칙(예산, 같은 실패 반복 시 교체)을 거친다. 리드 takeover 라운드는 리드가 직접 판정한다.
  // 미완료 결과의 실패는 일꾼의 질문(needs_decision 등)을 덮지 않도록 자동으로 되돌리지 않고, 증거로만 리드에게 간다.
  // 정적 검사 실패도 같은 길이다. 둘 다 실패하면 한 번의 재지시에 둘 다 싣는다. 보호 설정이 바뀐 라운드는 리드가 판단한다.
  // 예외 하나: 일꾼이 failed로 보고하고 리드에게 묻지 않은(needs_lead_decision false) 라운드는 질문이 없으므로 같은 길로 한 번 되돌린다.
  // 2026-11-28 벤치마크 L03·L05에서 이런 라운드가 오토파일럿을 멈추고 리드가 손으로 재지시·복구·직접 리뷰를 맡았다(L03 리드 메시지 45개).
  // 같은 일꾼이 직전 라운드에도 이 길로 되돌아왔으면 다시 되돌리지 않고 리드에게 올린다. blocked와 needs_decision은 그대로 리드에게 간다.
  const failedReturn=input.result.status==='failed'&&input.result.needs_lead_decision!==true&&!previousFailedReturn(s);
  if((acc?.status==='fail'||st?.status==='fail')&&st?.status!=='config_changed'&&s.owner!=='lead'&&(complete||failedReturn)){
    const order=controllerRedo(brief,'after finish; returned to the worker without lead review',st,acc);
    if(!complete)Object.assign(order,{worker_status:'failed',rationale:`The worker reported failed. ${order.rationale}`});
    return applyReview(c,order,acc?.tree_digest??st.tree_digest);
  }
  // 수용은 통과했는데 일꾼이 스스로 덜 끝냈다고 보고한 라운드(2026-11-29 rep 4 L02 1라운드: Terra가 "고정된 이름이 아직 남았다"고 failed로 보고).
  // 승인할 수 없는 결과라 리드에게 올라가 오토파일럿이 멈췄다. 일꾼 자신의 보고를 명령서로 삼아 같은 일꾼에게 한 번 되돌린다. 승인은 하지 않는다.
  if(failedReturn&&acc?.status==='pass'&&st?.status!=='fail'&&st?.status!=='config_changed'&&s.owner!=='lead'){
    const left=[input.result.summary,...(input.result.unresolved??[])].filter(x=>typeof x==='string'&&x.trim()).join(' ').replace(/\s+/g,' ').slice(0,600);
    return applyReview(c,{verdict:'redo',reviewed_by:'controller',worker_status:'failed',
      rationale:'The worker reported failed although the acceptance commands pass; returned to the worker to finish what its report says is left, without lead review',
      blocking_criteria:[`Unfinished by the worker's own report: ${left||'no reason given'}`],
      commands_run:brief.acceptance_commands,independent_diff_review:true},acc.tree_digest);
  }
  // 수용 실패는 컨트롤러 재지시다. 모델 pass는 여기로 오지 않는다. Sol처럼 리뷰어가 리드뿐이면 위임 없이 게이트로 올린다.
  if(s.configuration.review?.strategy==='lead-gated-adaptive'){
    if(!sameAssignment(c.optional('assignment.json'),s.assignment))throw Error('ADAPTIVE_REVIEW: assignment does not match the controller record');
    const plan=planReview(s.owner,s.assignment,{risk:roundRisk(c)});
    if(plan.reviewers.length===1&&plan.reviewers[0]==='lead'){
      openLeadGate(c,{recommendation:null,pass_forbidden:false,reviewers:[],panel_status:'direct',verdict:null,consult_id:null,
        note:'direct lead review is required; delegated reviewers are refused'});
    }
  }
  return s;
}

// red-first: 수용 테스트가 아무 변경 전에도 이미 통과한다면, 그 테스트로는 맞는 결과와 엉터리 결과를 가를 수 없다
// (필터가 아무 테스트도 잡지 않거나, 이미 통과하는 테스트를 가리킨 경우). 그래서 명령이 처음 정해질 때 기준 트리에서
// 한 번 돌려 실패하는지 확인한다. 리팩터처럼 처음부터 통과해야 정상인 작업은 acceptance_baseline_green에 이유를 적는다.
// 작업이 시작된 뒤(라운드 1 이후)에 명령이 바뀌면 기준 트리가 남아 있지 않으므로 unchecked로만 기록한다.
// known: the caller's snapshot of this same action, taken with only controller code and neutral Git since.
// Reusing it saves a repeated Git snapshot; a change in between is then charged to the commands (fails closed).
function acceptanceBaseline(c,brief,known=null) {
  const s=c.s,cmds=brief.acceptance_commands;
  if(!cmds)return;
  const key=crypto.createHash('sha256').update(JSON.stringify(cmds)).digest('hex').slice(0,16);
  if(s.acceptance_baseline?.key===key)return;
  if(s.iteration>0){
    s.acceptance_baseline={key,status:'unchecked',round:s.iteration,reason:'acceptance_commands changed after work started; there is no untouched tree to prove they fail'};
    return;
  }
  const before=known??snapshot(c.root);
  const results=supervisedAcceptance(c,brief,'baseline',before);
  const after=snapshot(c.root);
  const dirty=changes(before,after);
  if(results.some(r=>r.quiescence?.quiescent!==true)||results.some(r=>r.code==='BUDGET_EXCEEDED')||budgetStatus(c.root,s).reason){
    if(!c.optional('initial-brief.json'))c.art('initial-brief.json',brief);
    if(!c.optional('baseline.json'))c.art('baseline.json',before);
    c.art(`acceptance-baseline-${Date.now()}.json`,{stage:'baseline',results,tree_digest:after.digest});
    acceptanceHalt(c,{results,tree_changed:dirty});
    return false;
  }
  if(dirty.length||after.digest!==before.digest)throw Error(`ACCEPTANCE_DIRTY: running acceptance_commands on the untouched tree changed it (${dirty.join(', ')||'git status or index'}); make the commands side-effect free, restore the tree, then retry`);
  if(results.some(r=>r.status==='not_run'||r.code==='PROCESS_TABLE_UNAVAILABLE'||r.code==='PROCESS_TABLE_TIMEOUT')){
    throw Error('ACCEPTANCE_BASELINE_UNVERIFIED: acceptance commands could not be supervised or started ('
      +results.map(r=>r.inventory_error??r.code??r.error??r.status).join(', ')+'); restore process inventory access and retry');
  }
  const green=results.every(r=>r.status==='pass');
  if(green&&!brief.acceptance_baseline_green){
    throw Error('ACCEPTANCE_ALREADY_GREEN: acceptance_commands already pass before any change, so they cannot tell a correct result from a wrong one. '
      +'Point them at a failing test (write one first, or fix a filter that matches nothing), or set acceptance_baseline_green:"<why they should already pass>" for refactors');
  }
  const file=`acceptance-baseline-${Date.now()}.json`;
  c.art(file,{stage:'baseline',commands:cmds,results,tree_digest:before.digest,at:new Date().toISOString(),...(green?{green_reason:brief.acceptance_baseline_green}:{})});
  s.acceptance_baseline={key,status:green?'green-acknowledged':'red',file,...(green?{reason:brief.acceptance_baseline_green}:{})};
}

// 리뷰어가 테스트를 다시 돌리지 못해도 판단할 수 있게, 컨트롤러가 이 라운드에 직접 돌린 수용 명령 결과를 넘긴다.
// 그 뒤로 트리나 무시된 파일이 바뀌었으면 current:false다(오토파일럿이 증거를 넘길 때와 같은 기준).
function acceptanceContext(c,brief,known=null) {
  const s=c.s,a=s.acceptance;
  if(!brief?.acceptance_commands?.length)return null;
  const record=a?.round===s.iteration&&a.file?c.optional(a.file):null;
  if(!record)return {source:'controller',status:'not_run_this_round'};
  const ignored=a.ignored_after?c.optional(a.ignored_after):null;
  const current=a.tree_digest===(known??snapshot(c.root)).digest&&!!ignored&&!ignoredChanges(ignored,ignoredManifest(c.root,brief.acceptance_artifacts)).length;
  return {source:'controller',stage:record.stage,status:record.status,quiescent:record.quiescent===true,current,
    acceptance_test_changes:s.acceptance_test_changes??[],trusted_test_baseline:!(s.acceptance_test_changes?.length),
    note:'The controller itself ran these commands on the worker\'s tree; they are not worker claims. current:true means the tree has not changed since. A pass proves only what the commands test: still check every success criterion in the code.',
    ...(record.reason?{reason:record.reason}:{}),
    results:(record.results??[]).map(r=>({command:r.command,status:r.status,exit_code:r.exit_code,timed_out:r.timed_out===true,
      output_tail:String(r.output_tail??'').slice(-CONTEXT_OUTPUT_TAIL),
      ...(typeof r.output_failure_excerpt==='string'?{output_failure_line:r.output_failure_line??null,output_failure_excerpt:r.output_failure_excerpt.slice(0,CONTEXT_OUTPUT_TAIL)}:{})}))};
}

// 수용 테스트를 실행하고 기록한다. reference는 비교할 무시된 파일 목록(라운드 시작 또는 직전 실행 후).
// 그 뒤로 무시된 파일이 바뀌었으면 trust 없이는 실행하지 않는다. 실행이 트리를 바꿨으면 tree_changed에 남긴다.
function acceptanceRun(c,brief,stage,reference,{trust=false,known=null}={}) {
  const s=c.s,n=s.iteration;
  const ignoredNow=ignoredManifest(c.root,brief.acceptance_artifacts);
  const touched=reference?ignoredChanges(reference,ignoredNow):['(no ignored-file baseline for this round)'];
  const allow=operatorIgnoredAllow();
  const record={stage,round:n,at:new Date().toISOString(),commands:brief.acceptance_commands,...(allow.length?{operator_ignored_allow:allow}:{})};
  const name=`acceptance-${n}-${stage}${stage==='finish'?'':'-'+Date.now()}`;
  if(touched.length&&!trust){
    Object.assign(record,{status:'skipped',ignored_changes:touched.slice(0,50),
      reason:'gitignored files changed since the reference point, so repository code may not be what the snapshot shows; inspect them, then verify with acceptance_trust_ignored:true. If they are only test or build outputs that never run as code (a cache or a dist/ your build regenerates), list their globs in the brief\'s acceptance_artifacts (or have the operator set HF_ACCEPTANCE_IGNORED_ALLOW) so they are not compared'});
  } else {
    const before=known??snapshot(c.root),started=Date.now();
    record.results=supervisedAcceptance(c,brief,stage,before);
    // 벤치마크 시간 분해(tools/benchmark-report.mjs)가 일꾼 밖의 시간을 수용 실행과 나머지로 나눌 때 쓴다.
    record.duration_ms=Date.now()-started;
    record.quiescent=record.results.every(r=>r.quiescence?.quiescent===true);
    record.status=record.results.every(r=>r.status==='pass')?'pass':'fail';
    if(touched.length)record.trusted_ignored_changes=touched.slice(0,50);
    const after=snapshot(c.root);
    record.tree_changed=changes(before,after);
    if(!record.tree_changed.length&&after.digest!==before.digest)record.tree_changed=['(git status or index)'];
    record.tree_digest=after.digest;
    c.art(`${name}-ignored.json`,ignoredManifest(c.root,brief.acceptance_artifacts));
    record.ignored_after=`${name}-ignored.json`;
  }
  c.art(`${name}.json`,record);
  s.acceptance={round:n,stage,status:record.status,quiescent:record.quiescent===true,file:`${name}.json`,tree_digest:record.tree_digest??null,ignored_after:record.ignored_after??null};
  return record;
}

// ── 정적 검사(references/static-gate.md) ─────────────────────────────

// 수용 테스트와 반대로 손대지 않은 트리에서 통과해야 받는다. 처음부터 실패하는 린트는 일꾼이 만든 위반과 원래 있던 위반을 가르지 못한다.
// 작업이 시작된 뒤 명령이 바뀌면 손대지 않은 트리가 없으므로 unchecked로 적고 리드에게 보인다.
function staticBaseline(c,brief,known=null) {
  const s=c.s,cmds=brief.static_commands;
  if(!cmds)return;
  const key=crypto.createHash('sha256').update(JSON.stringify(cmds)).digest('hex').slice(0,16);
  if(s.static_baseline?.key===key)return;
  if(s.iteration>0){
    s.static_baseline={key,status:'unchecked',round:s.iteration,reason:'static_commands changed after work started; there is no untouched tree to prove they pass'};
    return;
  }
  const before=known??snapshot(c.root);
  const results=supervisedAcceptance(c,brief,'baseline',before,{kind:'static'});
  const after=snapshot(c.root);
  const dirty=changes(before,after);
  if(results.some(r=>r.quiescence?.quiescent!==true)||results.some(r=>r.code==='BUDGET_EXCEEDED')||budgetStatus(c.root,s).reason){
    if(!c.optional('initial-brief.json'))c.art('initial-brief.json',brief);
    if(!c.optional('baseline.json'))c.art('baseline.json',before);
    c.art(`static-baseline-${Date.now()}.json`,{stage:'baseline',results,tree_digest:after.digest});
    acceptanceHalt(c,{results,tree_changed:dirty});
    return false;
  }
  const error=staticBaselineError(results,dirty.length?dirty:after.digest!==before.digest?['(git status or index)']:[]);
  if(error)throw Object.assign(Error(error),{code:error.split(':')[0]});
  const file=`static-baseline-${Date.now()}.json`;
  c.art(file,{stage:'baseline',commands:cmds,results,tree_digest:before.digest,at:new Date().toISOString()});
  s.static_baseline={key,status:'green',file};
}

// static_protect에 든 파일 중 작업 시작 뒤 바뀐 것. init의 브리프가 정본이다.
function staticConfigChanges(c,brief,now=snapshot(c.root)) {
  const protect=c.optional('initial-brief.json')?.static_protect??brief.static_protect;
  if(!protect?.length)return [];
  return protectedChanges(read(path.join(c.taskdir(),'baseline.json')),now,protect);
}

function staticConfigRecord(c,brief,stage,paths) {
  const s=c.s,n=s.iteration,name=`static-${n}-${stage}`;
  const record={kind:'static',stage,round:n,at:new Date().toISOString(),commands:brief.static_commands,status:'config_changed',config_changed:paths,
    reason:'static_protect config files changed during the task, so the static checks did not run; the lead decides whether the change is legitimate'};
  c.art(`${name}.json`,record);
  s.static={round:n,stage,status:'config_changed',quiescent:true,file:`${name}.json`,tree_digest:null,ignored_after:null,config_changed:paths};
  s.static_config_changes=(s.static_config_changes??0)+1;
  s.last_errors=[`STATIC_CONFIG_CHANGED: ${paths.join(', ')} changed; static checks did not run and the round was not returned automatically. Inspect the config change before deciding`];
  return record;
}

// acceptanceRun과 같은 규칙으로 static_commands를 돌리고 static-N-<stage>.json에 남긴다.
function staticRun(c,brief,stage,reference,{trust=false,known=null}={}) {
  const s=c.s,n=s.iteration;
  const ignoredNow=ignoredManifest(c.root,brief.acceptance_artifacts);
  const touched=reference?ignoredChanges(reference,ignoredNow):['(no ignored-file baseline for this round)'];
  const record={kind:'static',stage,round:n,at:new Date().toISOString(),commands:brief.static_commands};
  const name=`static-${n}-${stage}${stage==='finish'?'':'-'+Date.now()}`;
  if(touched.length&&!trust){
    Object.assign(record,{status:'skipped',ignored_changes:touched.slice(0,50),
      reason:'gitignored files changed since the reference point, so a linter could run code the snapshot does not show; inspect them, then verify with acceptance_trust_ignored:true'});
  } else {
    const before=known??snapshot(c.root),started=Date.now();
    record.results=supervisedAcceptance(c,brief,stage,before,{kind:'static'});
    record.duration_ms=Date.now()-started;
    s.static_ms=(s.static_ms??0)+record.duration_ms;
    record.quiescent=record.results.every(r=>r.quiescence?.quiescent===true);
    record.status=record.results.every(r=>r.status==='pass')?'pass':'fail';
    if(touched.length)record.trusted_ignored_changes=touched.slice(0,50);
    const after=snapshot(c.root);
    record.tree_changed=changes(before,after);
    if(!record.tree_changed.length&&after.digest!==before.digest)record.tree_changed=['(git status or index)'];
    record.tree_digest=after.digest;
    c.art(`${name}-ignored.json`,ignoredManifest(c.root,brief.acceptance_artifacts));
    record.ignored_after=`${name}-ignored.json`;
  }
  c.art(`${name}.json`,record);
  s.static={round:n,stage,status:record.status,quiescent:record.quiescent===true,file:`${name}.json`,tree_digest:record.tree_digest??null,ignored_after:record.ignored_after??null};
  return record;
}

// 회귀 검사(regression-check.mjs). 바뀐 파일에 닿는 기존 시험을 한 번의 감독 실행 안에서 병렬로 돌리고, 실패만 순차로 다시 돌려
// 시작 트리(HEAD)와 비교한다. 결과는 regression-N-<시각>.json에 남고 s.regression이 이 라운드·트리에 대한 증거가 된다.
const RUNNER_REGRESSION=fileURLToPath(new URL('./regression-check.mjs',import.meta.url));
const quote=x=>'"'+String(x).replace(/"/g,'\\"')+'"';
function regressionRun(c,brief,reference,{trust=false,known=null}={}) {
  const s=c.s,n=s.iteration,spec=brief.regression_tests;
  const name=`regression-${n}-${Date.now()}`;
  const ignoredNow=ignoredManifest(c.root,brief.acceptance_artifacts);
  const touched=reference?ignoredChanges(reference,ignoredNow):['(no ignored-file baseline for this round)'];
  const before=known??snapshot(c.root);
  const record={kind:'regression',round:n,at:new Date().toISOString(),command:spec.command,globs:spec.files};
  if(touched.length&&!trust){
    Object.assign(record,{status:'skipped',ignored_changes:touched.slice(0,50),
      reason:'gitignored files changed since acceptance ran, so a test could run code the snapshot does not show; inspect them, then verify with acceptance_trust_ignored:true'});
  } else {
    const changed=taskChangeEvidence(c.taskdir(),s,before).changed;
    const selection=selectRegressionTests(c.root,spec,{changed,acceptanceCommands:brief.acceptance_commands??[]});
    Object.assign(record,{changed:changed.slice(0,200),selected:selection.files,candidates:selection.candidates,unsafe_paths:selection.unsafe.slice(0,20),truncated:selection.truncated});
    if(!selection.files.length)Object.assign(record,{status:'pass',files:0,regressions:[],tree_digest:before.digest});
    else {
      const input=path.join(c.taskdir(),`${name}-input.json`),out=path.join(c.taskdir(),`${name}-out.json`);
      atomic(input,{root:c.root,files:selection.files,command:spec.command,out,
        ...(spec.concurrency?{concurrency:spec.concurrency}:{}),...(spec.file_timeout_ms?{file_timeout_ms:spec.file_timeout_ms}:{}),...(spec.budget_ms?{budget_ms:spec.budget_ms}:{})});
      const started=Date.now();
      // 전체 시한은 예산이 끝나야 닿는 안전장치다: 첫 실행 예산과 확인 예산(각 budget) 뒤에 마지막으로 시작한 파일 두 개가 끝날 시간을 더한다.
      const hard=Math.min(3600000,Math.max(REGRESSION_TIMEOUT_MS,2*(spec.budget_ms??REGRESSION_BUDGET_MS)+2*(spec.file_timeout_ms??REGRESSION_FILE_TIMEOUT_MS)+60000));
      const results=supervisedAcceptance(c,brief,'regression',before,{kind:'regression',commands:[`${quote(process.execPath)} ${quote(RUNNER_REGRESSION)} ${quote(input)}`],timeout_ms:spec.timeout_ms??hard});
      record.duration_ms=Date.now()-started;
      record.results=results;
      record.quiescent=results.every(r=>r.quiescence?.quiescent===true);
      const run=results[0]?.status==='pass'&&fs.existsSync(out)?read(out):null;
      if(run)Object.assign(record,run,{status:run.status});
      else Object.assign(record,{status:'error',reason:`the regression runner did not finish (${results[0]?.code??results[0]?.status??'no result'}): ${String(results[0]?.output_tail??'').slice(-400)}`});
      const after=snapshot(c.root);
      record.tree_changed=changes(before,after);
      if(!record.tree_changed.length&&after.digest!==before.digest)record.tree_changed=['(git status or index)'];
      record.tree_digest=after.digest;
    }
  }
  c.art(`${name}.json`,record);
  s.regression={round:n,status:record.status,file:`${name}.json`,tree_digest:record.tree_digest??null,checked_digest:before.digest,regressions:(record.regressions??[]).length,
    ...(record.coverage?{coverage:record.coverage,not_run:record.not_run_count??0,unconfirmed:(record.unconfirmed??[]).length}:{})};
  return record;
}
function regressionRedo(record) {
  const files=record.regressions.map(r=>r.file);
  return {verdict:'redo',reviewed_by:'controller',rationale:`Existing tests that passed before this task now fail (${files.join(', ')}) during the controller's regression check`,
    blocking_criteria:regressionCriteria(record),commands_run:files.map(f=>record.command.replace('{file}',f)),independent_diff_review:true,
    regression_feedback:regressionFeedback(record)};
}
const regressionCurrent=(s,digest)=>s.regression?.round===s.iteration&&s.regression.status==='pass'&&s.regression.tree_digest===digest;
// VERIFY에서 회귀 검사를 돌린다. 이미 이 라운드·트리에서 통과했으면 다시 돌리지 않는다. 돌려보내면 applyReview 결과를, 아니면 null을 낸다.
// REVIEW에서 미리 돌릴 때(atReview)는 돌리지 못한 경우(skipped·error)에 멈추지 않고 리뷰로 넘어간다. VERIFY가 다시 요구한다.
function regressionGate(c,brief,input,now,{atReview=false}={}) {
  const s=c.s;
  if(!brief.regression_tests||regressionCurrent(s,now.digest))return null;
  const prev=s.acceptance?.round===s.iteration?s.acceptance:null;
  const reference=(prev?.ignored_after?c.optional(prev.ignored_after):null)??c.optional(`ignored-base-${s.iteration}.json`);
  const record=regressionRun(c,brief,reference,{trust:input.acceptance_trust_ignored===true,known:now});
  if(acceptanceHalt(c,record))return s;
  if(atReview&&['skipped','error'].includes(record.status)){c.save();return null;}
  if(record.status==='skipped'){c.save();throw Error(`REGRESSION_NOT_RUN: ${record.reason}. Changed: ${record.ignored_changes.join(', ')}`);}
  if(record.status==='error'){c.save();throw Error(`REGRESSION_UNAVAILABLE: ${record.reason}; see ${s.regression.file}`);}
  if(record.status==='fail'){
    if(s.owner==='lead'){c.save();throw Error('REGRESSION_FAILING: '+record.regressions.map(r=>r.file).join(', ')+' passed before the task and fail on the lead round; fix them before CLOSE');}
    return applyReview(c,regressionRedo(record),record.tree_digest);
  }
  c.save();
  return null;
}
// 리뷰 전에 회귀 검사를 미리 돌릴 라운드인가: 수용 테스트를 처음 통과한 라운드(아직 회귀 기록이 없다), 앞선 검사가 통과하지 못한
// 뒤의 라운드, 테이크오버 라운드. 매 라운드 돌리면 라운드마다 15~25분이 더 든다. 이 트리를 이미 검사했으면 다시 돌리지 않는다.
// 2026-12-11 large L01·L02: VERIFY에서만 돌아서, 리뷰 반려가 이어져 VERIFY에 닿지 못한 두 작업에서 한 번도 돌지 않았다(L01은 회귀 3개).
export function regressionDueAtReview(s,brief) {
  if(s.phase!=='REVIEW'||!brief?.regression_tests)return false;
  const r=s.regression;
  if(r?.round===s.iteration&&r.checked_digest===s.post_digest)return false;
  const takeover=s.owner==='lead'||(s.directed_takeovers??[]).some(t=>t.round===s.iteration);
  return !r||r.status!=='pass'||takeover;
}
// 오토파일럿이 VERIFY에 닿으면 리드를 부르기 전에 이 명령으로 회귀 검사를 먼저 돌린다(리드 토큰을 쓰지 않는다).
// REVIEW에서는 regressionDueAtReview인 라운드에 위임 리뷰보다 먼저 돌린다. 회귀가 있으면 리뷰어를 쓰지 않고 바로 돌려보낸다.
function regression(c,input) {
  const s=c.s;
  if(!['REVIEW','VERIFY'].includes(s.phase))throw Error('Invalid phase '+s.phase+' for regression');
  if(s.phase==='REVIEW'&&(s.open_consult||s.pending_review))throw Error('A review is already open or pending for this round; settle it first');
  const brief=read(path.join(c.taskdir(),`brief-${s.iteration}.json`));
  if(!brief.regression_tests)throw Error('This task has no regression_tests');
  const now=snapshot(c.root);
  if(now.digest!==s.post_digest){s.phase='RECOVERY_REQUIRED';c.save();throw Error('Tree drift during the regression check');}
  return regressionGate(c,brief,input,now,{atReview:s.phase==='REVIEW'})??s;
}

// 직전 라운드가 같은 일꾼의 failed 결과를 컨트롤러가 되돌린 라운드였는지. failed 자동 반려는 연속 한 번까지다.
function previousFailedReturn(s) {
  const last=(s.reviews??[]).at(-1);
  return Boolean(last&&last.reviewed_by==='controller'&&last.worker_status==='failed'&&last.owner===s.owner&&last.round===s.iteration-1);
}

// 컨트롤러 재지시. 정적 검사와 수용 테스트 실패를 한 번에 싣는다. 같은 명령으로 두 번 되돌아가면 반복 반려 규칙에 걸린다.
function controllerRedo(brief,when,st,acc) {
  const sf=st?.status==='fail'?st.results.filter(r=>r.status!=='pass'):[];
  const af=acc?.status==='fail'?acc.results.filter(r=>r.status!=='pass'):[];
  const what=[sf.length?`Static checks failed (${sf.map(r=>r.command).join(', ')})`:null,af.length?`${sf.length?'a':'A'}cceptance commands failed (${af.map(r=>r.command).join(', ')})`:null].filter(Boolean).join(' and ');
  return {verdict:'redo',reviewed_by:'controller',rationale:`${what} ${when}`,
    blocking_criteria:[...staticCriteria(sf),...failureCriteria(brief,af)],
    commands_run:[...(sf.length?brief.static_commands:[]),...(af.length?brief.acceptance_commands:[])],
    independent_diff_review:true,
    ...(sf.length?{static_feedback:staticFeedback(st.results)}:{}),...(af.length?{acceptance_feedback:failureFeedback(acc.results)}:{})};
}

// A durable marker prevents a controller crash from converting an unfinished test
// into reusable evidence. Only proven shutdown or explicit lead recovery clears it.
const acceptanceMarker=c=>path.join(c.dir,'locks/acceptance.json');
// 정적 검사도 같은 실행기와 같은 표식을 쓴다(둘이 동시에 돌지 않는다). kind:'static'이면 static_commands를 돌린다.
function supervisedAcceptance(c,brief,stage,before,{kind='acceptance',commands:given=null,timeout_ms:givenTimeout=null}={}) {
  const s=c.s,budget=budgetStatus(c.root,s);
  const commands=given??(kind==='static'?brief.static_commands:brief.acceptance_commands);
  const timeout_ms=givenTimeout??(kind==='static'?brief.static_timeout_ms??STATIC_TIMEOUT_MS:brief.acceptance_timeout_ms);
  const deadline_ms=s.limits?.max_wall_ms===undefined?null:Date.parse(s.started_at)+s.limits.max_wall_ms;
  if(budget.reason)return commands.map(command=>({command,status:'not_run',code:'BUDGET_EXCEEDED',
    output_tail:'',quiescence:{quiescent:true,reason:'Budget exhausted; command not started'}}));
  atomic(acceptanceMarker(c),{state:s,brief,baseline:c.optional('baseline.json')??before,stage,kind,at:new Date().toISOString()});
  const results=runCommands(c.root,commands,{timeout_ms,deadline_ms});
  if(results.every(r=>r.quiescence?.quiescent===true))fs.unlinkSync(acceptanceMarker(c));
  return results;
}

function acceptanceHalt(c,evidence) {
  const s=c.s,unsafe=evidence?.results?.find(r=>r.quiescence?.quiescent!==true);
  const unavailable=evidence?.results?.some(r=>r.code==='PROCESS_TABLE_UNAVAILABLE'||r.code==='PROCESS_TABLE_TIMEOUT');
  const budget=budgetStatus(c.root,s);
  if(unsafe||unavailable||evidence?.tree_changed?.length){
    // 무엇을 멈춰야 하는지 이름·PID로 보여 준다. 출처 불명(orphan_check) 여부도 함께 남긴다.
    const left=(unsafe?.quiescence?.remaining??[]).slice(0,5).map(p=>`${p.name??'?'} pid=${p.pid} parent=${p.parent}${p.orphan_check?' unattributed':''}`).join(', ');
    s.last_errors=[unsafe?`ACCEPTANCE_NOT_QUIESCENT: ${unsafe.quiescence?.reason??'Missing termination evidence'}${left?` (${left})`:''}; stop the processes before recovery`
      :unavailable?'ACCEPTANCE_UNAVAILABLE: process inventory unavailable; restore inventory access before recovery'
      :'Acceptance commands changed the tree: '+evidence.tree_changed.join(', ')+'; restore the tree before recovery'];
    s.phase='RECOVERY_REQUIRED';c.save();return true;
  }
  if(budget.reason||evidence?.results?.some(r=>r.code==='BUDGET_EXCEEDED')){
    s.last_errors=[`BUDGET_EXCEEDED: ${budget.reason??'max_wall_ms'}`];
    // Worker shutdown was already confirmed by finish, and acceptance is quiescent.
    if(s.writer){release(c.root,s.writer.token);s.writer=null;}
    s.phase='BLOCKED';c.save();return true;
  }
  return false;
}

// ── 리뷰 ────────────────────────────────────────────────────────────

// 소모된 grant 일꾼(Opus 리드면 Sonnet/Sol)의 승인은 자동 교체로 넘어가지 않는다. 같은 작성자의 다음 라운드는 새 승인이 있어야 시작한다.
const consumedSpecialist=s=>s.configuration.review?.strategy==='lead-gated-adaptive'
  &&grantOnly(s.configuration).includes(s.owner)
  &&s.implement_grant?.executor===s.owner&&s.implement_grant.round!=null;

// 판정을 적용한다. 리드가 직접 내린 판정이든 위임 리뷰어의 판정이든 같은 규칙을 거친다.
// treeDigest: the digest the caller's acceptance run recorded after the commands in this same action.
function applyReview(c,input,treeDigest=null) {
  const s=c.s;
  contract.review(input);
  if((treeDigest??snapshot(c.root).digest)!==s.post_digest){
    s.phase='RECOVERY_REQUIRED';
    c.save();
    throw Error('Tree drift before review');
  }
  const raw=read(path.join(c.taskdir(),`raw-result-${s.iteration}.json`));
  if(input.verdict==='pass'&&!approvableResult(s,raw))throw Error('Incomplete result cannot pass');

  const verdict=input.verdict==='escalate'?'alternative':input.verdict;
  if(verdict==='takeover'&&input.reviewed_by!=='lead')throw Error('Only the lead can order a takeover');
  if(verdict==='takeover'&&c.idleWorkers().length){
    throw Error('Workers still have budget ('+c.idleWorkers().join(', ')+'); make them work instead of taking over');
  }
  if(verdict==='alternative'&&(s.owner==='lead'||!c.pool().some(e=>e!==s.owner&&c.canWork(e)))){
    throw Error('No alternative executor with budget; redo or report');
  }

  const cumulative=taskChangeEvidence(c.taskdir(),s);
  const record={...input,verdict,owner:s.owner,round:s.iteration,
    reviewed_changed_files:cumulative.changed,unattributed_changes:cumulative.unattributed_changes,reviewed_digest:s.post_digest};
  // VERIFY에서 수용 테스트가 되돌린 경우 같은 라운드에 리드의 pass 기록이 이미 있다.
  const reviewFile=fs.existsSync(path.join(c.taskdir(),`review-${s.iteration}.json`))?`review-${s.iteration}-verify.json`:`review-${s.iteration}.json`;
  c.art(reviewFile,record);
  if(!record.consult_id)captureFindings(c.root,s,c.taskdir(),{file:reviewFile,round:s.iteration,digest:s.post_digest,reviewer:record.reviewed_by,verdict,blocking:record.blocking_criteria,findings:record.findings},c.optional(`post-${s.iteration}.json`));
  s.reviews.push(record);
  s.pending_review=null;
  const assessment=contract.escalation(s.reviews.filter(r=>r.owner===s.owner),s.result_failures,input.complexity??{});
  const from=s.phase;

  if(verdict==='pass')s.phase='VERIFY';
  else if(verdict==='decision')s.phase='DECISION_REQUIRED';
  else if(verdict==='takeover')s.phase=c.takeoverOrBlocked();
  else if(verdict==='alternative')s.phase='ALTERNATIVE_REQUIRED';
  else if(s.owner==='lead')s.phase='BLOCKED';
  // 같은 반려 사유를 두 번 받은 일꾼은 다른 일꾼이 있으면 교체한다.
  else if(consumedSpecialist(s))s.phase='REDO';
  else if(!c.canWork(s.owner)||(assessment.hard&&c.pool().some(x=>x!==s.owner&&c.canWork(x))))s.phase=c.exhausted();
  else s.phase='REDO';

  if(!['VERIFY','REDO','DECISION_REQUIRED'].includes(s.phase)){
    s.escalations.push({...assessment,from:s.owner,to:s.phase,round:s.iteration,reason:input.rationale,prior_phase:from});
  }
  // 같은 실수가 반복돼 교체할 때는 바로 다음 일꾼에게 넘기기 전에 위원회로 원인부터 보라고 권한다.
  const committeeFits=(s.consult_runs??0)+2<=CONSULT_CAP;
  s.hint=assessment.hard&&s.phase==='ALTERNATIVE_REQUIRED'&&committeeFits
    ?{suggest:'consult',mode:'committee',reason:'repeated failure; get a root cause and plan before the next worker'}
    :null;
  s.escalation_assessment=assessment;
  c.save();
  return s;
}

function review(c,input) {
  if(c.writerHeld())throw Error('Writer still present; recover');
  const s=c.s;
  // 옵트인 작업의 출구는 review()가 아니다. 게이트에 있으면 액션 자체가 거부되고, REVIEW에 있어도 채택으로 VERIFY에 닿지 않는다.
  if(s.configuration.review?.strategy==='lead-gated-adaptive'){
    throw Error('ADAPTIVE_REVIEW: the lead cannot replace a missing independent review; record a lead-decision');
  }
  // adopt: 보류된 위임 판정을 그대로 채택. 아니면 리드 자신의 판정(위임 판정이 있었다면 덮어쓴 것으로 기록).
  // 수렴하지 않아 넘어온 반려를 다시 돌려보내려면(채택이든 리드 자신의 반려든) brief에 적힌 항목 중 아직 안 된 것을 이름으로 적어야 한다.
  // brief가 이름 붙이지 않은 새 경우만 남았으면 pass하고 follow_ups로 남긴다(L01 run 11: 리드가 새 AC1 신호 유형마다 일곱 번 다시 돌려보냈다).
  const stuck=c.s.pending_review?.not_converging;
  if(stuck&&(input.adopt===true||input.verdict!=='pass')&&!(Array.isArray(input.unmet_stated_items)&&input.unmet_stated_items.length)){
    throw Error(`NOT_CONVERGING: ${stuck.criteria.join(', ')} was already rejected in ${stuck.rounds} earlier rounds. To send it back again, list in unmet_stated_items the items the brief's success criteria name that are still unmet or regressed. If only cases the brief does not name remain, pass and list them in follow_ups`);
  }
  if(input.adopt===true){
    if(!c.s.pending_review)throw Error('No pending delegated review to adopt');
    const held=c.s.pending_review;
    const out=applyReview(c,{...held,adopted_by_lead:true,...(stuck?{unmet_stated_items:input.unmet_stated_items}:{})});
    settleShadow(c,held.consult_id,held.verdict,'lead-adopt');
    return out;
  }
  const overridden=c.s.pending_review
    ?{overrode:c.s.pending_review.reviewed_by,overrode_verdict:c.s.pending_review.verdict}
    :{};
  // 수용 명령이 없고 리드가 구현자와 같은 계열이면(Claude 리드의 Sonnet·Haiku·takeover 라운드) 리드의 pass는 독립 증거가 아니다. 여기서 막아 REVIEW에 머물게 한다.
  if(input.verdict==='pass'&&!c.optional(`brief-${s.iteration}.json`)?.acceptance_commands?.length){
    const implementer=s.owner??'lead',cfg=s.configuration;
    if(!independent(memberFamilyOf(cfg,'lead'),memberFamilyOf(cfg,implementer)))throw Error(`SAME_FAMILY_REVIEW: this task has no acceptance_commands and the lead shares the implementer's model family (${implementer}: ${memberFamilyOf(cfg,implementer)}); the lead's own pass is not independent evidence. Run delegate-review with a reviewer from another family, or give a redo/alternative/decision verdict yourself`);
  }
  const heldId=c.s.pending_review?.consult_id;
  const out=applyReview(c,{...input,reviewed_by:'lead',...overridden});
  settleShadow(c,heldId,input.verdict,'lead');
  return out;
}

// 리드 설계 패킷(design-packet.mjs). 첫 라운드 전(PLAN)에만 받는다. 다시 부르면 그 전까지는 바꿀 수 있고, 첫 begin 뒤로는 고정이다.
// 파일은 라운드마다 다시 읽으므로 state에 digest를 두고 begin·상담이 같은 내용인지 확인한다.
function design(c,input) {
  const s=c.s;
  if(s.iteration!==0)throw Error('DESIGN: the design is fixed once the first round has begun');
  const d=validDesign(input);
  const file=path.join(c.taskdir(),'design.json');
  atomic(file,d);
  s.design={digest:designDigest(d),edge_cases:d.edge_cases.length,checks:d.checks?.length??0,recorded_at:new Date().toISOString()};
  c.save();
  return {status:'recorded',design:s.design,file,next_action:'begin (or autopilot): every implement brief carries brief.design and every review checks its edge_cases'};
}
// 기록된 설계를 읽는다. 파일이 state의 digest와 다르면 거절한다(설계는 리드 계약의 일부다).
function recordedDesign(c) {
  const s=c.s;
  if(!s.design)return null;
  const d=c.optional('design.json');
  if(!d||designDigest(d)!==s.design.digest)throw Error('DESIGN: design.json does not match the recorded digest');
  return d;
}

function decide(c,input) {
  const s=c.s;
  if(typeof input.decision!=='string'||!input.decision.trim())throw Error('Record architecture decision');
  // Outside DECISION_REQUIRED, decide only answers the question the last round's worker asked; the phase stays as it is.
  if(s.phase!=='DECISION_REQUIRED'){
    const question=workerQuestion(c);
    if(!question||question.answered)throw Error(`Invalid phase ${s.phase} for decide: no unanswered worker question in round ${s.iteration}`);
    c.art(`decision-${s.iteration}.json`,input);
    c.save();
    return {...s,answered_question:{round:question.round,question:question.text},next_action:'begin with lead_feedback; the answer goes to the worker first'};
  }
  c.art(`decision-${s.iteration}.json`,input);
  s.phase=s.owner!=='lead'&&(c.canWork(s.owner)||consumedSpecialist(s))?'REDO':c.exhausted();
  c.save();
  return s;
}

// 이번 라운드를 통과시킨 리뷰어들(리드 리뷰, 위임 리뷰, 리드 게이트의 위임 판정) 중 구현자와 독립인 계열이 없으면 그 사실을 돌려준다.
function sameFamilyApproval(c,approval,digest) {
  const s=c.s,cfg=s.configuration,implementer=s.owner??'lead',family=memberFamilyOf(cfg,implementer);
  const reviewers=new Set();
  for(const r of s.reviews)if(r.verdict==='pass'&&r.round===s.iteration&&r.reviewed_digest===digest&&r.reviewed_by)reviewers.add(r.reviewed_by);
  if(approval?.decision==='APPROVE'){
    reviewers.add('lead');
    for(const r of s.review_results?.[s.iteration]??[])if(r.ok&&!r.superseded&&r.verdict==='pass')reviewers.add(r.executor);
  }
  const names=[...reviewers].filter(r=>r!=='delegated-policy'&&r!=='controller');
  const crossed=names.some(r=>independent(memberFamilyOf(cfg,r),family));
  return crossed?null:{implementer,family,reviewers:names.map(r=>`${r} (${memberFamilyOf(cfg,r)})`)};
}

function verify(c,input) {
  const s=c.s;
  const brief=read(path.join(c.taskdir(),`brief-${s.iteration}.json`));
  const auto=!!brief.acceptance_commands;
  // brief에 acceptance_commands가 있으면 컨트롤러가 직접 돌린 결과가 증거다. 리드가 적는 tests는 그때 선택 사항이다.
  const manual=Array.isArray(input.tests)&&input.tests.length>0;
  const passing=input.acceptance_satisfied===true&&(manual||auto)
    &&(!manual||input.tests.every(t=>typeof t.command==='string'&&t.command.trim()&&t.status==='pass'));
  if(!passing)throw Error(auto?'acceptance_satisfied:true required (the controller runs acceptance_commands itself)':'Passing verification evidence required');
  const accepted=input.allow_out_of_scope===undefined?[]:parseScopeExceptions(input.allow_out_of_scope,c.root);
  const now=snapshot(c.root);
  if(now.digest!==s.post_digest){
    s.phase='RECOVERY_REQUIRED';
    c.save();
    throw Error('Tree drift during verification');
  }
  const cumulative=taskChangeEvidence(c.taskdir(),s,now);
  const approval=s.reviews.findLast(r=>r.verdict==='pass'&&r.round===s.iteration&&r.reviewed_digest===now.digest)
    ??(s.lead_decision?.decision==='APPROVE'&&s.lead_decision.round===s.iteration&&s.lead_decision.baseline_digest===now.digest?s.lead_decision:null);
  const unreviewed=cumulative.unattributed_changes.filter(file=>!approval?.reviewed_changed_files?.includes(file));
  if(unreviewed.length){
    s.phase='RECOVERY_REQUIRED';s.last_errors=[`UNREVIEWED_CHANGES: ${unreviewed.join(', ')}; recover and review the cumulative task diff`];c.save();
    throw Error(s.last_errors[0]);
  }
  // 수용 명령이 없으면 컨트롤러가 직접 돌린 증거가 없다. 그때는 구현자와 다른 계열의 통과 리뷰가 있어야 닫는다(R1·R3).
  // 같은 계열(예: Claude 리드가 Haiku 결과를 직접 리뷰)은 구현과 검증이 같은 오해를 공유할 수 있다.
  if(!auto){
    const same=sameFamilyApproval(c,approval,now.digest);
    if(same)throw Error(`SAME_FAMILY_VERIFICATION: without acceptance_commands the controller has no independent evidence, so CLOSE needs a passing review from a model family other than the implementer's (${same.implementer}: ${same.family}); approving reviewers: ${same.reviewers.join(', ')||'none'}. Run delegate-review with a reviewer from another family (allowed in VERIFY for this), or start a new task with acceptance_commands and a protected red-first test`);
  }
  const guarded=protectedViolations(c,now);
  if(guarded.length)throw Error(`ACCEPTANCE_TEST_MODIFIED: protected files changed since the task started (${guarded.join(', ')}); verification cannot close with them changed`);
  const modifiedTests=modifiedAcceptanceTests(read(path.join(c.taskdir(),'baseline.json')),now,c.optional('initial-brief.json'));
  if(modifiedTests.length&&(typeof input.acceptance_test_change_reason!=='string'||!input.acceptance_test_change_reason.trim()))throw Error(`ACCEPTANCE_TEST_MODIFIED: ${modifiedTests.join(', ')}; independently inspect the tests and implementation, then provide acceptance_test_change_reason before CLOSE. PASS alone is insufficient`);
  // 마지막 관문: 라운드 단위 검사를 다 통과했어도, 최초 기준선과 비교해 허용 범위 밖 변경이 남아 있으면 닫지 않는다.
  const before=s.scope_exceptions;
  s.scope_exceptions=[...(before??[]),...stampExceptions(accepted,s.iteration)];
  const stray=c.outsideBaseline(now);
  if(stray.length){
    s.scope_exceptions=before;
    throw Error(`Out-of-scope changes since the baseline: ${stray.join(', ')}; revert them (the task will need another round), or pass allow_out_of_scope [{path, reason}] to accept them knowingly`);
  }
  if(acceptanceHalt(c,null)){s.scope_exceptions=before;c.save();return s;}
  // 정적 검사: 통과하지 않은 작업은 닫지 않는다. 보호 설정 파일이 바뀌었으면 리드가 사유를 적어야 그 설정으로 다시 돌린다.
  let staticEvidence=null;
  if(brief.static_commands){
    const configChanged=staticConfigChanges(c,brief,now);
    if(configChanged.length&&(typeof input.static_config_change_reason!=='string'||!input.static_config_change_reason.trim())){
      s.scope_exceptions=before;
      throw Error(`STATIC_CONFIG_CHANGED: ${configChanged.join(', ')} changed since the task started; inspect the change (a worker may have turned a rule off), then provide static_config_change_reason to run the static checks with it`);
    }
    const prev=s.static?.round===s.iteration?s.static:null;
    const after=prev?.ignored_after?c.optional(prev.ignored_after):null;
    const proven=prev?.quiescent===true&&passingStaticRecord(prev.file?c.optional(prev.file):null,brief.static_commands,s.iteration,now.digest);
    const ignoredNow=after&&proven?ignoredManifest(c.root,brief.acceptance_artifacts):null;
    if(ignoredNow&&!ignoredChanges(after,ignoredNow).length)staticEvidence={status:'pass',reused:prev.file};
    else {
      staticEvidence=staticRun(c,brief,'verify',after??c.optional(`ignored-base-${s.iteration}.json`),{trust:input.acceptance_trust_ignored===true,known:now});
      if(acceptanceHalt(c,staticEvidence)){s.scope_exceptions=before;c.save();return s;}
      if(staticEvidence.status==='skipped'){
        s.scope_exceptions=before;c.save();
        throw Error(`STATIC_NOT_PASSING: static commands not run: ${staticEvidence.reason}. Changed: ${staticEvidence.ignored_changes.join(', ')}`);
      }
      if(staticEvidence.status==='fail'){
        s.scope_exceptions=before;
        if(s.owner==='lead'){c.save();throw Error('STATIC_NOT_PASSING: '+staticEvidence.results.filter(r=>r.status!=='pass').map(r=>r.command).join(', ')+' failed on the lead round; fix it before CLOSE');}
        return applyReview(c,controllerRedo(brief,'during verification',staticEvidence,null),staticEvidence.tree_digest);
      }
    }
    if(configChanged.length)staticEvidence={...staticEvidence,config_changed:configChanged,config_change_reason:input.static_config_change_reason.trim().slice(0,500)};
  }
  let evidence=null;
  if(auto){
    // finish 직후 실행이 통과했고 그 뒤로 트리와 무시된 파일이 그대로면 같은 상태에 대한 같은 증거이므로 다시 돌리지 않는다.
    const prev=s.acceptance?.round===s.iteration?s.acceptance:null;
    const after=prev?.ignored_after?c.optional(prev.ignored_after):null;
    const priorEvidence=prev?.file?c.optional(prev.file):null;
    const proven=prev?.quiescent===true&&passingAcceptanceRecord(priorEvidence,brief.acceptance_commands,s.iteration,now.digest);
    const ignoredNow=after&&proven&&prev.status==='pass'&&prev.tree_digest===now.digest?ignoredManifest(c.root,brief.acceptance_artifacts):null;
    if(ignoredNow&&!ignoredChanges(after,ignoredNow).length)evidence={status:'pass',reused:prev.file};
    else {
      evidence=acceptanceRun(c,brief,'verify',after??c.optional(`ignored-base-${s.iteration}.json`),{trust:input.acceptance_trust_ignored===true,known:now});
      if(acceptanceHalt(c,evidence)){s.scope_exceptions=before;c.save();return s;}
      if(evidence.status==='skipped'){
        s.scope_exceptions=before;
        c.save();
        throw Error(`Acceptance commands not run: ${evidence.reason}. Changed: ${evidence.ignored_changes.join(', ')}`);
      }
      // VERIFY에서 실패하면 닫지 않고 finish 때와 같은 규칙으로 되돌린다(리드 라운드는 BLOCKED).
      if(evidence.status==='fail'){
        s.scope_exceptions=before;
        return applyReview(c,controllerRedo(brief,'during verification',null,evidence),evidence.tree_digest);
      }
    }
  }
  if(acceptanceHalt(c,null))return s;
  // 회귀 검사: 오토파일럿이 이미 돌렸으면 그 결과를 쓰고, 아니면 여기서 돌린다. 회귀가 있으면 닫지 않고 일꾼에게 돌려보낸다.
  if(brief.regression_tests){
    let returned;
    try{returned=regressionGate(c,brief,input,now);}catch(e){s.scope_exceptions=before;c.save();throw e;}
    if(returned){s.scope_exceptions=before;return returned;}
  }
  // AC 추적표는 컨트롤러가 실행한 마지막 수용 결과로 만든다. 명령이 없는 기준은 리뷰로 확인된 것으로만 적는다.
  const results=auto&&s.acceptance?.file?(c.optional(s.acceptance.file)?.results??[]):[];
  const ac=acTable(brief,results,{reviewed:true});
  const unproven=ac.filter(r=>r.status==='FAIL'||r.status==='NOT_RUN');
  if(unproven.length){s.scope_exceptions=before;throw Error('AC_NOT_PROVEN: '+unproven.map(r=>r.id).join(', ')+' has no passing acceptance result');}
  c.art('verification.json',{...input,acceptance_test_changes:modifiedTests,...(evidence?{acceptance:evidence.reused?evidence:{file:s.acceptance.file,status:evidence.status}}:{}),
    ...(staticEvidence?{static:staticEvidence.reused?staticEvidence:{file:s.static.file,status:staticEvidence.status,...(staticEvidence.config_changed?{config_changed:staticEvidence.config_changed,config_change_reason:staticEvidence.config_change_reason}:{})}}:{}),ac_table:ac,
    ...(brief.regression_tests&&s.regression?{regression:{file:s.regression.file,status:s.regression.status}}:{}),
    changed_files:cumulative.changed,unattributed_changes:cumulative.unattributed_changes});
  s.phase='CLOSE';
  s.closed_at=new Date().toISOString();
  s.ac_table=ac.map(({id,status})=>({id,status}));
  // PR 설명 초안. 커밋·푸시는 하지 않으며 저장소가 아니라 제어 폴더에 쓴다.
  try{
    const draft=prDraft({state:s,brief,table:ac,...draftInputs(c.taskdir(),s,now)});
    fs.writeFileSync(path.join(c.taskdir(),'pr-draft.md'),draft);
    s.pr_draft=path.join(c.taskdir(),'pr-draft.md');
  }catch(e){s.pr_draft_error=e.message;}
  c.save();
  return s;
}

// ── 복구 ────────────────────────────────────────────────────────────

// 쓰기 lease가 남아 있으면 recover는 그 토큰을 요구한다. 토큰 값은 오류에 싣지 않고 어디서 찾는지만 알려 준다.
function recoverToken(c,token) {
  if(read(path.join(c.dir,'locks/writer.json')).token===token)return;
  throw Error(`RECOVER_TOKEN: ${token===undefined?'recover needs token, the writer token of the active lease':'token does not match the active writer lease'}. `
    +`It is the "token" field of the begin output for this round, and the "token" field of ${path.join(c.dir,'locks','writer.json')}; pass it as recover token. Nothing was changed`);
}

function recover(c,input) {
  const s=c.s;
  if(input.quiescent!==true||typeof input.reason!=='string'||!input.reason.trim()){
    throw Error('Recovery requires stopped writers and rationale');
  }
  if(c.writerHeld())recoverToken(c,input.token);
  // 범위 밖에 남은 파일을 리드가 알고 받아들이는 경우. 상태를 바꾸기 전에 입력부터 검사한다.
  const accepted=input.allow_out_of_scope===undefined?[]:parseScopeExceptions(input.allow_out_of_scope,c.root);
  // 실행 중인 라운드가 결과 없이 끝났다(시간 초과·비정상 종료). 검증에 실패한 결과와 같이 센다.
  // 세지 않으면 같은 일꾼이 계속 시간 초과돼도 REDO만 남고, REDO에서는 일꾼을 바꿀 수 없어 리드가 갇힌다.
  // 그 일꾼 세션도 버린다. 시간 초과로 죽인 세션을 다음 라운드가 이어받으면 Grok은 세션을 여는 단계에서 멈춘다
  // (L02·L03 HF: 이어받은 4번 모두 session_create에서 멈춰 20분 시간 초과, 새 세션은 4번 모두 정상 작동).
  if(s.phase==='EXECUTING'&&s.iteration>0&&!c.optional(`result-${s.iteration}.json`)){
    s.result_failures=(s.result_failures??0)+1;
    if(s.owner&&s.owner!=='lead'&&s.sessions?.[s.owner])s.sessions[s.owner]=null;
  }
  if(['PLAN','REDO','ALTERNATIVE_REQUIRED','TAKEOVER_REQUIRED'].includes(s.phase)){
    // 디스패치 전에 컨트롤러가 죽어 남은 고아 lease. 소모된 시도는 되돌리지 않는다.
    const orphan=assertLease(c.root,input.token);
    if(orphan.task_id!==s.task_id)throw Error('Orphan lease belongs to another task');
    if(orphan.round>s.iteration)s.attempts[orphan.owner]++;
    s.owner=orphan.owner;
    s.iteration=Math.max(s.iteration,orphan.round);
  }
  s.scope_exceptions=[...(s.scope_exceptions??[]),...stampExceptions(accepted,s.iteration)];
  const current=snapshot(c.root);
  c.art(`recovery-${Date.now()}.json`,{...input,current,prior_phase:s.phase,expected_digest:s.post_digest??null});
  s.phase='RECOVERY_REQUIRED';
  c.save();
  if(c.writerHeld())release(c.root,input.token);
  s.writer=null;
  s.post_digest=current.digest;s.pending_review=null;
  fs.rmSync(acceptanceMarker(c),{force:true});
  s.phase=s.iteration===0?'PLAN':s.result_failures>=2||s.owner==='lead'||(!c.canWork(s.owner)&&!consumedSpecialist(s))?c.exhausted():'REDO';
  c.save();
  return s;
}

// allow_out_of_scope: [{path, reason}]. 범위 밖 변경을 알고 받아들일 때 남기는 기록이다.
// 공유 git 설정은 일꾼이 아니어도 바뀐다: `git push -u`나 `checkout -b`의 추적 설정, `worktree add`, 같은 저장소를 쓰는 다른 worktree.
// 스냅샷은 이 파일들의 해시를 라운드 앞뒤로 비교하므로 그런 변경도 범위 밖으로 잡히고, 되돌릴 수 없는 변경이면 복구할 길이 없었다.
// 그래서 설정·무시 규칙 파일만 예외로 받을 수 있게 한다. 훅(.git/hooks/*)은 코드라서 어떤 경우에도 받지 않는다.
// 설정은 명령을 실행할 수 있으므로(core.fsmonitor, 별칭, 필터 등) 지금 그런 항목이 하나도 없을 때만 받는다.
const GIT_CONTROL_EXCEPTIONS=new Set(['.git/config','.git/config.worktree','.git/info/exclude','.git/info/attributes']);
const gitConfigRisk=root=>riskyGitConfig(root).filter(entry=>!entry.startsWith('active hook '));

function parseScopeExceptions(list,root) {
  const named=Array.isArray(list)&&list.every(e=>e&&typeof e.reason==='string'&&e.reason.trim());
  const valid=named&&list.every(e=>contract.safePath(e.path)||GIT_CONTROL_EXCEPTIONS.has(e.path));
  if(!valid)throw Error('Invalid allow_out_of_scope: a list of {path, reason} with a repository-relative path and a reason (.git/hooks and other .git paths are never accepted; only .git/config, .git/config.worktree, .git/info/exclude and .git/info/attributes can be)');
  if(list.some(e=>GIT_CONTROL_EXCEPTIONS.has(e.path))){
    const risky=gitConfigRisk(root);
    if(risky.length)throw Error(`Invalid allow_out_of_scope: the git config has entries that can run commands (${risky.slice(0,5).join('; ')}); remove them (git config --unset ...) or restore the file, then record the exception`);
  }
  return list.map(e=>({path:e.path,reason:e.reason}));
}
const stampExceptions=(list,round)=>list.map(e=>({...e,round,at:new Date().toISOString()}));

// ── 진입점 ──────────────────────────────────────────────────────────

const LEAD_DECISIONS=['APPROVE','REDO','REASSIGN_TO_SONNET','REASSIGN_OTHER','ESCALATE','BLOCK'];
const namedEvidence=v=>typeof v==='string'?v.trim().length>0:Array.isArray(v)&&v.length>0&&v.every(x=>typeof x==='string'&&x.trim());

function roundUsage(c) {
  const file=`usage-${c.s.iteration}.json`;
  const usage=c.optional(file);
  return usage?{recorded:true,file,usage}:{recorded:false};
}

function nextGrant(s,executor,strategy,criticality,reason) {
  if(executor===apexMember(s.configuration)&&(s.apex_rounds??0)>=APEX_ROUND_CAP)throw Error(`ROLE_GATE: ${display(executor)} APEX round cap reached; BLOCK or approve verified work`);
  if(s.implement_grant&&s.implement_grant.round==null)throw Error('ROLE_GATE: an implement grant is already open');
  return makeGrant({executor,strategy,criticality,reason,revision:(s.implement_grant?.revision??0)+1});
}

// 옵트인 작업의 최종 판정. 모델 호출은 하지 않고, APPROVE도 CLOSE로 가지 않는다.
// Opus 리뷰 자리. Opus보다 위 모델(Fable)이 리드일 때만 Opus를 리뷰어 명단 끝에 넣고, 그 밖의 리드에서는 명단에서 뺀다.
// 팀 파일이나 벤더 정책이 Opus를 껐으면 넣지 않는다. 결과는 작업 동안 고정된다.
function opusSeat(configuration) {
  const reviewers=configuration.review.reviewers;
  const eligible=memberEligible('opus',configuration.lead_model);
  const off=(configuration.team&&!configuration.team.enabled.includes('opus'))||!vendorAllowed(configuration,'opus');
  const next=eligible&&!off?[...new Set([...reviewers,'opus'])]:reviewers.filter(e=>e!=='opus');
  if(!next.length)throw Error('Invalid HyperFusion configuration: review.reviewers lists only opus, which reviews only under a Fable lead');
  return next.length===reviewers.length&&next.every((e,i)=>e===reviewers[i])?configuration:{...configuration,review:{...configuration.review,reviewers:next}};
}

function leadDecision(c,input) {
  const s=c.s;
  if(s.configuration.review?.strategy!=='lead-gated-adaptive')throw Error('LEAD_DECISION: the lead gate is only for lead-gated-adaptive');
  if(c.writerHeld())throw Error('Writer still present; recover');
  if(!sameAssignment(c.optional('assignment.json'),s.assignment))throw Error('ADAPTIVE_REVIEW: assignment does not match the controller record');
  const requested=input.decision;
  const normalized=requested==='REDO_SAME_OWNER'?'REDO':requested;
  if(!LEAD_DECISIONS.includes(normalized))throw Error('LEAD_DECISION: decision must be APPROVE, REDO, REDO_SAME_OWNER, REASSIGN_TO_SONNET, REASSIGN_OTHER, ESCALATE, or BLOCK');
  const rationale=typeof input.rationale==='string'?input.rationale.trim():'';
  if(!rationale)throw Error('LEAD_DECISION: rationale must be text');
  if(input.decision_usage!==undefined){
    const u=input.decision_usage;
    if(!u||typeof u.source!=='string'||!u.source.trim()||u.source.length>120||!Number.isFinite(u.total_tokens)||u.total_tokens<0||Object.keys(u).some(k=>!['source','total_tokens'].includes(k)))throw Error('LEAD_DECISION: decision_usage requires source and nonnegative total_tokens');
  }
  if(typeof input.contract_change!=='boolean')throw Error('LEAD_DECISION: contract_change must be boolean');
  if(input.baseline_digest!==s.post_digest)throw Error('LEAD_DECISION: baseline_digest does not match the round digest');
  if(snapshot(c.root).digest!==s.post_digest){
    s.phase='RECOVERY_REQUIRED';
    c.save();
    throw Error('Tree drift before lead decision');
  }
  const dispositions=input.finding_dispositions===undefined?null:findingDispositions(s,c.taskdir(),input.finding_dispositions);
  // act는 이번 작업에서 고쳐야 한다는 판단이다. 그런 지적을 남긴 채 승인하는 것은 모순이다.
  const acted=(dispositions??[]).filter(d=>d.bucket==='act').map(d=>d.finding_id);
  if(normalized==='APPROVE'&&acted.length)throw Error(`LEAD_DECISION: APPROVE is refused while findings are marked act (${acted.join(', ')}); choose REDO or reclassify them`);
  const plan=planReview(s.owner,s.assignment,{risk:roundRisk(c)});
  const direct=plan.reviewers.length===1&&plan.reviewers[0]==='lead';
  const records=s.review_results?.[s.iteration]??[];
  let grant=null,next_executor=null,required_reviewer=null,phase,lead_filled=null,keep_owner=null,overruled=null;
  if(normalized==='APPROVE'){
    if(input.contract_change===true)throw Error('LEAD_DECISION: APPROVE is refused when the contract changed');
    const raw=read(path.join(c.taskdir(),`raw-result-${s.iteration}.json`));
    if(!approvableResult(s,raw))throw Error('LEAD_DECISION: an incomplete result cannot be approved');
    if(direct){
      if(input.diff_reviewed!==true)throw Error('LEAD_DECISION: APPROVE requires diff_reviewed:true after reading the diff');
      if(!namedEvidence(input.tests_checked))throw Error('LEAD_DECISION: APPROVE requires tests_checked naming the tests that were read');
      if(!namedEvidence(input.changed_scope))throw Error('LEAD_DECISION: APPROVE requires changed_scope naming the change that was read');
    } else {
      // 끝낸 리뷰어 중 하나라도 pass가 아니면 승인하지 않는다. 자리가 비었으면(한도·장애) 리드가 직접 diff를 읽고 채울 수 있다.
      // 근거 없는 반려(evidence:false)만은 리드가 직접 diff를 읽고 overrule_reason을 남겨 뒤집을 수 있다. 뒤집힌 자리는 리드가 채운 것으로 센다.
      const finished=records.filter(r=>r.ok);
      const leadReviewed=s.owner!=='lead'&&input.diff_reviewed===true&&namedEvidence(input.tests_checked)&&namedEvidence(input.changed_scope);
      const against=finished.filter(r=>r.verdict!=='pass'||r.digest!==s.post_digest);
      // 근거 있는 반려도, 리드가 다른 모델에게 다시 맡겨(교체) 그 모델이 같은 digest에서 pass했다면 리드가 직접 읽고 뒤집을 수 있다.
      const secondOpinion=finished.some(r=>!r.superseded&&r.substitute&&r.verdict==='pass'&&r.digest===s.post_digest&&r.executor!==s.owner);
      if(against.length){
        const reason=typeof input.overrule_reason==='string'?input.overrule_reason.trim():'';
        const overrulable=against.every(r=>(r.evidence===false||r.superseded&&secondOpinion)&&r.digest===s.post_digest);
        if(!(overrulable&&reason&&leadReviewed)){
          throw Error('LEAD_DECISION: APPROVE is refused unless every mandatory review passed on the round digest'
            +(overrulable?'; a rejection without file:line evidence, or one replaced by a passing substitute reviewer, can be overruled with overrule_reason, diff_reviewed, tests_checked and changed_scope'
              :'; to contest a rejection, delegate-review a different model with substitution_reason, then overrule after your own diff review'));
        }
        overruled={executors:against.map(r=>r.executor),reason};
      }
      // 위험 경로를 건드린 라운드는 리뷰가 모두 pass여도 리드가 직접 diff를 읽어야 승인한다.
      if(plan.risk.length&&!leadReviewed)throw Error('LEAD_DECISION: round touches risk paths ('+plan.risk.slice(0,5).join(', ')+'); APPROVE requires diff_reviewed, tests_checked and changed_scope');
      const coverage=reviewCoverage(plan,records.filter(r=>!overruled?.executors.includes(r.executor)),s.post_digest);
      if(!coverage.covered){
        const direct_fill=leadReviewed;
        if(!direct_fill)throw Error('LEAD_DECISION: APPROVE is refused unless every mandatory review passed on the round digest; '
          +'for a missing reviewer ('+coverage.gaps.join(', ')+') delegate-review a substitute or name diff_reviewed, tests_checked and changed_scope');
        lead_filled=coverage.gaps;
      }
    }
    phase='VERIFY';
  } else if(normalized==='REDO'){
    // 상한에 닿은 일꾼은 다시 시킬 수 없다. 받아 두면 REDO 단계에서 다음 begin이 'round cap reached'로 막혀 갇히므로 여기서 거절하고 교체를 요구한다.
    if(!c.budget(s.owner))throw Error(`LEAD_DECISION: ${s.owner} has no round budget left (round cap reached), so REDO would be refused at the next begin; choose ${exhaustedOptions(c,s).join(', ')}`);
    if(c.cliBlocked(s.owner))throw Error(`LEAD_DECISION: ${c.cliBlocked(s.owner)}; REDO would fail the same way, choose ${exhaustedOptions(c,s).join(', ')}`);
    // 같은 실수를 세 번 시키지 않는다. 그래도 같은 일꾼에게 맡기려면 리드가 이유를 남긴다.
    const repeated=repeatedCriteria(s,panelBlocking(records));
    if(repeated.length&&swapTargets(c,s).length){
      keep_owner=typeof input.keep_owner_reason==='string'?input.keep_owner_reason.trim():'';
      if(!keep_owner)throw Error(`LEAD_DECISION: ${s.owner} was rejected again on ${repeated.join(', ')}; REASSIGN_OTHER (${swapTargets(c,s).join(', ')}) or give keep_owner_reason to REDO`);
    } else if(promotion(c,s).length){
      keep_owner=typeof input.keep_owner_reason==='string'?input.keep_owner_reason.trim():'';
      if(!keep_owner)throw Error(`LEAD_DECISION: ${s.owner} is a B-tier worker and was rejected; REASSIGN_OTHER to an A-tier worker (${promotion(c,s).join(', ')}) or give keep_owner_reason to REDO`);
    }
    if(s.owner===apexMember(s.configuration)){
      if(s.assignment?.strategy!=='sol_apex'||s.assignment?.criticality!=='apex')throw Error(`ROLE_GATE: ${display(s.owner)} implements only an APEX round`);
      grant=nextGrant(s,s.owner,'sol_apex','apex',rationale);
    } else if(s.owner===specialistMember(s.configuration)){
      grant=nextGrant(s,s.owner,'reassign_to_sonnet',s.assignment.criticality,rationale);
    }
    phase='REDO';
  } else if(normalized==='REASSIGN_TO_SONNET'){
    const specialist=specialistMember(s.configuration);
    if(s.assignment?.strategy==='sol_apex')throw Error(`ROLE_GATE: an APEX task stays with ${display(apexMember(s.configuration))}`);
    if(!specialist)throw Error('LEAD_DECISION: REASSIGN_TO_SONNET has no specialist member for this lead');
    if(s.owner===specialist)throw Error('LEAD_DECISION: REASSIGN_TO_SONNET requires a different executor; use REDO for the same owner');
    grant=nextGrant(s,specialist,'reassign_to_sonnet',s.assignment.criticality,rationale);
    next_executor=specialist;
    // 전문가 라운드의 첫 리뷰 자리(Opus 리드면 Sol).
    required_reviewer=planReview(specialist,s.assignment).reviewers[0];
    phase='ALTERNATIVE_REQUIRED';
  } else if(normalized==='REASSIGN_OTHER'){
    const allowed=delegableOwners(s.configuration);
    if(input.executor!==undefined){
      if(!allowed.includes(input.executor))throw Error(`LEAD_DECISION: REASSIGN_OTHER executor must be ${orList(allowed,',')}`);
      if(input.executor===s.owner)throw Error('LEAD_DECISION: REASSIGN_OTHER requires a different executor');
    }
    next_executor=input.executor??null;
    phase='ALTERNATIVE_REQUIRED';
  } else if(normalized==='ESCALATE'){
    phase='DECISION_REQUIRED';
  } else {
    phase='BLOCKED';
  }
  const record={
    decision:normalized,requested_decision:requested,rationale,baseline_digest:s.post_digest,contract_change:input.contract_change,
    ...(normalized==='APPROVE'?{reviewed_changed_files:taskChangeEvidence(c.taskdir(),s).changed,unattributed_changes:taskChangeEvidence(c.taskdir(),s).unattributed_changes}:{}),
    round:s.iteration,owner:s.owner,required_reviewer,next_executor,consumed_usage:roundUsage(c),
    implementation_usage:roundUsage(c),decision_usage:input.decision_usage??null,
    authority:{source:'controller-command',observed_model:s.lead_model??null,model_verified:false},
    ...(input.diff_reviewed!==undefined?{diff_reviewed:input.diff_reviewed===true}:{}),
    ...(input.tests_checked!==undefined?{tests_checked:input.tests_checked}:{}),
    ...(input.changed_scope!==undefined?{changed_scope:input.changed_scope}:{}),
    ...(grant?{implement_grant_revision:grant.revision}:{}),
    ...(lead_filled?{lead_filled_seats:lead_filled}:{}),
    ...(keep_owner?{keep_owner_reason:keep_owner}:{}),
    ...(overruled?{overruled_reviews:overruled}:{}),
    ...(dispositions?{finding_dispositions:dispositions}:{})
  };
  const file=`lead-decision-${s.iteration}.json`;
  if(grant){
    s.implement_grant=grant;
    c.art(`implement-grant-${grant.revision}.json`,grant);
  }
  c.art(file,record);
  s.lead_decision={...record,file};
  if(normalized!=='APPROVE'){
    const blocking=[...new Set(records.flatMap(r=>r.blocking_criteria??[]).filter(x=>typeof x==='string'&&x.trim()))];
    s.reviews.push({
      verdict:normalized==='REDO'?'redo':normalized==='ESCALATE'||normalized==='BLOCK'?'decision':'alternative',
      rationale,blocking_criteria:blocking.length?blocking:[rationale],commands_run:['lead-decision'],
      independent_diff_review:direct?input.diff_reviewed===true:true,reviewed_by:'lead',lead_decision:normalized,
      owner:s.owner,round:s.iteration,findings:records.flatMap(r=>Array.isArray(r.findings)?r.findings:[])
    });
  }
  settleShadow(c,s.pending_review?.consult_id,normalized,'lead-decision');
  s.pending_review=null;
  s.phase=phase;
  c.save();
  return {status:'decided',decision:normalized,phase:s.phase,lead_decision:s.lead_decision};
}

// 보존 작업의 보호 경로가 작업을 시작한 뒤 하나라도 바뀌었는지. init의 brief가 정본이고 이후 brief로는 풀 수 없다.
function protectedViolations(c,now=snapshot(c.root)) {
  const v=c.optional('initial-brief.json')?.verification;
  if(!v?.protect?.length)return [];
  return protectedChanges(read(path.join(c.taskdir(),'baseline.json')),now,v.protect);
}

// 위임 승인 조건을 컨트롤러 기록만으로 확인한다. 상태를 바꾸지 않는다. 하나라도 부족하면 eligible:false와 이유를 돌려준다.
// 일꾼·리뷰어의 말이 아니라 스냅샷, 수용 테스트 실행 기록, 리뷰 기록의 digest로만 판단한다.
function policyEvaluation(c) {
  const s=c.s,n=s.iteration;
  const {need,result}=gateCollector(s);
  const d=s.delegation;
  if(!d){need(false,'DELEGATION_MISSING','init delegation','no discretion was granted at init');return result();}
  if(!need(sameDelegation(c.optional('delegation.json'),d),'DELEGATION_RECORD_MISMATCH','delegation record matches','the delegation record does not match the controller record'))return result();
  need(sameAssignment(c.optional('assignment.json'),s.assignment),'ASSIGNMENT_RECORD_MISMATCH','assignment record matches','the assignment record does not match the controller record');
  need(s.assignment?.criticality==='standard'&&s.assignment?.strategy==='external_primary','TASK_REQUIRES_LEAD','standard task','the task is not a STANDARD external_primary task');
  need(delegableOwners(s.configuration).includes(s.owner),'OWNER_NOT_DELEGABLE','automatic implementer',`${s.owner} is not an automatic implementer`);
  need(n<=d.max_rounds,'ROUND_LIMIT_EXHAUSTED','within the delegated round limit',`round ${n} is past the delegated limit of ${d.max_rounds}`);
  need(!c.writerHeld(),'WRITER_PRESENT','no writer','a writer is still present');
  need(snapshot(c.root).digest===s.post_digest,'TREE_DIGEST_STALE','tree unchanged since the round','the tree changed after the round');
  const cumulative=taskChangeEvidence(c.taskdir(),s);
  need(!cumulative.unattributed_changes.length,'UNATTRIBUTED_CHANGES','all net changes belong to validated worker rounds',`changes outside worker rounds need lead review: ${cumulative.unattributed_changes.join(', ')}`);
  const testChanges=modifiedAcceptanceTests(read(path.join(c.taskdir(),'baseline.json')),snapshot(c.root),c.optional('initial-brief.json'));
  need(!testChanges.length,'ACCEPTANCE_TEST_MODIFIED','acceptance tests unchanged',`ACCEPTANCE_TEST_MODIFIED: ${testChanges.join(', ')}; automatic approval is forbidden`);
  need(!budgetStatus(c.root,s).reason,'BUDGET_EXHAUSTED','within budget','the task budget is exhausted');
  const brief=c.optional(`brief-${n}.json`),initial=c.optional('initial-brief.json');
  const changed=brief&&initial?contractChanged(initial,brief):['(brief missing)'];
  need(!changed.length,'CONTRACT_DRIFT','contract unchanged',`the contract changed since init: ${changed.join(', ')}`);
  const plan=planReview(s.owner,s.assignment,{risk:roundRisk(c)});
  need(plan.risk.length===0,'RISK_PATHS','no risk paths',`the round touches risk paths: ${plan.risk.slice(0,3).join(', ')}`);
  need(!plan.reviewers.includes('lead'),'LEAD_REVIEW_REQUIRED','delegated reviewers exist','this round requires the lead\'s own review');
  const all=s.review_results?.[n]??[];
  need(!all.some(r=>r.superseded),'REPLACED_REJECTION','no replaced rejection','a rejection was replaced; the lead has to read it');
  const records=all.filter(r=>r.ok&&!r.superseded);
  const coverage=reviewCoverage(plan,records,s.post_digest);
  need(coverage.covered,'MANDATORY_REVIEW_MISSING','every mandatory review finished',`a mandatory review is missing (${coverage.gaps.join(', ')})`);
  need(records.length>0&&records.every(r=>r.verdict==='pass'&&r.digest===s.post_digest&&r.evidence!==false),'REVIEW_NOT_PASSING_CURRENT_DIGEST','every reviewer passed on this digest','not every reviewer passed on this round\'s digest');
  need(coverage.same_family.length===0,'REVIEW_SAME_VENDOR','cross-company review','a reviewer from the implementer\'s own company passed (weak cross-check)');
  need(!repeatedCriteria(s,panelBlocking(all)).length,'REPEATED_CRITERION','no repeated rejection','the same criterion was rejected twice');
  const raw=c.optional(`raw-result-${n}.json`);
  need(raw?.status==='complete'&&raw.needs_lead_decision!==true&&!(raw.unresolved?.length)&&(raw.tests??[]).every(t=>t.status!=='fail'),'WORKER_RESULT_INCOMPLETE','worker reported complete with nothing unresolved','the worker result is incomplete, has unresolved items or a failed test');
  const guarded=protectedViolations(c);
  need(!guarded.length,'PROTECTED_FILES_CHANGED','protected files unchanged',`protected files changed: ${guarded.slice(0,3).join(', ')}`);
  if(isPreserve(initial)){
    need(d.allow_preserve===true,'PRESERVE_GRANT_MISSING','the lead allowed a preserve task','the lead did not allow a preserve (refactor) task for delegated approval at init');
    need(s.acceptance_baseline?.status==='green-acknowledged','PRESERVE_BASELINE_UNVERIFIED','green baseline acknowledged','the preserve baseline was not recorded as already passing');
  } else need(s.acceptance_baseline?.status==='red','BASELINE_NOT_RED','red-first proven','the acceptance commands were not proven to fail on the untouched tree');
  const a=s.acceptance,evidence=a?.round===n&&a.file?c.optional(a.file):null;
  const ignored=a?.ignored_after?c.optional(a.ignored_after):null;
  const proven=!!evidence&&a.status==='pass'&&a.quiescent===true&&evidence.results?.length>0&&evidence.results.every(r=>r.quiescence?.quiescent===true);
  need(proven,'ACCEPTANCE_SHUTDOWN_UNPROVEN','controller acceptance run passed with process shutdown proof','there is no passing controller acceptance run with shutdown proof for this round');
  need(proven&&a.tree_digest===s.post_digest&&!!ignored&&!ignoredChanges(ignored,ignoredManifest(c.root,brief?.acceptance_artifacts)).length,'ACCEPTANCE_EVIDENCE_STALE','acceptance evidence is current','the tree or ignored inputs changed after the acceptance run');
  if(brief?.static_commands){
    const st=s.static?.round===n?s.static:null,stIgnored=st?.ignored_after?c.optional(st.ignored_after):null;
    const stOk=st?.status==='pass'&&st.quiescent===true&&passingStaticRecord(st.file?c.optional(st.file):null,brief.static_commands,n,s.post_digest)
      &&!!stIgnored&&!ignoredChanges(stIgnored,ignoredManifest(c.root,brief.acceptance_artifacts)).length;
    need(s.static_baseline?.status==='green','STATIC_BASELINE_UNCHECKED','static checks proven green on the untouched tree','the static commands were not proven to pass before any change');
    need(stOk,'STATIC_NOT_PASSING','static checks passed on this round\'s tree','there is no current passing static-check run for this round');
    need(!staticConfigChanges(c,brief).length,'STATIC_CONFIG_CHANGED','static config unchanged','a static_protect config file changed since the task started');
  }
  const table=brief&&proven?acTable(brief,evidence.results,{reviewed:false}):[];
  need(table.length>0&&table.every(r=>r.status==='PASS'),'AC_MAPPING_INCOMPLETE','every AC proven by a passing command',`not every AC is proven by a passing command (${table.filter(r=>r.status!=='PASS').map(r=>r.id).join(', ')||'no AC table'})`);
  return result();
}

// 컨트롤러가 위임 정책에 따라 STANDARD 라운드를 승인한다. 리드의 lead-decision APPROVE와 같은 VERIFY로 가며 CLOSE는 verify가 한다.
function policyApprove(c) {
  const s=c.s;
  if(c.writerHeld())throw Error('Writer still present; recover');
  if(s.configuration.review?.strategy!=='lead-gated-adaptive')throw Error('POLICY_NOT_ELIGIBLE: the lead gate is only for lead-gated-adaptive');
  const check=policyEvaluation(c);
  if(!check.eligible)throw Object.assign(Error('POLICY_NOT_ELIGIBLE: '+check.unmet.join('; ')),{code:'POLICY_NOT_ELIGIBLE',unmet:check.unmet,diagnostic:check});
  const d=s.delegation;
  const record={
    decision:'APPROVE',requested_decision:'APPROVE',
    reviewed_changed_files:taskChangeEvidence(c.taskdir(),s).changed,
    rationale:`Approved by the delegated policy ${d.policy} (granted at init: ${d.reason}). ${check.passed.length} controller checks passed; the lead did not read this round.`,
    baseline_digest:s.post_digest,contract_change:false,round:s.iteration,owner:s.owner,required_reviewer:null,next_executor:null,
    consumed_usage:roundUsage(c),implementation_usage:roundUsage(c),decision_usage:null,
    authority:{source:'delegated-policy',policy:d.policy,granted_by:d.granted_by,delegation_revision:d.revision,observed_model:null,model_verified:false},
    policy_checks:check.passed
  };
  const file=`lead-decision-${s.iteration}.json`;
  c.art(file,record);
  s.lead_decision={...record,file};
  s.pending_review=null;
  s.phase='VERIFY';
  c.save();
  return {status:'decided',decision:'APPROVE',authority:'delegated-policy',phase:s.phase,lead_decision:s.lead_decision};
}

// 재량권(delegation) 아래에서, 일꾼 실행이 결과 없이 실패했을 때 컨트롤러가 가볍게 되돌린다(recover → REDO).
// 증거는 전부 컨트롤러 기록이다: 실패한 실행의 프로세스 종료 증명, 결과 파일 없음, 트리가 라운드 시작과 같음.
// 일꾼이 아무것도 바꾸지 않은 일시 장애(네트워크, 한도 초과가 아닌 종료 코드, 시간 초과, 형식 오류)만 대상이다.
// 권한 거부, 인증·한도, 변조·출처 불일치는 다시 시도해도 같으므로 리드에게 올린다. 횟수는 작업당 AUTO_RECOVERY_CAP번.
// 예외: 이 라운드 일꾼이 사용량·요금 한도에 걸려(브리지가 limit-failure-<round>.json을 남김) 아무것도 바꾸지 못하고 끝났으면
// 재량권 없이도 되돌린다. 같은 일꾼을 다시 돌리지 않는다. 그 CLI는 이 작업 동안 막히므로 recover가 다른 일꾼(ALTERNATIVE_REQUIRED)으로 넘긴다.
// 판정·승인이 아니라 손대지 않은 라운드의 일꾼 교체일 뿐이고, 증거 확인(결과 없음, 종료 증명, 트리 불변, 예산)은 그대로다.
// (2026-11-11 HF 반복 2회차 L05: Terra가 Codex 한도에 걸리자 오토파일럿이 멈췄고, 리드가 약 10번 호출해 손으로 Grok에게 넘겼다.)
function autoRecover(c,input) {
  const s=c.s,n=s.iteration,why=[];
  const d=s.delegation;
  const limit=n>0&&s.owner!=='lead'?c.optional(limitFailureFile(String(n))):null;
  const limited=limit?.executor===s.owner&&limit?.round===n;
  if(!limited&&(!d||!sameDelegation(c.optional('delegation.json'),d)))throw Object.assign(Error('AUTO_RECOVER_REFUSED: no discretion was granted at init'),{code:'AUTO_RECOVER_REFUSED'});
  if(s.phase!=='EXECUTING'||!c.writerHeld())why.push('there is no failed running round to recover');
  const message=typeof input.error==='string'?input.error.replace(/\s+/g,' ').slice(0,300):'';
  if(!message)why.push('the failure message is missing');
  // 분류는 오류 문구만이 아니라 실행 기록(envelope)의 종료 사유와 stderr 끝부분도 본다. 컨트롤러가 남긴 기록이다.
  const envelope=c.optional(`envelope-${n}.json`);
  const evidence=[message,envelope?.reason,String(envelope?.stderr??'').slice(-2000)].filter(Boolean).join(' ');
  if(!limited&&NON_RETRYABLE.test(evidence))why.push('this failure will not change on a retry (permission, authentication, quota or provenance)');
  if(!limited&&(s.auto_recoveries??0)>=AUTO_RECOVERY_CAP)why.push(`${AUTO_RECOVERY_CAP} automatic recoveries were already used on this task`);
  if(c.optional(`result-${n}.json`))why.push('the worker produced a result; finish it instead');
  if(!c.optional(`envelope-${n}.json`))why.push('there is no record of a finished run');
  if(c.optional(`quiescence-${n}.json`)?.quiescent!==true)why.push('process shutdown of the failed run is not proven');
  const base=c.optional(`base-${n}.json`);
  if(!base||snapshot(c.root).digest!==base.digest)why.push('the worker changed the tree before failing');
  if(budgetStatus(c.root,s).reason)why.push('the task budget is exhausted');
  if(why.length)throw Object.assign(Error('AUTO_RECOVER_REFUSED: '+why.join('; ')),{code:'AUTO_RECOVER_REFUSED',unmet:why});
  // 실패한 라운드가 새로 열기로 한 일꾼 세션은 CLI가 만들기 전에 죽었을 수 있다(결과·세션 기록 없음). 그대로 두면 다음 라운드가 없는 세션을 이어받으려다 실패하므로 비운다.
  const dispatched=c.optional(`dispatch-${n}.json`);
  if(dispatched&&dispatched.cli?.resume===false&&!c.optional(`session-${n}.json`))s.sessions[s.owner]=null;
  if(limited)s.limit_recoveries=(s.limit_recoveries??0)+1;
  else s.auto_recoveries=(s.auto_recoveries??0)+1;
  s.last_auto_recovery={round:n,reason:message,at:new Date().toISOString(),...(limited?{kind:'provider-limit'}:{})};
  c.save();
  return recover(c,{token:s.writer.token,quiescent:true,reason:limited
    ?`auto-recover (usage limit, ${s.owner} is set aside for this task): ${message}`
    :'auto-recover (delegated, '+s.auto_recoveries+'/'+AUTO_RECOVERY_CAP+'): '+message});
}

// 재량권 아래에서, 리뷰어 자리가 비었을 때(한도·장애) 구현자와 다른 회사의 모델을 골라 delegate-review 입력을 만든다.
// 이미 판정했거나 실패한 리뷰어, 구현자와 같은 회사 모델은 고르지 않는다. 라운드당 위임 리뷰 2회 한도는 그대로다.
function autoSubstituteInput(c) {
  const s=c.s,n=s.iteration;
  const d=s.delegation;
  const refuse=m=>Object.assign(Error('AUTO_SUBSTITUTE_REFUSED: '+m),{code:'AUTO_SUBSTITUTE_REFUSED'});
  if(!d||!sameDelegation(c.optional('delegation.json'),d))throw refuse('no discretion was granted at init');
  if(s.phase!=='LEAD_DECISION_REQUIRED')throw refuse('only a reviewer that did not finish at the lead gate can be replaced');
  const all=s.review_results?.[n]??[];
  if(!all.some(r=>!r.ok))throw refuse('every reviewer finished');
  if((s.review_runs?.[n]??0)>=REVIEW_RUNS_PER_ROUND)throw refuse('the delegated review cap for this round is used up');
  const plan=planReview(s.owner,s.assignment,{risk:roundRisk(c)});
  if(plan.reviewers.includes('lead'))throw refuse('this round needs the lead\'s own review');
  const kept=all.filter(r=>r.ok&&!r.superseded).map(r=>r.executor);
  const seats=plan.reviewers.length-kept.length;
  const used=new Set([s.owner,...all.map(r=>r.executor),...(s.review_failed?.[n]??[])]);
  const picks=[];
  for(const e of s.configuration.review.reviewers){
    if(picks.length===seats)break;
    if(used.has(e)||e==='lead'||sameFamilyIn(plan,e,s.owner))continue;
    if((plan.review_policy===PAIRED_REVIEW_POLICY||plan.review_policy===FAMILY_RULES_POLICY)&&[...kept,...picks].some(other=>sameFamilyIn(plan,e,other)))continue;
    if(!seatAllowed(s.configuration,e,'review')||/PROVIDER_LIMIT|ACCOUNT_SUSPENDED/.test(c.cliBlocked(e)??''))continue;
    try{adapter(e).probe(s.configuration.executors[e]??{},{fresh:false});}catch{continue;}
    picks.push(e);
  }
  if(picks.length<seats)throw refuse(`no installed reviewer from another company is left for ${seats} seat(s)`);
  return {executors:picks,substitution_reason:`auto-substitute (delegated): ${[...used].filter(e=>e!==s.owner).join(', ')||'the planned reviewer'} did not finish; ${picks.join(', ')} from another company takes the seat`};
}

// 한 라운드짜리 구현 승인. 워커를 띄우지 않고, 기존 writer가 있으면 거절한다.
function grantImplement(c,input) {
  const s=c.s;
  if(s.configuration.review?.strategy!=='lead-gated-adaptive')throw Error('ROLE_GATE: implement grants require review.strategy lead-gated-adaptive');
  if(!sameAssignment(c.optional('assignment.json'),s.assignment))throw Error('ADAPTIVE_REVIEW: assignment does not match the controller record');
  if(c.writerHeld())throw Error('Writer still present; recover');
  if(s.implement_grant&&s.implement_grant.round==null)throw Error('ROLE_GATE: an implement grant is already open');
  const reason=typeof input.reason==='string'?input.reason.trim():'';
  if(!reason)throw Error('ROLE_GATE: grant reason must be text');
  const revision=(s.implement_grant?.revision??0)+1;
  let grant;
  const specialist=specialistMember(s.configuration),apex=apexMember(s.configuration);
  if(input.executor&&input.executor===specialist){
    if(input.strategy!=='reassign_to_sonnet')throw Error(`ROLE_GATE: ${display(specialist)} reassignment requires strategy reassign_to_sonnet`);
    if(s.assignment?.strategy==='sol_apex')throw Error(`ROLE_GATE: an APEX task stays with ${display(apex)}`);
    grant=makeGrant({executor:specialist,strategy:'reassign_to_sonnet',criticality:s.assignment.criticality,reason,revision});
  } else if(input.executor&&input.executor===apex){
    if(input.strategy!=='sol_apex')throw Error(`ROLE_GATE: ${display(apex)} implement grant requires strategy sol_apex`);
    if(s.assignment?.strategy!=='sol_apex'||s.assignment?.criticality!=='apex')throw Error(`ROLE_GATE: ${display(apex)} implements only an APEX round`);
    grant=makeGrant({executor:apex,strategy:'sol_apex',criticality:'apex',reason,revision});
  } else throw Error(`ROLE_GATE: only ${[specialist,apex].filter(Boolean).join(' or ')} can receive an implement grant`);
  s.implement_grant=grant;
  c.art(`implement-grant-${grant.revision}.json`,grant);
  c.save();
  return {status:'granted',grant};
}

const SELF=fileURLToPath(import.meta.url);
// 지시형 테이크오버 추천 순서: 자기 셸이 있는 A급부터(Grok 약 25초/턴, Terra), 셸을 브리프 규칙으로만 받는 Sonnet·Haiku, B급 순.
// 설치·허용·팀 파일 검사를 통과한 일꾼만 남는다.
// 2026-12-10 large L02: 남은 일이 "실패하는 시험 하나를 돌려 원인 찾기"였는데 리드가 일꾼 예산이 바닥났다고 보고 Sonnet을 골랐다.
// Sonnet은 executor_bash_rules 없이는 셸이 없어 7~8라운드를 잃었다. 그래서 후보마다 셸 범위를 보이고, 일꾼 예산은 보지 않는다고 적는다.
const DIRECTED_ORDER=['grok','terra','sonnet','haiku','luna','antigravity'];
// 일꾼 CLI별 셸 범위. own: 자기 셸로 시험을 돌린다(Codex 샌드박스, Grok 금지 목록). rules: brief.executor_bash_rules에 적은 명령만.
// none: 헤드리스 agy는 명령 단위 허용 규칙이 없어 셸을 쓰지 못한다.
const SHELL_BY_CLI={codex:'own',grok:'own',claude:'rules',agy:'none'};
export const shellAccess=name=>SHELL_BY_CLI[MEMBERS[name]?.binary]??'none';
export const DIRECTED_RULE='Write the fix list yourself (lead_feedback: {file,line,comment} items exact enough to apply without design work), then begin with executor set to a directed candidate and takeover_reason, and run autopilot: the worker applies the list on the lead takeover budget and the usual review follows. Worker round budgets do not limit a directed takeover, so a worker whose rounds ran out is still a candidate. Check shell before you pick: own runs any test command, rules runs only the commands you list in executor_bash_rules, none runs no commands. When the fix list needs a test run, pick an own candidate or pass executor_bash_rules. Omit executor only when no candidate fits; then you edit as the lead.';

// 오토파일럿이 이 작업의 다음 라운드를 이어 갈 수 있는가. 조건은 autopilot.mjs가 시작할 때 확인하는 것과 같다:
// 수용 명령이 기준 트리에서 red로 확인됐고(preserve 작업은 green-acknowledged), 이번 브리프에 수용 명령이 있고, auto_apply 또는 adaptive.
// 리드가 게이트에 답한 뒤(REDO·ALTERNATIVE, 리드가 직접 begin한 EXECUTING, 손으로 이어 간 REVIEW)에도 같은 조건이면 추천한다.
// 2026-11-29 L02 4회차: 1라운드 뒤 오토파일럿이 멈추자 리드가 2~8라운드를 손으로 진행해 리드 메시지 76개, 입력 환산 966K를 썼다(전체 1150K).
function autopilotFits(c) {
  const s=c.s,review=s.configuration.review??{};
  if(s.owner==='lead')return false;
  const preserve=c.optional('initial-brief.json')?.verification?.kind==='preserve';
  const brief=s.iteration?c.optional(`brief-${s.iteration}.json`):c.optional('initial-brief.json');
  return (review.strategy==='lead-gated-adaptive'||review.auto_apply===true)
    &&s.acceptance_baseline?.status===(preserve?'green-acknowledged':'red')&&brief?.acceptance_commands?.length>0;
}
const AUTOPILOT_AFTER_GATE='After you answer a lead gate, hand the rounds back to autopilot: it runs the worker, finish and the independent review, then stops at the next gate or VERIFY. Driving each step yourself costs several lead turns per round.';

// 지금 단계에서 리드가 칠 다음 명령 한 줄과, 채워 둘 수 있는 입력. 읽기 전용이며 상태를 바꾸지 않는다.
// 리드는 token이나 digest를 옮겨 적지 않고 비워 둔 칸(<...>)만 채우면 된다. 입력은 표준입력(-)으로 넘긴다.
// 테이크오버 단계에서 리드에게 보이는 선택지. 지시형이 기본 추천이고, 맡을 일꾼이 없을 때만 리드가 직접 고친다.
function takeoverOptions(c) {
  const candidates=c.directedCandidates();
  return {directed_candidates:candidates,shell:Object.fromEntries(candidates.map(n=>[n,shellAccess(n)])),recommended:candidates[0]??'lead',rule:DIRECTED_RULE};
}
function nextStep(c) {
  const s=c.s,root=c.root;
  const line=(action,withInput=true)=>`node "${SELF}" ${action} "${root}"${withInput?' -':''}`;
  const base={task_id:s.task_id,phase:s.phase,owner:s.owner,iteration:s.iteration};
  const files=name=>path.join(c.taskdir(),name);
  const step=(rest)=>({...base,...rest});
  const bridge=(...extra)=>({command:process.execPath,args:[BRIDGE,root,...extra]});
  if(s.open_consult){
    return step({step:'run the consult bridge once, then consult-finish',run:bridge('--consult',s.open_consult.id),
      then:{action:'consult-finish',command_line:`${line('consult-finish',false)} --quiescent`,input:{quiescent:true}}});
  }
  switch(s.phase){
  case 'PLAN':case 'REDO':case 'ALTERNATIVE_REQUIRED':case 'TAKEOVER_REQUIRED':{
    const question=s.phase!=='PLAN'?workerQuestion(c):null;
    if(question&&!question.answered)return step({step:`round ${question.round} (${question.owner}) asked for a lead decision that nobody answered; answer it before the next begin`,
      action:'decide',command_line:line('decide'),input:{decision:'<your answer to the question>'},question:question.text,
      then:'begin with lead_feedback; the answer goes to the worker first'});
    const brief=c.optional(`brief-${s.iteration}.json`)?files(`brief-${s.iteration}.json`):files('initial-brief.json');
    const redo=s.phase!=='PLAN';
    // 중·고난도 작업은 첫 라운드 전에 리드가 설계를 적는다(design-packet.mjs). 리드 토큰을 쓰는 자리는 여기다.
    const difficulty=s.routing?.difficulty??c.optional('initial-brief.json')?.difficulty;
    if(designDue(s,difficulty))
      return step({step:'design: write the design packet once before the first round',action:'design',command_line:line('design'),
        input:{approach:'<structure, files to change and boundaries, a few lines>',
          edge_cases:[{id:'E1',case:'<a case the success criteria imply but do not spell out>',expected:'<the required behaviour>',ac:'AC1'}],
          checks:[`<a test the worker adds or runs, or a check the reviewer makes when test files are out of scope${brief?.regression_tests?'; existing test files are the controller regression check, not a check':''}>`]},
        input_from:brief,
        note:'Spend your effort here: list the cases the success criteria imply but do not spell out, so workers and reviewers check them. Every implement brief carries the design, every review checks each edge case, and workers then run at a lower effort.',
        then:'begin (or autopilot); the design is fixed once the first round begins'});
    // 수용 명령이 기준 트리에서 실패한 것이 확인됐으면 난이도와 상관없이 오토파일럿이 begin부터 독립 리뷰까지 한 명령으로 돈다.
    // 단계마다 리드가 한 턴씩 쓰는 고정 비용을 줄이려는 것이다(큰 과제 HF-L01에서 리드 호출 32번 중 10번 넘게가 단계 호출이었다).
    // 승인은 여전히 리드 게이트·VERIFY에서 리드가 하고, 오토파일럿 자체의 조건 검사도 그대로다.
    // REDO·ALTERNATIVE에서도 추천한다. 오토파일럿의 begin은 리뷰 지적("@review")을 넘긴다. 리드가 직접 지시를 쓰려면 begin한 뒤 오토파일럿을 켠다.
    const auto=s.phase!=='TAKEOVER_REQUIRED'&&autopilotFits(c);
    return step({step:'begin: send the brief to the worker',action:'begin',command_line:line('begin',redo),
      ...(auto?{prefer:{action:'autopilot',command_line:`node "${SELF}" autopilot "${root}"`,
        note:redo
          ?`${AUTOPILOT_AFTER_GATE} Autopilot's begin forwards the review findings ("@review"). To give your own orders, run begin with lead_feedback first, then autopilot.`
          :'Red-proven acceptance: autopilot runs begin, the worker, finish and the independent review in one command, then stops at VERIFY or a lead gate.'}}:{}),
      input_from:brief,input_note:redo?'Add lead_feedback to that brief: "@review" forwards the review findings, or write concrete orders ({file,line,comment} allowed).':'Without input, begin uses the init brief as is.',
      ...(s.phase==='ALTERNATIVE_REQUIRED'?{choose:'executor: name a different worker, or omit to let the router pick'}:{}),
      ...(s.phase==='TAKEOVER_REQUIRED'?{choose:'takeover_reason is required',takeover:takeoverOptions(c)}:{}),
      then:auto?'run autopilot (it runs the worker, finish and the review), or run the command in the begin output once, then finish':'run the command in the begin output once, then finish'});}
  case 'EXECUTING':
    if(!s.writer)return step({step:'no writer lease: recover',action:'recover',command_line:line('recover'),input:{quiescent:true,reason:'<why it is safe>'}});
    // 리드가 직접 begin했어도 launch 표식이 없으면 오토파일럿이 일꾼 실행부터 이어 간다(autopilot.mjs EXECUTING).
    if(autopilotFits(c)&&!fs.existsSync(files(`launch-${s.iteration}.json`)))return step({step:'autopilot: runs the worker of this round, finish and the independent review, then stops at the next lead gate or VERIFY',
      action:'autopilot',command_line:`node "${SELF}" autopilot "${root}"`,note:AUTOPILOT_AFTER_GATE,
      fallback:{run:bridge(),then:{action:'finish',command_line:`${line('finish',false)} --token ${s.writer.token} --quiescent`,input:{token:s.writer.token,quiescent:true}}}});
    return step({step:'run the worker bridge once; it proves the processes stopped and prints the finish command',run:bridge(),
      then:{action:'finish',command_line:`${line('finish',false)} --token ${s.writer.token} --quiescent`,input:{token:s.writer.token,quiescent:true},
        note:s.owner==='lead'?'Lead takeover needs an explicit result.':'The result is read from result-N.json; do not paste it.'}});
  case 'REVIEW':{
    // 일꾼이 미완료로 보고한 결과는 어떤 리뷰로도 pass할 수 없다. diff를 전부 읽게 하지 말고 일꾼 자신의 미해결 항목으로 반려하게 한다.
    // L02 HF run 2: 리드가 31KB diff를 읽고 pass했다가 'Incomplete result cannot pass'로 거절됐다.
    const raw=c.optional(`raw-result-${s.iteration}.json`);
    if(raw&&!approvableResult(s,raw)){
      const open=(Array.isArray(raw.unresolved)?raw.unresolved:[]).filter(x=>typeof x==='string'&&x.trim()).map(x=>x.slice(0,500)).slice(0,20);
      const blocking=open.length?open:[`worker reported ${raw.status} without naming the open items`];
      return step({step:`the worker reported ${raw.status}: pass is refused, so do not read the full diff; reject with the worker's own open items`,
        action:'review',command_line:line('review'),
        worker_report:{status:raw.status,unresolved:open,needs_lead_decision:raw.needs_lead_decision===true},
        input:{verdict:raw.needs_lead_decision===true?'decision':'redo',rationale:`worker reported ${raw.status}; incomplete results cannot pass`,
          blocking_criteria:blocking,commands_run:['git diff --stat'],independent_diff_review:true},
        note:'Check `git diff --stat` and only the files the open items name. Use verdict alternative to change the worker. Then begin with lead_feedback "@review".'});
    }
    const delegated=s.configuration.review?.by==='delegate';
    // 오토파일럿을 쓸 수 있는 작업이면 리드가 손으로 라운드를 이어 갔더라도(복구 뒤 등) 독립 리뷰는 오토파일럿에 맡긴다.
    // 2026-11-09 L05 run 2: 복구 뒤 next가 "review the diff yourself"를 내서 리드가 diff 전체를 읽고 직접 판정했고 리뷰어는 한 번도 돌지 않았다.
    // 위임 리뷰 설정(review.by delegate)이어도 오토파일럿이 delegate-review부터 consult-finish까지 한 명령으로 돈다(L02 4회차: 리드가 다섯 번 손으로 돌렸다).
    if(autopilotFits(c))return step({step:'autopilot: the independent reviewer reviews this round, then autopilot stops at the lead gate',action:'autopilot',
      command_line:`node "${SELF}" autopilot "${root}"`,
      note:'Do not read the full diff before the reviewer reports. Review it yourself only if autopilot refuses, with the fallback below.',
      fallback:delegated?{action:'delegate-review',command_line:line('delegate-review'),input:{},then:'run the bridge in the output once, then consult-finish with {"quiescent":true}'}
        :{action:'review',command_line:line('review'),
        input:{verdict:'<pass|redo|alternative|decision>',rationale:'<text>',blocking_criteria:['<AC id: reason>'],commands_run:['git diff'],independent_diff_review:true}}});
    return delegated
      ?step({step:'delegate-review: another model reviews read-only',action:'delegate-review',command_line:line('delegate-review'),input:{},
        then:'run the bridge in the output once, then consult-finish with {"quiescent":true}'})
      :step({step:'review the diff yourself',action:'review',command_line:line('review'),
        input:{verdict:'<pass|redo|alternative|decision>',rationale:'<text>',blocking_criteria:['<AC id: reason>'],commands_run:['git diff'],independent_diff_review:true},
        pass_command_line:`${line('review',false)} --verdict pass --rationale "<text>" --command-run "git diff" --independent-diff-review`,
        ...(s.iteration>=2?{round_delta:{command_line:line('round-diff',false),note:'read-only view of what changed since this round started; still review the cumulative diff before pass'}}:{})});}
  case 'LEAD_DECISION_REQUIRED':{
    const packet=s.lead_packet?.file?files(s.lead_packet.file):null;
    return step({step:'read the lead packet, then decide',...(packet?{read_first:packet}:{}),action:'lead-decision',command_line:line('lead-decision'),
      input:{decision:'<APPROVE|REDO|REASSIGN_TO_SONNET|REASSIGN_OTHER|ESCALATE|BLOCK>',rationale:'<text>',baseline_digest:s.post_digest,contract_change:false},
      for_approve_when_you_read_the_diff:{diff_reviewed:true,tests_checked:['<test you read>'],changed_scope:['<change you read>']},
      recommendation:s.lead_packet?.recommendation??null,pass_forbidden:s.lead_packet?.pass_forbidden??null,
      ...(s.delegation?{delegated_policy:policyEvaluation(c)}:{})});}
  case 'VERIFY':{
    const brief=c.optional(`brief-${s.iteration}.json`);
    const plain=brief?.acceptance_commands&&!s.acceptance_test_changes?.length;
    return step({step:'verify: the controller reruns the acceptance commands itself',action:'verify',command_line:plain?`${line('verify',false)} --acceptance-satisfied`:line('verify'),
      input:brief?.acceptance_commands?{acceptance_satisfied:true,...(s.acceptance_test_changes?.length?{acceptance_test_change_reason:'<why the reviewed test changes preserve meaningful acceptance evidence>'}:{})}:{acceptance_satisfied:true,tests:[{command:'<what you ran>',status:'pass'}]},
      ...(s.acceptance_test_changes?.length?{acceptance_test_changes:s.acceptance_test_changes,warning:'ACCEPTANCE_TEST_MODIFIED: PASS alone cannot authorize CLOSE'}:{})});}
  case 'DECISION_REQUIRED':
    return step({step:'record the architecture decision',action:'decide',command_line:line('decide'),input:{decision:'<text>'}});
  case 'RECOVERY_REQUIRED':
    return step({step:'stop the leftover processes yourself, then recover',action:'recover',command_line:line('recover'),
      input:{quiescent:true,reason:'<what you stopped and checked>'},last_errors:s.last_errors??[]});
  default:
    return step({step:'finished or blocked: read the report',action:'report',command_line:`node "${SELF}" report "${root}"`,
      ...(s.last_errors?.length?{last_errors:s.last_errors}:{})});
  }
}

const ACTIONS={design,regression,'resolve-finding':resolveFinding,'auto-recover':autoRecover,'policy-approve':policyApprove,consult,'consult-finish':consultFinish,begin,finish,review,decide,verify,recover,'grant-implement':grantImplement,'lead-decision':leadDecision};

export const reconcile=(root,input={})=>run(root,'reconcile',input);

async function reconcileUnlocked(root,input={}) {
 root=repo(root);
 if(input.apply!==undefined&&typeof input.apply!=='boolean')throw Error('RECONCILE_INPUT: apply must be boolean');
 if(input.apply!==true)return publicPlan(reconciliationPlan(inspectionControl(root)));
 const expected=input.expected,name=operationName(expected);
 const initial=inspectionControl(root);
 if(expected.task_id!==initial.s.task_id)throw Error('RECONCILE_TASK_MISMATCH');
 const unlock=acquireLock(path.join(initial.dir,'locks/autopilot.lock'));
 let c;
 try{
  c=openControl(root);c.load();c.action='reconcile';
  if(expected.task_id!==c.s.task_id)throw Error('RECONCILE_TASK_MISMATCH');
  assertReconciliationGrant(c);
  const prior=c.optional(name);
  if(prior){
   if(prior.revision!==1||prior.task_id!==expected.task_id||prior.round!==expected.round||prior.intended_action!==expected.action||prior.identity!==expected.identity)throw Error('RECONCILE_IDENTITY_MISMATCH');
   if(prior.status==='settled'&&prior.outcome?.status==='SETTLED')return prior.outcome;
   return {status:'STOPPED',reason_codes:['OPERATION_OUTCOME_UNCERTAIN'],task_id:c.s.task_id,receipt:name};
  }
  const plan=reconciliationPlan(c);
  if(plan.status!=='READY_FOR_REVALIDATION')return publicPlan(plan);
  if(plan.identity!==expected.identity||plan.round!==expected.round||plan.action!==expected.action||plan.consult_id!==expected.consult_id)throw Error('RECONCILE_IDENTITY_MISMATCH');
  try{await revalidateProcesses(plan);}catch(e){return {status:'STOPPED',reason_codes:[e.code??'PROCESS_SHUTDOWN_UNPROVEN'],task_id:c.s.task_id};}
  // Re-read bound files and tree after the asynchronous inventory check.
  c.load();
  const checked=reconciliationPlan(c);
  if(checked.status!=='READY_FOR_REVALIDATION'||checked.identity!==plan.identity)return {status:'STOPPED',reason_codes:['EVIDENCE_CHANGED_DURING_REVALIDATION'],task_id:c.s.task_id};
  assertAction(c.s.phase,plan.action,{});
  const receipt={revision:1,...publicPlan(plan),status:'intended',identity:plan.identity,
   intended_action:plan.action,evidence:plan.proofs.map(p=>`completion-${p.tag}.json`)};
  c.art(name,receipt);
  const before=c.s.phase;
  try{
   if(plan.action==='finish')finish(c,{token:c.s.writer.token,quiescent:true});
   else consultFinish(c,{quiescent:true});
   afterTransition(c,before);
   const outcome={status:'SETTLED',task_id:c.s.task_id,round:plan.round,action:plan.action,phase:c.s.phase,receipt:name};
   atomic(path.join(c.taskdir(),name),{...receipt,status:'settled',outcome});
   return outcome;
  }catch(e){
   // Retain intent: interruption here may already have run acceptance or saved
   // state. Retrying must stop rather than duplicate either side effect.
   c.load();afterTransition(c,before);throw e;
  }
 }finally{c?.unlock();unlock();}
}

export function run(root,action,input={}) {
 root=repo(root);
 const file=controlPath(root,'workflow-parent.json');
 if(!fs.existsSync(file)||['status','report','next','findings','revision-packet','evidence','evidence-search','gate-packet','round-diff','diagnose','resume'].includes(action)||action==='reconcile'&&input.apply!==true)return runUnlocked(root,action,input);
 const binding=read(file),parent=repo(binding.source_root);
 if(parent===root)throw Error('WORKFLOW: invalid parent binding');
 const unlock=acquireLock(controlPath(parent,'locks/control.lock'));
 try{
  const result=runUnlocked(root,action,input);
  if(result?.then)return result.finally(unlock);
  unlock();return result;
 }catch(error){unlock();throw error;}
}

function runUnlocked(root,action,input={}) {
  root=repo(root);
  if(action==='reconcile')return reconcileUnlocked(root,input);
  if(action==='findings'||action==='revision-packet'){
    const c=inspectionControl(root);
    if(action==='revision-packet')return revisionPacket(c.s,c.taskdir());
    const ledger=findingLedger(c.s,c.taskdir());return input.full===true?ledger:findingSummary(ledger);
  }
  if(action==='evidence'||action==='evidence-search'){
    const c=inspectionControl(root);
    if(action==='evidence')return evidencePacket(c.s,c.taskdir());
    return evidenceSearch(c.s,c.taskdir(),input.query,{limit:input.limit??8,byteBudget:input.byte_budget??12000,round:input.round??null});
  }
  // autopilot이 리드 게이트에서 멈출 때 붙이는 묶음과 같다. 직접 begin·review를 이어 간 리드도 같은 보기로 판정한다.
  if(action==='gate-packet'){
    const c=inspectionControl(root);
    return gatePacket(c.root,c.s,c.taskdir());
  }
  if(action==='round-diff'){
    const c=inspectionControl(root);
    return roundDelta(c.root,c.s,c.taskdir(),{charBudget:input.char_budget??60000});
  }
  // Inspection bypasses mutation hooks, acceptance recovery and lock creation.
  if(action==='resume')return resumePacket(root);
  if(action==='diagnose'){
    const c=inspectionControl(root);
    if(c.s.schema_version!==SCHEMA_VERSION)return {eligible:false,reason_codes:['LEGACY_STATE'],lead_required:true};
    try{return policyEvaluation(c);}catch(error){return {eligible:false,reason_codes:['DIAGNOSTIC_ERROR'],lead_required:true,error:{code:error.code??'OPERATION_FAILED',message:error.message}};}
  }
  const c=openControl(root);
  try {
    c.action=action;
    c.load();
    const before=c.s?.phase;
    let result;
    try{
      result=dispatch(c,action,input);
    } catch(e){
      // 액션이 상태를 저장한 뒤 예외를 던져도 종료 정산은 빠뜨리지 않는다.
      c.load();
      afterTransition(c,before);
      throw e;
    }
    afterTransition(c,before);
    return result;
  } finally {
    c.unlock();
  }
}

function dispatch(c,action,input) {
  if(fs.existsSync(acceptanceMarker(c))){
    const pending=read(acceptanceMarker(c));
    if(!c.s||c.s.task_id!==pending.state.task_id)c.s=pending.state;
    if(!c.optional('initial-brief.json'))c.art('initial-brief.json',pending.brief);
    if(!c.optional('baseline.json'))c.art('baseline.json',pending.baseline);
    c.s.phase='RECOVERY_REQUIRED';
    c.s.last_errors=['ACCEPTANCE_NOT_QUIESCENT: interrupted or unproven acceptance run; confirm stopped processes before recovery'];
    c.save();
    if(!['recover','archive','status','report','next'].includes(action))throw Error(c.s.last_errors[0]);
  }
  if(action==='init')return init(c,input);
  if(!c.s)throw Error('Initialize first');
  if(action==='archive')return archive(c,input);

  // 다른 스키마(main 브랜치의 Codex 리드 작업 포함)는 재해석하지 않는다.
  if(c.s.schema_version!==SCHEMA_VERSION){
    if(action==='status'){
      return {...c.s,legacy:true,next_action:'Confirm all processes stopped and archive with evidence; do not reinterpret an active lease'};
    }
    throw Error('LEGACY_STATE: inspect status; confirm stopped writers then archive with a reason before creating an Opus-led task');
  }
  if(action==='status')return status(c,input);
  if(action==='next')return nextStep(c);
  if(action==='report')return report(c.root,input.task_id??c.s.task_id);

  // 상담 중에는 다음 수를 두지 않는다. 결과를 보고 판단한다.
  if(c.s.open_consult&&action!=='consult-finish'){
    throw Error('Consult '+c.s.open_consult.id+' in progress; run its bridge, then consult-finish');
  }
  // 재량권(delegation) 아래의 자동 교체: 컨트롤러가 못 끝낸 리뷰어 자리를 다른 회사 모델로 채우는 delegate-review로 바꾼다.
  if(action==='auto-substitute-review'){
    input=autoSubstituteInput(c);
    action='delegate-review';
  }
  assertAction(c.s.phase,action,input);
  // 위임 리뷰: 이번 라운드를 구현하지 않은 다른 모델이 읽기 전용으로 판정한다. 상담 장치를 그대로 쓴다.
  if(action==='delegate-review'){
    action='consult';
    input={...input,mode:'review'};
    c.action=action;
  }
  const handler=ACTIONS[action];
  if(!handler)throw Error('Unknown action '+action);
  return handler(c,input);
}

// 짧은 입력은 명령줄 옵션으로도 받는다. 호스트 셸이 중괄호·따옴표가 섞인 JSON(heredoc, echo 파이프)을 막으면
// 리드가 입력 파일을 따로 써야 해서 한 단계가 늘기 때문이다. 같은 칸을 파일과 옵션에서 함께 주면 거절한다.
const INPUT_FLAGS={
  '--token':{key:'token',kind:'value',actions:['finish']},
  '--quiescent':{key:'quiescent',kind:'true',actions:['finish','consult-finish','recover']},
  '--reason':{key:'reason',kind:'value',actions:['recover']},
  '--acceptance-satisfied':{key:'acceptance_satisfied',kind:'true',actions:['verify']},
  '--verdict':{key:'verdict',kind:'value',actions:['review']},
  '--rationale':{key:'rationale',kind:'value',actions:['review']},
  '--blocking':{key:'blocking_criteria',kind:'list',actions:['review']},
  '--command-run':{key:'commands_run',kind:'list',actions:['review']},
  '--independent-diff-review':{key:'independent_diff_review',kind:'true',actions:['review']},
};
function inputFlags(action,flags,input) {
  const given=new Set();
  for(let i=0;i<flags.length;){
    const spec=INPUT_FLAGS[flags[i]];
    if(!spec){i++;continue;}
    if(!spec.actions.includes(action))throw Error(`${flags[i]} is not an input of ${action}`);
    if(Object.hasOwn(input,spec.key)&&!given.has(spec.key))throw Error(`${spec.key} is given both in the input file and as ${flags[i]}`);
    let take=1,value=true;
    if(spec.kind!=='true'){
      value=flags[i+1];take=2;
      if(value===undefined||value.startsWith('--'))throw Error(flags[i]+' needs a value');
    }
    if(spec.kind==='list')input[spec.key]=[...(input[spec.key]??[]),value];
    else if(given.has(spec.key))throw Error(flags[i]+' is given twice');
    else input[spec.key]=value;
    given.add(spec.key);flags.splice(i,take);
  }
  // 옵션으로 쓴 리뷰는 빈 목록을 생략할 수 있다(통과 판정에는 차단 기준이 없다).
  if(action==='review'&&given.has('verdict'))for(const key of ['blocking_criteria','commands_run'])input[key]??=[];
}

// 명령줄 진입점. 모듈 최상위에서 await하면 안 된다: autopilot.mjs가 이 파일을 import하므로, 이 파일이 평가를 끝내기 전에
// autopilot을 await하면 서로 기다리다 'unsettled top-level await'(종료 코드 13)로 아무 일도 못 하고 끝난다.
async function cli() {
  try {
    const [action,root,...rest]=process.argv.slice(2);
    const file=rest[0]&&!rest[0].startsWith('--')?rest.shift():undefined;
    // --full은 출력 보기만 바꾼다(기본은 리드가 읽는 것만 남긴 compact 보기).
    const full=rest.includes('--full');
    const flags=rest.filter(flag=>flag!=='--full');
    if(!action||!root)throw Error('Usage: node fusion-state.mjs ACTION REPO_ROOT [INPUT.json] [--executor NAME]');
    // migrate는 상태가 없어도 되고 컨트롤러 잠금도 쓰지 않는다(옮기는 대상이 잠금 폴더 자체이기 때문).
    if(action==='migrate'){
      console.log(JSON.stringify(migrate(repo(root)),null,2));
      process.exit(0);
    }
    // line은 작업 상태 한 줄이다. 상태 파일만 읽고 잠금을 잡지 않으며, 진행 중인 작업이 없으면 아무것도 출력하지 않는다.
    if(action==='line'){
      if(file||rest.length)throw Error('line takes only the repository root');
      const text=readStatusLine(repo(root));
      if(text)console.log(text);
      return;
    }
    // 감시는 읽기 전용이다. --watch가 컨트롤러 잠금을 잡고 있으면 라운드가 멈춘다.
    if(action==='monitor'){
      const resolved=repo(root);
      if(file)throw Error('monitor reads the task directory; it does not take an input file');
      const watch=flags.includes('--watch');
      if(watch&&flags.includes('--once'))throw Error('monitor accepts only one of --once or --watch');
      if(flags.some(flag=>flag!=='--watch'&&flag!=='--once'))throw Error('monitor accepts --once or --watch');
      const stateFile=controlPath(resolved,'state.json');
      if(!fs.existsSync(stateFile))throw Error('Initialize first');
      const state=read(stateFile);
      if(!state?.task_id)throw Error('Initialize first');
      const taskdir=controlPath(resolved,'tasks',state.task_id);
      const text=()=>formatWatch(readRoundMonitors(taskdir));
      process.stdout.write(text());
      if(watch){
        let last=text();
        const timer=setInterval(()=>{
          const next=text();
          if(next!==last){last=next;process.stdout.write(next);}
        },1000);
        const stop=()=>{clearInterval(timer);process.exit(0);};
        process.on('SIGINT',stop);process.on('SIGTERM',stop);
      }
    } else {
    const input=readInput(file);
    inputFlags(action,flags,input);
    if(action==='status'&&flags.includes('--summary')&&flags.includes('--monitor'))throw Error('status summary and monitor are separate views');
    if(action==='status'&&flags.length===1&&(flags[0]==='--summary'||flags[0]==='--monitor')){
      input[flags[0]==='--summary'?'summary':'monitor']=true;
      flags.length=0;
    }
    if(flags.length){
      if(action!=='init'||flags.length!==2||flags[0]!=='--executor')throw Error('Only init accepts --executor NAME');
      input.executor=flags[1];
    }
    const out=action==='autopilot'?await (await import('./autopilot.mjs')).autopilot(root,input):await run(root,action,input);
    // Search budgets include the complete serialized response, so avoid pretty
    // printing or a trailing newline that would exceed its measured byte count.
    if(action==='evidence-search')process.stdout.write(JSON.stringify(out));
    // autopilot은 멈출 때 게이트 묶음을 싣는다. 리드가 tail -40처럼 끝만 읽어도 잘리지 않게 한 줄로 낸다.
    else if(action==='autopilot')console.log(JSON.stringify(full?out:compactView(action,out)));
    else console.log(JSON.stringify(full?out:compactView(action,out),null,2));
    }
  } catch(e){
    printError(e);
  }
}
if(isMain(import.meta.url))void cli();

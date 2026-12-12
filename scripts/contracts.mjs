import {checkRegressionTests} from './regression-check.mjs';
import {validChangeProfile} from './change-report.mjs';
import {checkPrior} from './memory-policy.mjs';
import {checkBashRules} from './bash-policy.mjs';
import {checkAcceptanceMap} from './ac-trace.mjs';
import {scopeOverlap} from './preserve.mjs';
import {validRoundTimeout,ROUND_TIMEOUT_LIMITS} from './round-timeout.mjs';
import {validDesign} from './design-packet.mjs';
const requireThat=(v,m)=>{if(!v)throw Error(m);};
const str=v=>typeof v==='string'&&v.trim().length>0;
const strs=v=>Array.isArray(v)&&v.every(str);
// 환경이 막아서 실패한 테스트(사유가 적힌 fail). 진짜 실패와 구분해 컨트롤러와 리드가 따로 본다.
// 비어 있는 값("", 공백, null)은 "없음"이다. OpenAI 구조화 출력(Codex 어댑터의 strictSchema)은 선택 항목도 필수로 요구해서,
// 해당 없는 테스트마다 environment_error를 빈 문자열로 채워 낸다. 이를 오류로 보면 Codex 라운드가 매번 형식 오류로 끝난다.
const blank=v=>v===undefined||v===null||(typeof v==='string'&&!v.trim());
// not_run도 받는다: 샌드박스가 막아 아예 못 돌린 테스트를 일꾼이 not_run으로 적는 경우가 있다(Codex Terra, 2026-11-04 L01).
export const environmentFailure=t=>['fail','not_run'].includes(t?.status)&&str(t.environment_error);
// 환경만 막힌 blocked: 일꾼이 결정을 묻지 않았고, 통과하지 못한 테스트가 하나 이상 있으며 모두 환경 사유를 적었다.
// 이것만으로 승인되지는 않는다. 이 라운드의 컨트롤러 수용 실행이 통과해야 한다(fusion-state의 approvableResult).
// 일꾼은 할 일을 다 했는데 호스트가 전체 검사를 막은 경우다(2026-11-06 L01 run 9: 빈 라운드 2번으로 blocked를 complete로 바꿨다).
export const environmentBlocked=v=>v?.status==='blocked'&&v.needs_lead_decision===false&&Array.isArray(v.tests)
 &&v.tests.some(environmentFailure)&&v.tests.every(t=>t.status==='pass'||environmentFailure(t));
// 저장소 기준 상대 경로. 일꾼이 보고하는 경로(files_changed 등)와 리뷰어의 지적 위치에 쓴다. 스냅샷과 글자 그대로 비교하므로 글롭은 따지지 않는다.
// '.'와 './src'는 git이 돌려주는 경로와 절대 일치하지 않아 모든 변경이 범위 밖이 되므로 거절한다.
// .git/.fusion 구분은 대소문자와 Windows의 끝 점·공백, 8.3 짧은 이름(GIT~1)까지 같은 것으로 본다.
const PROTECTED=/^(?:\.git|\.fusion|git~\d+|fusion~\d+)$/i;
const CONTROL=/[\u0000-\u001f\u007f]/;
export function reportedPath(v) {
 return str(v)&&!v.startsWith('/')&&!v.includes('\\')&&!CONTROL.test(v)&&!/^[A-Za-z]:/.test(v)
  &&!v.split('/').some(x=>['..','.',''].includes(x)||PROTECTED.test(x.replace(/[. ]+$/,'')));
}
// 범위(scope)와 allow_out_of_scope에 쓰는 엄격한 경로. 쓰기 권한이 이 값으로 열리므로 글롭, 홈(~), NTFS 스트림(:), 끝 점·공백을 모두 거절한다.
export function safePath(v) {
 return reportedPath(v)&&!/[*?\[\]{}:~]/.test(v)&&!v.split('/').some(x=>x!==x.trimEnd()||x.endsWith('.')||/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(x));
}
export function brief(v) {
 requireThat(v?.communication_language===undefined||v.communication_language==='en','Inter-agent communication_language must be en');
 v={...v,scope:{...v?.scope,allowed_expansion:v?.scope?.allowed_expansion??'ask-lead'},
  communication_language:'en',
  forbidden_actions:v?.forbidden_actions??['commit','push','deploy','release','scope-expansion'],
  evidence_required:v?.evidence_required??['files_changed','commands_run','test_results','remaining_risks']};
 requireThat(typeof v.task_id==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(v.task_id),'Invalid task_id');
 requireThat(str(v.objective),'Missing objective');
 requireThat(v.scope&&Array.isArray(v.scope.paths)&&v.scope.paths.length&&v.scope.allowed_expansion==='ask-lead','Invalid bounded scope');
 const badPath=v.scope.paths.find(p=>!safePath(p));
 requireThat(badPath===undefined,`Invalid bounded scope: '${badPath}' is not a repository-relative path (no '.', '..', '.git', '.fusion', empty or trailing-slash segments)`);
 for(const k of ['constraints','success_criteria','allowed_actions','forbidden_actions','evidence_required'])requireThat(strs(v[k]),'Invalid '+k);
 requireThat(v.success_criteria.length>0,'Acceptance criteria empty');
 requireThat(v.allowed_actions.every(x=>['read','edit','test','lint','build'].includes(x)),'Unsupported action');
 for(const k of ['commit','push','deploy','release','scope-expansion'])requireThat(v.forbidden_actions.includes(k),'Missing forbidden action '+k);
 for(const k of ['files_changed','commands_run','test_results','remaining_risks'])requireThat(v.evidence_required.includes(k),'Missing evidence '+k);
 // 라우팅 힌트. 없으면 기본 규칙으로 간다.
 requireThat(v.task_kind===undefined||['code','ui','image-asset','tests','refactor','docs'].includes(v.task_kind),'Invalid task_kind');
 requireThat(v.difficulty===undefined||['low','medium','high'].includes(v.difficulty),'Invalid difficulty');
 // 리드 설계 패킷(design-packet.mjs). 컨트롤러가 기록된 설계를 begin에서 싣는다.
 if(v.design!==undefined)validDesign(v.design);
 // 작업 유형(change-report.mjs). 이 작업이 들일 수 있는 변경의 종류를 정한다. 지금은 보고에만 쓰고 없으면 PATCH로 본다.
 requireThat(validChangeProfile(v.change_profile),'Invalid change_profile (PATCH, FEATURE or ARCHITECTURE)');
 // 이 라운드의 일꾼 시간 제한(round-timeout.mjs). 리드가 작업 크기에 맞춰 라운드마다 정한다. 계약 필드가 아니라 라운드마다 달라도 된다.
 requireThat(validRoundTimeout(v.round_timeout_ms),`Invalid round_timeout_ms (${ROUND_TIMEOUT_LIMITS.min} to ${ROUND_TIMEOUT_LIMITS.max})`);
 // 수용 테스트. 컨트롤러가 finish 직후와 VERIFY에서 직접 실행한다. 리드가 쓴 brief에서만 받는다.
 requireThat(v.acceptance_commands===undefined||(Array.isArray(v.acceptance_commands)&&v.acceptance_commands.length>0&&v.acceptance_commands.length<=10
  &&v.acceptance_commands.every(x=>str(x)&&x.length<=500&&!CONTROL.test(x))),'Invalid acceptance_commands (1-10 single-line commands)');
 requireThat(v.acceptance_timeout_ms===undefined||(Number.isSafeInteger(v.acceptance_timeout_ms)&&v.acceptance_timeout_ms>0&&v.acceptance_timeout_ms<=3600000),'Invalid acceptance_timeout_ms');
 requireThat(v.acceptance_artifacts===undefined||(strs(v.acceptance_artifacts)&&v.acceptance_artifacts.length<=20&&v.acceptance_artifacts.every(g=>reportedPath(g.replace(/\*\*?|\?/g,'x'))&&!/^(?:\*\*\/)*\*{1,2}$/.test(g))),'Invalid acceptance_artifacts (repository-relative globs, not "**")');
 requireThat(v.acceptance_baseline_green===undefined||(str(v.acceptance_baseline_green)&&v.acceptance_baseline_green.length<=300),'acceptance_baseline_green must be a short reason (why the commands already pass before any change)');
 requireThat(v.acceptance_commands!==undefined||(v.acceptance_timeout_ms===undefined&&v.acceptance_artifacts===undefined&&v.acceptance_baseline_green===undefined),'acceptance options need acceptance_commands');
 // 정적 검사(references/static-gate.md). 린트·타입 검사처럼 어느 작업에나 걸리는 규칙. 시작 전 트리에서 통과해야 받는다.
 // 일꾼이 설정을 고쳐 규칙을 끄지 못하게 static_protect(범위 밖 설정 파일)를 반드시 같이 적는다.
 requireThat(v.static_commands===undefined||(Array.isArray(v.static_commands)&&v.static_commands.length>0&&v.static_commands.length<=5
  &&new Set(v.static_commands).size===v.static_commands.length&&v.static_commands.every(x=>str(x)&&x.length<=500&&!CONTROL.test(x))),'Invalid static_commands (1-5 distinct single-line commands of at most 500 characters)');
 requireThat(v.static_timeout_ms===undefined||(Number.isSafeInteger(v.static_timeout_ms)&&v.static_timeout_ms>0&&v.static_timeout_ms<=600000),'Invalid static_timeout_ms (at most 600000)');
 requireThat(v.static_protect===undefined||(strs(v.static_protect)&&v.static_protect.length>=1&&v.static_protect.length<=10
  &&v.static_protect.every(g=>reportedPath(g.replace(/\*\*?|\?/g,'x'))&&!/^(?:\*\*\/)*\*{1,2}$/.test(g)&&!g.endsWith('/'))),'Invalid static_protect (1-10 repository-relative globs of the lint or type-check config files)');
 requireThat(v.static_commands!==undefined||(v.static_timeout_ms===undefined&&v.static_protect===undefined),'static options need static_commands');
 requireThat(v.static_commands===undefined||v.static_protect!==undefined,'static_commands need static_protect: list the config files (for example eslint.config.js, tsconfig.json) the worker must not change, so it cannot pass by turning rules off');
 const overlap=v.static_protect?scopeOverlap(v.scope.paths,v.static_protect):[];
 requireThat(!overlap.length,`static_protect overlaps scope.paths (${overlap.slice(0,3).join('; ')}); protected config must stay outside the worker's scope (a task that edits the config does not list it in static_protect)`);
 // 회귀 검사(regression-check.mjs): VERIFY 직전에 컨트롤러가 바뀐 파일에 닿는 기존 시험을 돌린다. 명령에는 {file} 자리가 하나 있어야 한다.
 requireThat(checkRegressionTests(v.regression_tests),'Invalid regression_tests: {files:[1-5 repository-relative globs], command:"single line with exactly one {file}", concurrency?:1-8, file_timeout_ms?:1000-600000, budget_ms?:60000-3600000, timeout_ms?:60000-3600000}');
 requireThat(v.regression_tests===undefined||v.acceptance_commands!==undefined,'regression_tests need acceptance_commands');
 // 보존(preserve) 검증: 수정 전에도 통과하는 명령(리팩터링)에서, 보호 경로의 파일이 바뀌지 않았음을 컨트롤러가 증거로 삼는다.
 requireThat(v.verification===undefined||(v.verification&&typeof v.verification==='object'&&!Array.isArray(v.verification)
    &&Object.keys(v.verification).every(k=>['kind','protect'].includes(k))&&['preserve','red-first'].includes(v.verification.kind)
  &&strs(v.verification.protect)&&v.verification.protect.length>=1&&v.verification.protect.length<=10
  &&v.verification.protect.every(g=>reportedPath(g.replace(/\*\*?|\?/g,'x'))&&!/^(?:\*\*\/)*\*{1,2}$/.test(g)&&!g.endsWith('/'))),'Invalid verification: {kind:"preserve"|"red-first", protect:[1-10 repository-relative globs]}');
 requireThat(v.verification===undefined||v.acceptance_commands!==undefined,'verification needs acceptance_commands');
 requireThat(v.verification?.kind!=='preserve'||str(v.acceptance_baseline_green),'verification preserve needs acceptance_baseline_green: say why the commands already pass before any change');
 requireThat(v.verification?.kind!=='red-first'||v.acceptance_baseline_green===undefined,'verification red-first cannot waive the failing baseline');
 // AC 추적: 어떤 수용 명령이 어떤 수용 기준(AC ID)을 증명하는지. 선택 항목이다.
 checkAcceptanceMap(v);
 checkPrior(v.prior_experience);
 // 일꾼에게 열어 줄 Bash 규칙은 작업을 시작하기 전에 거른다(디스패치 때 한 번 더 확인한다).
 checkBashRules(v.executor_bash_rules);
 return v;
}
export function result(v,task_id,round) {
 requireThat(v&&v.task_id===task_id&&v.round===round,'Result provenance mismatch');
 requireThat(['complete','blocked','needs_decision','failed'].includes(v.status),'Invalid status');
 requireThat(str(v.summary),'Missing summary');
 for(const k of ['files_read','files_changed','commands_run','unresolved','risks']) requireThat(strs(v[k]),'Invalid '+k);
 requireThat(v.files_changed.every(reportedPath)&&v.files_read.every(reportedPath),'Invalid result paths');
 requireThat(typeof v.needs_lead_decision==='boolean'&&str(v.recommended_next_action),'Invalid decision fields');
 requireThat(v.status!=='needs_decision'||v.needs_lead_decision,'Decision flag missing');
 // environment_error: 일꾼의 샌드박스나 실행 환경이 막아서 테스트가 돌지 못했을 때 그 사유. 실패를 지우는 필드가 아니라 실패의 원인을 밝히는 필드다.
 // status는 fail 그대로 두고(정직한 보고), complete와 함께 올 수 있지만 컨트롤러는 이를 통과로 세지 않는다(위임 승인은 거절하고 리드가 본다).
 // 통과한 테스트에 붙은 환경 메모("처음엔 EPERM, 재시도로 통과" 등)는 실패 사유가 아니다. 결과 전체를 거절하지 않고 environment_note로 옮긴다.
 // 통과로 세는 기준은 그대로다: environmentFailure는 fail·not_run만 보고, 샌드박스 감지도 이 메모를 쓰지 않는다(2026-11-09 L05 run 2: 이 거절로 라운드 1을 잃었다).
 if(Array.isArray(v.tests))v.tests=v.tests.map(t=>t&&t.status==='pass'&&str(t.environment_error)
  ?(({environment_error,...rest})=>({...rest,environment_note:environment_error.trim().slice(0,600)}))(t):t);
 requireThat(Array.isArray(v.tests)&&v.tests.every(x=>str(x.command)&&['pass','fail','not_run'].includes(x.status)&&(blank(x.environment_error)||(x.status!=='pass'&&str(x.environment_error)))),'Invalid tests (each test needs a command and status pass, fail or not_run; environment_error on fail or not_run needs a reason)');
 // A worker that reports "failed" only because the host blocked its tests is in the environment-blocked state.
 // Reclassify it so the existing gate applies: it reaches a reviewer only after this round's controller acceptance
 // passes with shutdown proof, and delegated auto-approval still takes complete only. reported_status keeps the original
 // (2026-11-10 L05 run 4: Terra's sandbox-only "failed" stopped autopilot and the lead reviewed the whole diff by hand).
 if(v.status==='failed'&&environmentBlocked({...v,status:'blocked'}))Object.assign(v,{status:'blocked',reported_status:'failed'});
 requireThat(v.status!=='complete'||(!v.needs_lead_decision&&!v.unresolved.length&&!v.tests.some(t=>t.status==='fail'&&!environmentFailure(t))),'Contradictory complete result');
 // 기억 후보는 덤으로 받는 선택 항목이다. 모양이 틀려도 라운드를 실패시키지 않는다(장부에 올릴 때 걸러서 사유와 함께 남긴다).
 requireThat(v.memory_candidates===undefined||Array.isArray(v.memory_candidates),'Invalid memory_candidates (a list of up to 3)');
 // 재현 결과도 덤이다. 모양이 틀린 항목은 라운드를 실패시키지 않고 버린다(남은 것이 없으면 칸을 지운다).
 if(v.repro_results!==undefined){
  const kept=Array.isArray(v.repro_results)?v.repro_results.filter(r=>r&&typeof r==='object'&&str(r.finding)&&['reproduced','not_reproduced','not_run'].includes(r.status)&&typeof r.test==='string')
   .slice(0,20).map(r=>({finding:r.finding.trim().slice(0,200),status:r.status,test:r.test.trim().slice(0,500)})):[];
  if(kept.length)v.repro_results=kept;else delete v.repro_results;
 }
 return v;
}
export function review(v) {
 requireThat(v&&['pass','redo','alternative','escalate','decision','takeover'].includes(v.verdict),'Invalid verdict');
 // A pass has no blockers, so an omitted list means an empty one (2026-11-11 rep 2: L01 and L03 leads each spent two calls on this).
 if(v.verdict==='pass'&&v.blocking_criteria===undefined)v.blocking_criteria=[];
 const missing=[!str(v.rationale)&&'rationale (non-empty string)',!strs(v.blocking_criteria)&&'blocking_criteria (array of strings)',!strs(v.commands_run)&&'commands_run (array of strings)'].filter(Boolean);
 requireThat(!missing.length,`Invalid review evidence: ${missing.join(', ')}`);
 requireThat(v.independent_diff_review===true,'Independent diff review required');
 requireThat(v.verdict!=='pass'||v.blocking_criteria.length===0,'Cannot pass blocking criteria');
 // 반려에는 반드시 구체적인 반려 사유가 있어야 한다. "다시 해" 같은 빈 반려는 받지 않는다.
 requireThat(v.verdict==='pass'||v.blocking_criteria.length>0,'Rejection requires concrete blocking criteria');
 // follow_ups: 이번 작업 범위 밖이라 통과시키되 따로 처리할 지적. unmet_stated_items: brief에 적힌 항목 중 아직 안 된 것.
 for(const k of ['follow_ups','unmet_stated_items'])
  requireThat(v[k]===undefined||strs(v[k])&&v[k].length<=20&&v[k].every(x=>x.length<=500),`Invalid ${k}: up to 20 non-empty strings of at most 500 characters`);
 return v;
}
// 다음 라운드 명령서. 이전 라운드 반려 사유를 일꾼에게 그대로 들이민다.
// 문자열 또는 diff 위치를 짚는 {file, line?, comment}. 상담 findings를 그대로 옮겨 쓸 수 있다.
export function feedback(v) {
 const item=x=>str(x)||(x&&typeof x==='object'&&reportedPath(x.file)&&str(x.comment)&&(x.line===undefined||(Number.isInteger(x.line)&&x.line>=0))&&Object.keys(x).every(k=>['file','line','comment'].includes(k)));
 requireThat(Array.isArray(v)&&v.length>0&&v.every(item),'Re-dispatch requires lead_feedback: a non-empty JSON array of concrete orders for the worker, each a string or {file, line?, comment}; a single string is not accepted');
 return v;
}
// 스키마를 강제하지 않는 Grok은 지적 본문을 issue 대신 detail로 적을 때가 있다(KF3 실측). 이름만 다른 그 필드 하나만 issue로 옮긴다.
// 다른 검사(파일, 줄, 심각도, 빈 본문)는 그대로 엄격하다.
// Grok은 suggestion 필드를 아예 빼고 낼 때도 있다(2026-11-27 L01, 리뷰 두 번이 이것 하나로 무효가 돼 약 30분을 다시 돌렸다).
// 고칠 방법은 지적 본문에 이미 있는 경우가 많아, 빠진 경우만 빈 문자열로 채운다. 문자열이 아닌 값은 그대로 거절한다.
const findingAlias=f=>{
 if(!f||typeof f!=='object'||Array.isArray(f))return f;
 let out=f;
 if(out.issue===undefined&&typeof out.detail==='string')out=Object.fromEntries(Object.entries(out).map(([k,x])=>[k==='detail'?'issue':k,x]));
 if(out.suggestion===undefined)out={...out,suggestion:''};
 return out;
};
export function consultResult(v,task_id,consult_id,member,mode) {
 if(v&&Array.isArray(v.findings)){const findings=v.findings.map(findingAlias);if(findings.some((f,i)=>f!==v.findings[i]))v={...v,findings};}
 requireThat(v&&v.task_id===task_id&&v.consult_id===consult_id&&v.member===member,'Consult provenance mismatch');
 requireThat(str(v.summary)&&typeof v.root_cause==='string'&&Array.isArray(v.plan)&&v.plan.every(x=>typeof x==='string'),'Invalid consult fields');
 requireThat(['pass','redo','alternative','decision','none'].includes(v.recommended_verdict)&&['low','medium','high'].includes(v.confidence),'Invalid consult verdict');

 if(mode==='review'){
  requireThat(v.recommended_verdict!=='none'&&Array.isArray(v.blocking_criteria)&&v.blocking_criteria.every(str),'Review needs a verdict and blocking_criteria');
  requireThat(v.recommended_verdict==='pass'?v.blocking_criteria.length===0:v.blocking_criteria.length>0,'Review verdict and blocking_criteria disagree');
 }
 requireThat(Array.isArray(v.findings)&&v.findings.every(f=>f&&reportedPath(f.file)&&Number.isInteger(f.line)&&f.line>=0&&['blocker','major','minor','nit'].includes(f.severity)&&str(f.issue)&&typeof f.suggestion==='string'),'Invalid consult findings');
 requireThat(v.findings.every(f=>(f.ac_ids===undefined||(Array.isArray(f.ac_ids)&&f.ac_ids.length>0&&f.ac_ids.length<=20&&f.ac_ids.every(id=>typeof id==='string'&&/^AC\d+$/.test(id))))&&(f.evidence===undefined||typeof f.evidence==='string')&&(f.repro===undefined||typeof f.repro==='string')&&(f.origin===undefined||['earlier','regression','new'].includes(f.origin))),'Invalid optional finding AC ids, evidence, repro or origin');
 return v;
}
// 반려 근거. LLM 리뷰어는 맞는 코드를 결함으로 판정하는 편향이 있다. redo/alternative는 줄 위치가 있는
// blocker·major 지적이 하나 이상 있어야 그대로 적용한다. 없으면 리드가 읽고 정하는 참고 의견으로 내린다.
export function rejectionEvidence(verdict,findings) {
 if(verdict!=='redo'&&verdict!=='alternative')return true;
 return (findings??[]).some(f=>f&&['blocker','major'].includes(f.severity)&&Number.isInteger(f.line)&&f.line>=1&&str(f.issue));
}
// 반려 사유를 비교할 열쇠. AC1 같은 수용 기준 ID가 있으면 그 ID만 본다(표현이 바뀌어도 같은 사유).
// ID가 없으면 대소문자·문장부호·공백을 걸러낸 문장으로 비교한다.
export function criterionKeys(text) {
 const ids=String(text).match(/\bAC\d+\b/gi);
 if(ids)return [...new Set(ids.map(x=>x.toUpperCase()))];
 return [String(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim()];
}
const keysOf=list=>new Set(list.flatMap(criterionKeys));
export function escalation(reviews,resultFailures=0,flags={}) {
 const last=reviews.slice(-2);
 const repeated=last.length===2&&[...keysOf(last[0].blocking_criteria)].some(k=>keysOf(last[1].blocking_criteria).has(k));
 const score=(flags.three_subsystems?2:0)+(flags.unexplained_failure?2:0)+(flags.complex_state?2:0)+(flags.eight_files?1:0)+(flags.large_diff?1:0)+(flags.toolchain?1:0);
 const hard=repeated||resultFailures>=2||flags.repeated_regression===true||flags.complex_state===true||flags.strategy_blocked===true;
 return {hard,score,recommendation:hard?'review_strategy_or_alternative':score>=3?'inspect_capability':'resume_current'};
}

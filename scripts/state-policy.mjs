import {designDue} from './design-packet.mjs';

export const TERMINAL_PHASES=['CLOSE','BLOCKED','ARCHIVED'];
export const ACTION_PHASES={
 begin:['PLAN','REDO','ALTERNATIVE_REQUIRED','TAKEOVER_REQUIRED'],
 // 리드 설계 패킷(design-packet.mjs): 첫 라운드 전에만 적고, 그 뒤로는 고정이다.
 design:['PLAN'],
 finish:['EXECUTING'],review:['REVIEW'],'lead-decision':['LEAD_DECISION_REQUIRED'],'policy-approve':['LEAD_DECISION_REQUIRED'],'auto-recover':['EXECUTING'],'auto-substitute-review':['LEAD_DECISION_REQUIRED'],
 // REDO·ALTERNATIVE_REQUIRED: only to answer a question the last round's worker asked (fusion-state workerQuestion).
 decide:['DECISION_REQUIRED','REDO','ALTERNATIVE_REQUIRED'],verify:['VERIFY'],
 // 회귀 검사(regression-check.mjs): 오토파일럿이 VERIFY에서 리드를 부르기 전에 돌린다.
 regression:['REVIEW','VERIFY'],
 consult:['PLAN','REVIEW','REDO','ALTERNATIVE_REQUIRED','DECISION_REQUIRED'],
 // 게이트의 재위임은 리뷰어가 끝내지 못한 라운드만 컨트롤러가 받는다.
 // VERIFY: 같은 계열의 승인만 있는 라운드(SAME_FAMILY_VERIFICATION)에 다른 계열의 리뷰를 더할 수 있다.
 'delegate-review':['REVIEW','LEAD_DECISION_REQUIRED','VERIFY'],
 'grant-implement':['PLAN','REDO','ALTERNATIVE_REQUIRED','REVIEW','DECISION_REQUIRED'],
 'consult-finish':['PLAN','REVIEW','REDO','ALTERNATIVE_REQUIRED','DECISION_REQUIRED','LEAD_DECISION_REQUIRED','VERIFY'],
 recover:['PLAN','REDO','ALTERNATIVE_REQUIRED','TAKEOVER_REQUIRED','EXECUTING','RECOVERY_REQUIRED','REVIEW','LEAD_DECISION_REQUIRED']
};
export const PHASES=[...new Set([...Object.values(ACTION_PHASES).flat(),...TERMINAL_PHASES])];
export function assertAction(phase,action,input={}) {
 const allowed=action==='consult'&&input.mode==='review'?ACTION_PHASES['delegate-review']:ACTION_PHASES[action];
 if(allowed&&!allowed.includes(phase)){
  const error=Error(`Invalid phase ${phase} for ${action}`);error.code='INVALID_PHASE';throw error;
 }
}
// s(상태)를 주면 첫 라운드 전 설계가 남았는지도 본다(design-packet.mjs designDue).
export function nextAction(phase,consultOpen=false,s=null) {
 if(consultOpen)return 'consult-finish';
 if(designDue(s))return 'design (next prints the input), then begin or autopilot';
 return {PLAN:'begin',REDO:'begin with lead_feedback',ALTERNATIVE_REQUIRED:'begin with an alternative executor',
  TAKEOVER_REQUIRED:'begin with takeover_reason, and executor plus your fix list for a lead-directed worker round',EXECUTING:'run the bridge, then finish after quiescence',
  REVIEW:'review or delegate-review',LEAD_DECISION_REQUIRED:'lead-decision',VERIFY:'verify',DECISION_REQUIRED:'decide',RECOVERY_REQUIRED:'recover',
  CLOSE:'init a new task',BLOCKED:'report the blocker, then init a new task',ARCHIVED:'init a new task'}[phase];
}
export function phaseTable() {
 return ['| Phase | Allowed actions |','|---|---|',...PHASES.map(phase=>`| ${phase} | ${[
  ...Object.entries(ACTION_PHASES).filter(([,phases])=>phases.includes(phase)).map(([action])=>action),
  ...(TERMINAL_PHASES.includes(phase)?['init']:[]),'status','report','archive'].join(', ')} |`)].join('\n');
}

// 리드 설계 패킷(design). 리드는 첫 라운드 전(PLAN)에 한 번 설계를 적고, 컨트롤러는 그것을 design.json으로 고정해
// 모든 구현 라운드의 brief와 모든 상담·리뷰 context에 싣는다. 리드 토큰은 설계와 계획에 쓰고, 나머지 확인은 일꾼과 리뷰어가 한다.
// 2026-12-12 large L02(606b041): 브리프가 직접 적지 않은 요구("리드가 일꾼과 같은 모델이면 그 일꾼 자리를 내준다")를
// 일꾼도 리뷰어도 놓쳐 1라운드 pass 뒤 숨김 시험에 떨어졌다. a453f29, 반복 2회차, solo 2회차도 같은 항목을 놓쳤다.
// 엣지 케이스는 계약의 일부다. 재리뷰의 수렴 규칙(new 지적은 follow-up)도 설계 항목을 빠뜨린 지적은 막는다.
import crypto from 'node:crypto';

export const DESIGN_LIMITS={approach:4000,edge_cases:30,checks:30,text:600};
// 설계를 먼저 쓰라고 next가 안내하는 난이도. 쉬운 작업에서는 설계 비용이 이득보다 크다.
export const DESIGN_DIFFICULTIES=['medium','high'];
// 첫 라운드 전에 설계가 아직 없는가. next, 상태 출력의 next_action, 오토파일럿이 같은 기준을 쓴다.
// 2026-12-13 large L01(48a7224): 안내가 next에만 있어 init 다음 바로 autopilot을 돌린 리드가 설계 없이 첫 라운드를 보냈다.
export const designDue=(s,difficulty=s?.routing?.difficulty)=>
 s?.phase==='PLAN'&&s.iteration===0&&!s.design&&DESIGN_DIFFICULTIES.includes(difficulty);
// 설계가 있는 라운드의 구현 강도. 운영자가 reasoning_effort를 직접 적지 않은 일꾼에만 적용한다(effort_source default).
// Grok CLI는 medium·high·xhigh만 받아 이미 가장 낮은 medium이므로 표에 없다. 리뷰 강도는 바꾸지 않는다.
export const DESIGNED_EFFORT={sonnet:'low',terra:'low'};
const ITEM_ID=/^E[1-9]\d{0,2}$/;
const AC_ID=/^AC\d{1,3}$/;

const fail=m=>{throw Error('Invalid design: '+m);};
const text=(v,max)=>typeof v==='string'&&v.trim().length>0&&v.length<=max;

// 검증하고, 알려진 칸만 남긴 정규형을 돌려준다.
export function validDesign(v) {
 if(!v||typeof v!=='object'||Array.isArray(v))fail('an object with approach, edge_cases and optional checks is required');
 const unknown=Object.keys(v).filter(k=>!['approach','edge_cases','checks'].includes(k));
 if(unknown.length)fail('unknown field '+unknown.join(', '));
 if(!text(v.approach,DESIGN_LIMITS.approach))fail(`approach must be non-empty text of at most ${DESIGN_LIMITS.approach} characters`);
 if(!Array.isArray(v.edge_cases)||v.edge_cases.length<1||v.edge_cases.length>DESIGN_LIMITS.edge_cases)fail(`edge_cases must list 1-${DESIGN_LIMITS.edge_cases} items`);
 const ids=new Set();
 const edge_cases=v.edge_cases.map((e,i)=>{
  if(!e||typeof e!=='object'||Array.isArray(e))fail(`edge_cases[${i}] must be {id, case, expected, ac?}`);
  const extra=Object.keys(e).filter(k=>!['id','case','expected','ac'].includes(k));
  if(extra.length)fail(`edge_cases[${i}] has unknown field ${extra.join(', ')}`);
  if(typeof e.id!=='string'||!ITEM_ID.test(e.id))fail(`edge_cases[${i}].id must look like E1`);
  if(ids.has(e.id))fail('duplicate edge case id '+e.id);
  ids.add(e.id);
  if(!text(e.case,DESIGN_LIMITS.text)||!text(e.expected,DESIGN_LIMITS.text))fail(`edge_cases[${i}] needs case and expected text of at most ${DESIGN_LIMITS.text} characters`);
  if(e.ac!==undefined&&(typeof e.ac!=='string'||!AC_ID.test(e.ac)))fail(`edge_cases[${i}].ac must be a success criterion id such as AC1`);
  return {id:e.id,case:e.case.trim(),expected:e.expected.trim(),...(e.ac!==undefined?{ac:e.ac}:{})};
 });
 if(v.checks!==undefined&&(!Array.isArray(v.checks)||v.checks.length>DESIGN_LIMITS.checks||!v.checks.every(x=>text(x,DESIGN_LIMITS.text))))
  fail(`checks must be a list of at most ${DESIGN_LIMITS.checks} texts of at most ${DESIGN_LIMITS.text} characters`);
 return {approach:v.approach.trim(),edge_cases,...(v.checks?.length?{checks:v.checks.map(x=>x.trim())}:{})};
}

export const designDigest=d=>crypto.createHash('sha256').update(JSON.stringify(d)).digest('hex');

// 리뷰 지적이 설계 항목을 가리키는지. 리뷰어는 지적 문장을 [E3]처럼 항목 id로 시작한다.
// 결과 스키마는 엄격한 JSON 스키마라 칸을 더하면 모든 리뷰 출력이 바뀌므로 문장 머리의 표시로 받는다.
export function designItemOf(finding,design) {
 const m=/^\s*\[(E[1-9]\d{0,2})\]/.exec(String(finding?.issue??''));
 return m&&design?.edge_cases?.some(e=>e.id===m[1])?m[1]:null;
}

// 2026-12-14 large L02(82ea82c): 리드의 check "delegation/review-plan/executor-config 관련 시험이 그대로 통과"를 grok이 직접 돌리다 40분 제한에 걸렸다.
// 기존 시험 통과는 컨트롤러 회귀 검사가 라운드 뒤에 확인한다(adapters/common.mjs의 CONTROLLER_REGRESSION).
export const WORKER_DESIGN='brief.design is the lead\'s design for this task, written before the first round. Follow its approach unless it contradicts a success criterion; then return needs_decision with the conflict. Every edge_cases item is part of the contract: handle each one, and where scope allows test files, cover it with a test you add or run. Do the checks where scope allows, except that a check asking existing test files to pass is the controller\'s regression check when brief.regression_tests is present: leave it to the controller and say so in summary. When scope or a constraint forbids test files, add none and say so in summary. Report any item you could not handle in unresolved, starting with its id (for example "E3: ...").';
export const REVIEW_DESIGN='context.design is the lead\'s design, written before the first round. Each edge_cases item is part of the success criterion its ac names (or of the task when ac is absent). Check every item against the code you read. An item the change does not handle is a blocker: start the issue text with the item id in brackets (for example "[E3] ...") and list its criterion in blocking_criteria. Such a finding blocks on a re-review whatever its origin, because the design is part of the contract. Do not report a defect that only disagrees with the approach when the code still meets every item and criterion.';

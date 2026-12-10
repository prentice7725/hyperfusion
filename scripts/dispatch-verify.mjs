import path from 'node:path';
import {adapter} from './adapters/index.mjs';
import {read,hash} from './artifact.mjs';
import {implementDispatch,sameGrant,sameAssignment,assertImplementRound} from './review-plan.mjs';
import {assertVendor} from './vendor-policy.mjs';
import {consultExecutorOptions} from './executor-config.mjs';
import {briefStyle} from './worker-brief.mjs';

// 브리지는 dispatch 파일을 그대로 믿지 않는다. 컨트롤러가 쓴 brief와 상태에서 같은 요청을 다시 만들어 보고,
// 실행 파일, 인자, 프롬프트가 하나라도 다르면 일꾼을 띄우지 않는다. 그래서 파일이 바뀌었어도 권한이 넓어지지 않는다.

const canon=v=>JSON.stringify(v,(_,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.entries(x).sort(([a],[b])=>a<b?-1:1)):x);
// model_check(agy 모델 목록 확인)는 실행 시점의 관측이라 begin과 브리지 사이에 달라질 수 있다(목록 조회 시간 초과 등).
// 권한을 정하지 않으므로 비교에서 뺀다. 목록에 없는 모델은 브리지의 재프로브에서 다시 막힌다.
const shape=r=>{const {model_check,...cli}=r.cli??{};return {cli,prompt:r.prompt,stdin:r.stdin};};

function compare(label,expected,request) {
 const expectedShape=shape(expected),requestShape=shape(request);
 // Older Grok requests lack additive reporting metadata. Arguments and prompt
 // remain authoritative and are still compared; execution uses derived fields.
 if(request.executor==='grok')for(const key of ['model','model_family','reasoning_effort']){
  if(!Object.hasOwn(request.cli??{},key))delete expectedShape.cli[key];
 }
 const a=canon(expectedShape),b=canon(requestShape);
 if(a===b)return;
 const parts=['executable','args','prompt_file','extra_files'].filter(k=>canon(expected.cli?.[k])!==canon(request.cli?.[k]));
 if(canon(expected.prompt)!==canon(request.prompt))parts.push('prompt');
 throw Error(`DISPATCH_TAMPERED: ${label} differs from what the controller derives (${parts.join(', ')||'other fields'}); nothing was started`);
}

// 구현 라운드: brief-N.json(생성 후 불변)과 상태의 세션으로 요청을 다시 만든다.
export function verifyExecute(root,state,dir,request,lease) {
 assertVendor(state.configuration,state.owner);
 const n=state.iteration,owner=state.owner,a=adapter(owner);
 if(state.configuration?.review?.strategy==='lead-gated-adaptive'){
  if(!sameAssignment(read(path.join(dir,'assignment.json')),state.assignment))throw Error('ROLE_GATE: assignment differs from controller record');
  if(owner==='sol'||owner==='sonnet'||owner==='opus'){
   const grant=state.implement_grant;
   if(!grant||grant.round!==n||!sameGrant(read(path.join(dir,`implement-grant-${grant.revision}.json`)),{...grant,round:null}))throw Error('ROLE_GATE: active grant differs from controller record');
   assertImplementRound({...state,implement_grant:{...grant,round:null}},owner);
  }
 }
 // begin과 같은 규칙으로 만든다. coding_policy와 brief_style은 brief 파일이 아니라 작업 설정에서 온다.
 const brief={...read(path.join(dir,`brief-${n}.json`)),repo_root:root,round:n,coding_policy:state.configuration?.coding_policy,brief_style:briefStyle(state.configuration?.worker_brief,owner),lead_model:state.configuration?.lead_model,
  // 지시형 테이크오버 표시도 begin과 같이 상태 기록에서 온다.
  ...(state.implementation_selection?.source==='lead-directed'&&state.implementation_selection.round===n?{lead_directed:true}:{})};
 const planned=implementDispatch(state,owner);
 const expected=a.dispatch(brief,lease,{session:state.sessions?.[owner]??null,resume:!!request.cli?.resume,probe:a.probe(planned.options,{fresh:false}),promptFile:path.join(dir,`prompt-${n}.txt`),...planned});
 compare(`dispatch-${n}.json`,expected,request);
 return expected;
}

// 상담: 요청에 담긴 brief가 읽기 전용 상담인지 확인한 뒤, 그 brief로 인자를 다시 만들어 비교한다.
export function verifyConsult(root,state,dir,request,{id,member,executor}) {
 assertVendor(state.configuration,executor);
 let brief;
 // 지시문의 brief에는 lead_model이 빠져 있다. 리드 이름은 요청이 아니라 작업 기록에서 다시 넣는다.
 try{brief={...JSON.parse(request.prompt).brief,lead_model:state.configuration?.lead_model};}catch{throw Error('DISPATCH_TAMPERED: consult prompt is not a brief; nothing was started');}
 const c=brief?.consult;
 const execution=state.open_consult?.execution;
 if(execution?.revision===1&&(hash(request.prompt)!==execution.prompt_hashes?.[member]||canon(c?.work_manifest)!==canon(execution.manifests?.[member])))throw Error('DISPATCH_TAMPERED: read-only manifest/shared evidence changed; nothing was started');
 const ok=c&&c.id===id&&c.member===member&&brief.task_id===state.task_id&&brief.repo_root===root
  &&Array.isArray(brief.allowed_actions)&&brief.allowed_actions.length===1&&brief.allowed_actions[0]==='read'
  &&request.executor===executor&&request.kind==='consult';
 if(!ok)throw Error('DISPATCH_TAMPERED: consult request does not match the open consult or is not read-only; nothing was started');
 const a=adapter(executor);
 // 옵트인 리뷰 계획이 강도를 정하면 그 값이 설정 파일보다 우선이다. 검증도 같은 값을 다시 만든다.
 const planned=state.open_consult?.plan?.effort?.[executor];
 const options=consultExecutorOptions(state.configuration,executor,{reasoning_effort:state.open_consult?.adaptive?planned:undefined,mode:c?.mode});
 const expected=a.dispatch(brief,{token:'consult',owner:executor},{session:request.cli?.session_id??null,resume:false,probe:a.probe(options,{fresh:false}),
  promptFile:path.join(dir,`prompt-consult-${id}-${member}.txt`),options});
 compare(`consult-${id}-${member}.json`,expected,request);
 return expected;
}

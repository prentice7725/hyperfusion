// 일꾼 구현 지시문의 무게. 설정 worker_brief로 고르고, 없으면 지시문은 이전과 같다(standard).
// lean은 경계(하면 안 되는 일)와 계약(결과 형식, 수용 판정 방식)만 남기고, 일하는 방법을 정한 문장을 뺀다.
// 규칙형 지시는 약한 모델에는 도움이 되고 강한 모델에는 짐이 된다는 보고(Freehand, arXiv 2612.02442)를
// 우리 일꾼으로 재기 위한 실험 장치다. 기본값을 바꾸지 않으며, 효과는 benchmark.mjs compare-repeated로 짝지어 잰다.
import {MEMBER_PROFILES} from './model-registry.mjs';

export const BRIEF_STYLES=['standard','lean'];
const INVALID=`Invalid HyperFusion configuration: worker_brief must be ${BRIEF_STYLES.join(' or ')}, or an object mapping executor names to one of them`;

// 문자열이면 모든 일꾼에게, 객체면 적힌 일꾼에게만 적용한다. 적히지 않은 일꾼은 standard다.
export function validWorkerBrief(v) {
 if(v===undefined||BRIEF_STYLES.includes(v))return v;
 if(!v||typeof v!=='object'||Array.isArray(v)||!Object.keys(v).length)throw Error(INVALID);
 for(const [name,style] of Object.entries(v)){
  if(!Object.hasOwn(MEMBER_PROFILES,name))throw Error(`${INVALID} (unknown executor: ${name})`);
  if(!BRIEF_STYLES.includes(style))throw Error(INVALID);
 }
 return v;
}

export const briefStyle=(v,owner)=>(typeof v==='string'?v:v?.[owner])??'standard';

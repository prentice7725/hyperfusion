// 일꾼 한 번 실행의 기본 상한. 설정 executors.<이름>.timeout_ms가 있으면 그 값이 이긴다.
// 구현 라운드는 40분이다. L03 HF에서 Grok은 20분 동안 추론 15번과 도구 71번(테스트 300초, 출력 대기 180초 포함)을 쓰고도 끝내지 못했다.
// 리뷰·상담은 읽기 전용이라 20분 그대로 둔다.
export const ROUND_TIMEOUT_MS={implement:2400000,consult:1200000};
export const defaultTimeout=role=>role==='implement'?ROUND_TIMEOUT_MS.implement:ROUND_TIMEOUT_MS.consult;

// 리드가 라운드마다 정하는 구현 시간 제한(brief의 round_timeout_ms). 작업 크기는 리드가 가장 잘 안다:
// 한 줄 수정에 40분을 줄 이유가 없고, 큰 이식 작업은 40분으로 모자란다. 1분에서 2시간 사이만 받는다.
export const ROUND_TIMEOUT_LIMITS={min:60000,max:7200000};
export const validRoundTimeout=v=>v===undefined||(Number.isSafeInteger(v)&&v>=ROUND_TIMEOUT_LIMITS.min&&v<=ROUND_TIMEOUT_LIMITS.max);
// 구현 라운드의 시간 제한. brief 값이 있으면 그 값을 쓰되, 운영자가 설정에 적은 executors.<이름>.timeout_ms는 넘지 못한다
// (운영자 값은 상한으로 남는다). 둘 다 없으면 기본 40분이다. 작업 경과 시간 예산은 브리지가 따로 적용한다.
export const implementTimeout=(briefMs,configuredMs)=>briefMs===undefined?configuredMs??ROUND_TIMEOUT_MS.implement:configuredMs===undefined?briefMs:Math.min(briefMs,configuredMs);

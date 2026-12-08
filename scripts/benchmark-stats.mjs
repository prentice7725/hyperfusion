// 반복 비교의 통계. 모델을 부르지 않고, 같은 입력과 seed에는 같은 수를 낸다.
// 분석 단위는 과제(case)다. 같은 과제의 반복 실행은 과제 안에서 평균하고, 과제별 차이(candidate − current)를 표본으로 삼는다.
// 과제마다 난이도가 달라, 실행을 한데 섞은 비율은 과제 구성에 따라 달라지기 때문이다.
// - p값: 부호 뒤집기 순열 검정(양측). 과제가 EXACT_LIMIT개 이하면 모든 부호 조합을 세고, 넘으면 표본을 뽑는다.
// - 95% 구간: 2단계 부트스트랩(과제를 다시 뽑고, 과제 안에서 반복 실행을 다시 뽑는다)의 백분위 구간.
// 재지 못한 값이 하나라도 있는 과제는 채우지 않고 뺀 뒤 dropped에 센다.
export const EXACT_LIMIT=16;
const ITERATIONS=5000,SEED=20261208;

export function seededRandom(seed=SEED) {
 let state=seed>>>0;
 return ()=>{
  state=(state+0x6d2b79f5)>>>0;
  let t=state;
  t=Math.imul(t^(t>>>15),t|1);
  t^=t+Math.imul(t^(t>>>7),t|61);
  return ((t^(t>>>14))>>>0)/4294967296;
 };
}

const mean=values=>values.reduce((a,b)=>a+b,0)/values.length;
const round=value=>Math.round(value*1e6)/1e6;
const measured=values=>Array.isArray(values)&&values.length>0&&values.every(v=>typeof v==='number'&&Number.isFinite(v));

function signFlip(diffs,iterations,random) {
 const n=diffs.length,observed=Math.abs(mean(diffs));
 // 부동소수 합의 오차로 같은 값이 작게 나오지 않도록 여유를 둔다.
 const reaches=total=>Math.abs(total/n)>=observed-1e-12;
 if(n<=EXACT_LIMIT){
  let hits=0;const combos=2**n;
  for(let mask=0;mask<combos;mask++){
   let total=0;
   for(let i=0;i<n;i++)total+=(mask>>i)&1?-diffs[i]:diffs[i];
   if(reaches(total))hits++;
  }
  return {p_value:hits/combos,method:'sign_flip_exact'};
 }
 let hits=0;
 for(let it=0;it<iterations;it++){
  let total=0;
  for(let i=0;i<n;i++)total+=random()<0.5?-diffs[i]:diffs[i];
  if(reaches(total))hits++;
 }
 // 관측값 자신을 한 번 세어 p가 0이 되지 않게 한다.
 return {p_value:(hits+1)/(iterations+1),method:'sign_flip_monte_carlo'};
}

function bootstrap(units,iterations,random) {
 const pick=values=>values[Math.floor(random()*values.length)];
 const resampled=values=>{let acc=0;for(let k=0;k<values.length;k++)acc+=pick(values);return acc/values.length;};
 const estimates=[];
 for(let it=0;it<iterations;it++){
  let total=0;
  for(let u=0;u<units.length;u++){const unit=pick(units);total+=resampled(unit.candidate)-resampled(unit.current);}
  estimates.push(total/units.length);
 }
 estimates.sort((a,b)=>a-b);
 const at=q=>estimates[Math.min(estimates.length-1,Math.max(0,Math.floor(q*estimates.length)))];
 return [round(at(0.025)),round(at(0.975))];
}

// units: [{id, current:[값...], candidate:[값...]}]. 차이는 candidate − current다.
export function pairedDifference(units,{iterations=ITERATIONS,seed=SEED}={}) {
 const usable=units.filter(u=>measured(u.current)&&measured(u.candidate));
 const base={cases:usable.length,dropped:units.length-usable.length};
 const none={current_mean:null,candidate_mean:null,difference:null,ci95:null,p_value:null,smallest_attainable_p:null,method:null};
 if(!usable.length)return {...base,...none};
 const diffs=usable.map(u=>mean(u.candidate)-mean(u.current));
 const summary={current_mean:round(mean(usable.map(u=>mean(u.current)))),candidate_mean:round(mean(usable.map(u=>mean(u.candidate)))),difference:round(mean(diffs))};
 // 과제 하나로는 과제 사이의 흩어짐을 알 수 없다.
 if(usable.length<2)return {...base,...none,...summary};
 const random=seededRandom(seed),{p_value,method}=signFlip(diffs,iterations,random);
 return {...base,...summary,ci95:bootstrap(usable,iterations,random),p_value:round(p_value),
  // 과제 n개로 양측 검정이 낼 수 있는 가장 작은 p. 0.05보다 크면 어떤 결과도 유의하게 나올 수 없다.
  smallest_attainable_p:usable.length<=EXACT_LIMIT?round(2/2**usable.length):round(1/(iterations+1)),method};
}

// 두 비교군의 기록을 과제별로 묶어 지표마다 차이를 낸다. pick이 숫자가 아닌 값을 내면 그 과제는 빠진다.
export function comparePairedMetrics(current,candidate,metrics,options={}) {
 const out={};
 for(const [name,pick] of Object.entries(metrics)){
  const units=new Map();
  for(const [arm,rows] of [['current',current],['candidate',candidate]])for(const row of rows){
   if(!units.has(row.case_id))units.set(row.case_id,{id:row.case_id,current:[],candidate:[]});
   units.get(row.case_id)[arm].push(pick(row));
  }
  out[name]=pairedDifference([...units.values()],options);
 }
 return out;
}

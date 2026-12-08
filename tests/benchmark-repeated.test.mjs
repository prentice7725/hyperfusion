import test from 'node:test';
import assert from 'node:assert/strict';
import {CASES,compareRepeated} from '../scripts/benchmark.mjs';
import {EXACT_LIMIT,pairedDifference,seededRandom} from '../scripts/benchmark-stats.mjs';

const rows=(arm,tokens)=>Array.from({length:3},(_,n)=>CASES.map(c=>({case_id:c.case_id,success:true,initial_tree:'tree-'+c.case_id,fixture_id:'fixture-'+c.case_id,
 lead_usage:{lead_tokens:tokens,scope:'benchmark-window',by_model:{'claude-opus-5-5':{components:{input_tokens:tokens,output_tokens:0,cache_read_input_tokens:0,cache_creation_input_tokens:0}}}},
 claude_total_tokens:tokens,claude_usage:{opus:tokens,sonnet:0,haiku:0},wall_ms:100,provider_cost_usd:tokens/1000,wrong_closes:0,escaped_regressions:0,scope_violations:0,
 comparison:{arm,repetition:n+1,order:arm==='current'?1:2,implementation_ref:arm==='current'?'v0.26.0':'candidate-commit',protocol_digest:'a'.repeat(64),cli_versions:'pinned CLI inventory',cache_conditions:'cold',quota_timeouts:'none',human_help:'none'}}))).flat();

test('thirty paired repetitions retain failed costs and raw conditions without authorizing rollout',()=>{
 const a=rows('current',100),b=rows('candidate',50);b[0].success=false;
 const result=compareRepeated(a,b);
 assert.equal(result.status,'recorded-repeated-comparison');assert.equal(result.recorded_pairs,30);
 assert.equal(result.candidate.lead_weighted_per_success,1500/29);
 assert.equal(result.candidate.provider_cost_per_success,b.reduce((n,r)=>n+r.provider_cost_usd,0)/29);
 assert.equal(result.trials[0].candidate_conditions.human_help,'none');assert.equal(result.rollout,'not_authorized');
 assert.equal(result.p95_wall_ratio,1);
});

test('missing pairs, protocol changes, implementation drift and unknown usage suppress reduction claims',()=>{
 const a=rows('current',100),b=rows('candidate',50);
 for(const change of [r=>r.pop(),r=>r[0].comparison.protocol_digest='b'.repeat(64),r=>r[0].comparison.implementation_ref='other',r=>r[0].comparison.human_help='',r=>r[0].comparison.order=1,r=>r[0].lead_usage=null]){
  const candidate=structuredClone(b);change(candidate);
  const result=compareRepeated(a,candidate);
  assert.equal(result.status,'incomplete');assert.equal(result.lead_weighted_reduction,null);assert.equal(result.provider_cost_reduction,null);assert.equal(result.p95_wall_ratio,null);
 }
});

test('unknown provider costs, wall time and independent quality remain unknown',()=>{
 const b=rows('candidate',50);delete b[0].provider_cost_usd;delete b[1].wall_ms;delete b[2].wrong_closes;
 const result=compareRepeated(rows('current',100),b);
 assert.equal(result.candidate.provider_cost_per_success,null);assert.equal(result.provider_cost_reduction,null);
 assert.equal(result.candidate.p95_wall_ms,null);assert.equal(result.candidate.quality,null);
});

test('zero observed costs are complete evidence while fractional defect counts are not',()=>{
 const a=rows('current',100),b=rows('candidate',50);
 for(const r of [...a,...b])r.provider_cost_usd=0;
 assert.equal(compareRepeated(a,b).guardrails_complete,true);
 assert.equal(compareRepeated(a,b).provider_cost_reduction,null);
 b[0].wrong_closes=0.5;
 assert.equal(compareRepeated(a,b).candidate.quality,null);
 assert.equal(compareRepeated(a,b).guardrails_complete,false);
});

test('duplicates, unknown cases, wrong arms and invalid repetition counts are rejected',()=>{
 const a=rows('current',100),b=rows('candidate',50);
 assert.throws(()=>compareRepeated([...a,a[0]],b),/Duplicate/);
 const unknown=structuredClone(a);unknown[0].case_id='unknown';assert.throws(()=>compareRepeated(unknown,b),/Unknown/);
 assert.throws(()=>compareRepeated(b,a),/arm/);
 for(const repetitions of [0,1.5,11,NaN])assert.throws(()=>compareRepeated(a,b,null,{repetitions}),/repetitions/);
});

test('the repeated comparison pairs the arms case by case and reports a difference with its p value and interval',()=>{
 const a=rows('current',100),b=rows('candidate',50);
 // 한 과제의 후보 실행 하나가 실패하고, 다른 과제 하나는 토큰이 늘었다.
 b[0].success=false;
 for(const r of b.filter(r=>r.case_id===CASES[1].case_id))r.lead_usage.by_model['claude-opus-5-5'].components.input_tokens=130;
 const {statistics}=compareRepeated(a,b);
 assert.equal(statistics.success.cases,10);
 // 과제 하나만 1/3 낮다: 차이는 -1/30이고, 부호 조합 1024개 중 그만큼 큰 것은 전부다(다른 과제의 차이가 0이라 부호가 결과를 바꾸지 않는다).
 assert.equal(statistics.success.difference,-0.033333);
 assert.equal(statistics.success.p_value,1);
 // 아홉 과제는 -50, 한 과제는 +30: 평균 -42.
 assert.deepEqual([statistics.lead_weighted.current_mean,statistics.lead_weighted.candidate_mean,statistics.lead_weighted.difference],[100,58,-42]);
 assert.equal(statistics.lead_weighted.method,'sign_flip_exact');
 assert.ok(statistics.lead_weighted.p_value<0.05,String(statistics.lead_weighted.p_value));
 assert.ok(statistics.lead_weighted.ci95[0]<=-42&&statistics.lead_weighted.ci95[1]>=-42&&statistics.lead_weighted.ci95[1]<0);
 // 과제 10개: 2/2^10.
 assert.equal(statistics.lead_weighted.smallest_attainable_p,0.001953);
 assert.equal(statistics.wall_ms.difference,0);assert.equal(statistics.wall_ms.p_value,1);
 assert.equal(compareRepeated(a,b).rollout,'not_authorized');
});

test('statistics drop a case with an unmeasured value and stay silent when the comparison is incomplete',()=>{
 const a=rows('current',100),b=rows('candidate',50);
 delete b[0].wall_ms;
 const measured=compareRepeated(a,b).statistics;
 assert.deepEqual([measured.wall_ms.cases,measured.wall_ms.dropped],[9,1]);
 assert.deepEqual([measured.provider_cost_usd.cases,measured.provider_cost_usd.dropped],[10,0]);
 const broken=structuredClone(b);broken[0].comparison.order=1;
 assert.equal(compareRepeated(a,broken).statistics,null);
});

test('paired differences are reproducible, exact for few cases and sampled for many',()=>{
 const r1=seededRandom(3),r2=seededRandom(3);
 assert.deepEqual([r1(),r1()],[r2(),r2()]);
 const unit=(id,current,candidate)=>({id,current,candidate});
 // 세 과제가 모두 +1: |평균|>=1인 부호 조합은 8개 중 2개다.
 const three=pairedDifference([unit('a',[0],[1]),unit('b',[0],[1]),unit('c',[0],[1])]);
 assert.deepEqual([three.difference,three.p_value,three.smallest_attainable_p,three.method],[1,0.25,0.25,'sign_flip_exact']);
 assert.deepEqual(three.ci95,[1,1]);
 // 반복은 과제 안에서 평균한다: (3-1)=2, (1-1)=0.
 assert.equal(pairedDifference([unit('a',[0,2],[2,4]),unit('b',[1,1],[0,2])]).difference,1);
 const one=pairedDifference([unit('a',[1],[2])]);
 assert.deepEqual([one.cases,one.difference,one.p_value,one.ci95],[1,1,null,null]);
 const none=pairedDifference([unit('a',[null],[2]),unit('b',[1],[])]);
 assert.deepEqual([none.cases,none.dropped,none.difference],[0,2,null]);
 const many=pairedDifference(Array.from({length:EXACT_LIMIT+4},(_,i)=>unit('c'+i,[0],[1+i%3])),{iterations:500});
 assert.equal(many.method,'sign_flip_monte_carlo');
 assert.ok(many.p_value>0&&many.p_value<0.02&&many.ci95[0]>0);
 assert.deepEqual(pairedDifference([unit('a',[0],[1]),unit('b',[2],[5])]),pairedDifference([unit('a',[0],[1]),unit('b',[2],[5])]));
});

test('one implementation ref with differing variants is a complete comparison; same ref without them is not',()=>{
 const sameRef=(arm,variant)=>{const r=rows(arm,arm==='current'?100:50);for(const x of r){x.comparison.implementation_ref='bd40ab0';if(variant!==undefined)x.comparison.variant=variant;}return r;};
 const ok=compareRepeated(sameRef('current','worker_brief=standard'),sameRef('candidate','worker_brief=lean'));
 assert.equal(ok.status,'recorded-repeated-comparison');assert.notEqual(ok.statistics,null);
 assert.equal(ok.trials[0].candidate_conditions.variant,'worker_brief=lean');
 for(const [a,b] of [[undefined,undefined],['lean',undefined],['lean','lean'],['','lean']]){
  const result=compareRepeated(sameRef('current',a),sameRef('candidate',b));
  assert.equal(result.status,'incomplete');assert.equal(result.statistics,null);
  assert.ok(result.gaps.some(g=>g.includes('differ in implementation ref or variant')));
 }
 // 반복 사이에 variant가 바뀌면 같은 ref라도 비교를 내지 않는다.
 const drift=sameRef('candidate','worker_brief=lean');drift[0].comparison.variant='worker_brief=other';
 assert.ok(compareRepeated(sameRef('current','worker_brief=standard'),drift).gaps.includes('candidate: variant changed between repetitions'));
 // 다른 ref에서는 variant가 없어도 된다(기존 비교).
 assert.equal(compareRepeated(rows('current',100),rows('candidate',50)).status,'recorded-repeated-comparison');
});

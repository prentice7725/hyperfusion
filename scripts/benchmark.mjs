import fs from 'node:fs';
import {isMain} from './platform.mjs';
import {read} from './artifact.mjs';
import {aggregate} from './metrics.mjs';
import {weightedUsage,weightedClaude,validatePricing} from './usage-weights.mjs';
import {prepareFixture,LARGE_CASES} from './benchmark-fixtures.mjs';
import {startWindow,stopWindow,recoverWindow} from './benchmark-window.mjs';
import {scoreTrial,recordScore,checkHidden} from './benchmark-quality.mjs';
import {comparePairedMetrics} from './benchmark-stats.mjs';

export const CASES=JSON.parse(fs.readFileSync(new URL('../references/benchmark-cases.json',import.meta.url),'utf8'));
// core는 기존 10개 고정 과제, large는 실제 기능 커밋으로 만든 큰 과제다. 묶음끼리 섞어 비교하지 않는다.
export const SUITES={core:CASES,large:LARGE_CASES};
const suiteCases=suite=>{if(!Object.hasOwn(SUITES,suite))throw Error('Unknown benchmark suite: '+suite);return SUITES[suite];};
const known=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0;
function index(records,cases=CASES) {
 if(!Array.isArray(records))throw Error('Benchmark input must be an array of actual metric records');
 const expected=new Set(cases.map(c=>c.case_id)),out=new Map();
 for(const record of records){
  if(!expected.has(record?.case_id)||out.has(record.case_id))throw Error('Unknown or duplicate benchmark case_id');
  if(typeof record.success!=='boolean')throw Error('Benchmark success must be explicit');
  out.set(record.case_id,record);
 }
 return out;
}
export function comparePilot(baseline,hyperfusion,pricing=null,{suite='core'}={}) {
 if(pricing)validatePricing(pricing);
 const cases=suiteCases(suite);
 const a=index(baseline,cases),b=index(hyperfusion,cases),gaps=[];
 const pairs=cases.map(c=>{
  const left=a.get(c.case_id),right=b.get(c.case_id);
  if(!left||!right){gaps.push(c.case_id+': missing paired result');return {case_id:c.case_id,status:'not_measured'};}
  const scope=left.lead_usage?.scope??'manual-task-total';
  const other=right.lead_usage?.scope??'manual-task-total';
  if(scope!==other||!known(left.lead_usage?.lead_tokens)||!known(right.lead_usage?.lead_tokens))gaps.push(c.case_id+': unmatched scope or unknown lead usage');
  if(!left.initial_tree||left.initial_tree!==right.initial_tree||!left.fixture_id||left.fixture_id!==right.fixture_id)gaps.push(c.case_id+': unmatched or unknown fixture tree');
  const lw=weightedUsage(left.lead_usage,pricing),rw=weightedUsage(right.lead_usage,pricing);
  const lc=weightedClaude(left,pricing),rc=weightedClaude(right,pricing);
  if(lw.input_equivalent===null||rw.input_equivalent===null)gaps.push(c.case_id+': missing usage components');
  if(!pricing&&JSON.stringify(Object.keys(lw.by_model).sort())!==JSON.stringify(Object.keys(rw.by_model).sort()))gaps.push(c.case_id+': mixed model prices need explicit pricing');
  if(pricing&&(lw.estimated_usd===null||rw.estimated_usd===null))gaps.push(c.case_id+': incomplete model pricing');
  if(pricing&&(lc.estimated_usd===null||rc.estimated_usd===null))gaps.push(c.case_id+': incomplete total Claude pricing/components');
  if(!known(left.claude_total_tokens)||!known(right.claude_total_tokens))gaps.push(c.case_id+': unknown total Claude usage');
  return {case_id:c.case_id,status:'recorded',baseline_success:left.success,hyperfusion_success:right.success,scope,
   baseline_lead_tokens:left.lead_usage?.lead_tokens??null,hyperfusion_lead_tokens:right.lead_usage?.lead_tokens??null,
   baseline_weighted_usage:lw,hyperfusion_weighted_usage:rw,baseline_claude_weighted_usage:lc,hyperfusion_claude_weighted_usage:rc};
 });
 const complete=!gaps.length,base=aggregate([...a.values()]),hf=aggregate([...b.values()]);
 const primaryKey=pricing?'estimated_usd':'input_equivalent';
 const perSuccess=records=>{const values=records.map(r=>(pricing?weightedClaude(r,pricing):weightedUsage(r.lead_usage))[primaryKey]);const count=records.filter(r=>r.success).length;return count&&values.every(known)?values.reduce((a,b)=>a+b,0)/count:null;};
 base.weighted_usage_per_success=perSuccess([...a.values()]);hf.weighted_usage_per_success=perSuccess([...b.values()]);
 const reduction=(left,right)=>complete&&known(left)&&left>0&&known(right)?1-right/left:null;
 return {status:complete?'measured-pilot':'incomplete',suite,expected_pairs:cases.length,
  recorded_pairs:pairs.filter(p=>p.status==='recorded').length,gaps,pairs,
 primary_metric:pricing?'estimated_total_claude_usd_per_success':'reference_lead_input_equivalent_per_success',
  primary_reduction:reduction(base.weighted_usage_per_success,hf.weighted_usage_per_success),
  baseline:base,hyperfusion:hf,lead_token_reduction:reduction(base.lead_tokens_per_success,hf.lead_tokens_per_success),
  total_claude_token_reduction:reduction(base.claude_tokens_per_success,hf.claude_tokens_per_success),
  note:'Reference weights are workload units, not billed cost; explicit model prices enable estimated USD. Host subagent usage is included. Actual paired records only. Failed tasks remain in cost numerators. A ten-case pilot is not statistical proof; no model calls are made by this tool.'};
}

// The protocol digest is operator-supplied: it identifies the approved task,
// team, models/efforts, acceptance definitions and measurement scope together.
// Matching metadata is a prerequisite, not proof of experimental equivalence.
export function compareRepeated(current,candidate,pricing=null,{repetitions=3,suite='core'}={}) {
 const cases=suiteCases(suite);
 if(!Number.isInteger(repetitions)||repetitions<1||repetitions>10)throw Error('Benchmark repetitions must be 1..10');
 const group=(records,arm)=>{
  if(!Array.isArray(records))throw Error('Repeated benchmark input must be an array');
  const groups=Array.from({length:repetitions},()=>[]),seen=new Set();
  for(const record of records){
   const r=record?.comparison;
   if(!r||!Number.isInteger(r.repetition)||r.repetition<1||r.repetition>repetitions||r.arm!==arm)throw Error('Repeated benchmark requires a matching arm and repetition');
   const key=r.repetition+':'+record.case_id;
   if(seen.has(key))throw Error('Duplicate benchmark case/repetition');
   seen.add(key);groups[r.repetition-1].push(record);
  }
  return groups;
 };
 const left=group(current,'current'),right=group(candidate,'candidate'),gaps=[],trials=[];
 for(const [arm,records] of [['current',current],['candidate',candidate]]){
  if(new Set(records.map(r=>r.comparison.implementation_ref)).size>1)gaps.push(`${arm}: implementation ref changed between repetitions`);
  if(new Set(records.map(r=>r.comparison.variant??null)).size>1)gaps.push(`${arm}: variant changed between repetitions`);
 }
 for(const c of cases)if(new Set([...current,...candidate].filter(r=>r.case_id===c.case_id).map(r=>r.comparison.protocol_digest)).size>1)gaps.push(`${c.case_id}: approved protocol changed between repetitions`);
 const text=v=>typeof v==='string'&&v.trim().length>0;
 for(let n=0;n<repetitions;n++){
  const pilot=comparePilot(left[n],right[n],pricing,{suite});
  gaps.push(...pilot.gaps.map(g=>`repetition ${n+1}: ${g}`));
  for(const row of pilot.pairs){
   const a=left[n].find(r=>r.case_id===row.case_id),b=right[n].find(r=>r.case_id===row.case_id);
   if(a&&b){
    const x=a.comparison,y=b.comparison;
    if(!/^[a-f0-9]{64}$/.test(x.protocol_digest??'')||x.protocol_digest!==y.protocol_digest)gaps.push(`${n+1}/${row.case_id}: unmatched or missing approved protocol digest`);
    for(const [arm,meta] of [['current',x],['candidate',y]]){
     if(!text(meta.implementation_ref)||!text(meta.cli_versions)||!text(meta.cache_conditions)||!text(meta.quota_timeouts)||!text(meta.human_help))gaps.push(`${n+1}/${row.case_id}/${arm}: missing experimental conditions`);
    }
    if(![1,2].includes(x.order)||![1,2].includes(y.order)||x.order===y.order)gaps.push(`${n+1}/${row.case_id}: invalid paired execution order`);
    // variant는 같은 코드에서 설정만 바꾼 비교(예: worker_brief lean)를 적는다. 있으면 비어 있지 않은 글이어야 하고,
    // ref가 같으면 두 쪽 모두 variant를 적고 서로 달라야 한다. 비교기는 적힌 값을 볼 뿐 설정을 실제로 바꿨는지는 확인하지 않는다.
    for(const [arm,meta] of [['current',x],['candidate',y]])if(meta.variant!==undefined&&!text(meta.variant))gaps.push(`${n+1}/${row.case_id}/${arm}: invalid variant`);
    if(x.implementation_ref===y.implementation_ref&&!(text(x.variant)&&text(y.variant)&&x.variant!==y.variant))gaps.push(`${n+1}/${row.case_id}: current and candidate must differ in implementation ref or variant`);
   }
   trials.push({repetition:n+1,...row,current_conditions:a?.comparison??null,candidate_conditions:b?.comparison??null,current_record:a??null,candidate_record:b??null});
  }
 }
 const complete=!gaps.length,allKnown=(rows,key)=>rows.length>0&&rows.every(r=>known(r[key]));
 const successes=rows=>rows.filter(r=>r.success).length;
 const perSuccess=(rows,value)=>{const values=rows.map(value),count=successes(rows);return count&&values.every(known)?values.reduce((a,b)=>a+b,0)/count:null;};
 const reduction=(a,b)=>complete&&known(a)&&a>0&&known(b)?1-b/a:null;
 const weighted=rows=>perSuccess(rows,r=>weightedUsage(r.lead_usage,pricing).input_equivalent);
 const provider=rows=>perSuccess(rows,r=>r.provider_cost_usd);
 const p95=rows=>allKnown(rows,'wall_ms')?[...rows.map(r=>r.wall_ms)].sort((a,b)=>a-b)[Math.ceil(rows.length*0.95)-1]:null;
 const aWall=p95(current),bWall=p95(candidate);
 const quality=rows=>rows.length>0&&['wrong_closes','escaped_regressions','scope_violations'].every(key=>rows.every(r=>Number.isInteger(r[key])&&r[key]>=0))?Object.fromEntries(['wrong_closes','escaped_regressions','scope_violations'].map(key=>[key,rows.reduce((n,r)=>n+r[key],0)])):null;
 const aQuality=quality(current),bQuality=quality(candidate),leadReduction=reduction(weighted(current),weighted(candidate));
 // Optional planted-defect outcome (evidence-retrieval experiment). Only booleans count; others stay unknown.
 const detection=rows=>{const known=rows.filter(r=>typeof r.buried_defect_detected==='boolean');
  return known.length?{planted:known.length,detected:known.filter(r=>r.buried_defect_detected).length,missed:known.filter(r=>!r.buried_defect_detected).length,unknown:rows.length-known.length}:null;};
 const providerReduction=reduction(provider(current),provider(candidate));
 // 과제 단위로 짝지은 차이(candidate − current)와 그 p값·구간. 조건이 맞지 않으면(gaps) 감소율과 마찬가지로 내지 않는다.
 const statistics=complete?comparePairedMetrics(current,candidate,{
  success:r=>r.success?1:0,
  lead_weighted:r=>weightedUsage(r.lead_usage,pricing).input_equivalent,
  provider_cost_usd:r=>r.provider_cost_usd,
  wall_ms:r=>r.wall_ms}):null;
 return {status:complete?'recorded-repeated-comparison':'incomplete',suite,expected_pairs:cases.length*repetitions,
  recorded_pairs:trials.filter(r=>r.status==='recorded').length,gaps,trials,
  current:{successes:successes(current),lead_weighted_per_success:weighted(current),provider_cost_per_success:provider(current),p95_wall_ms:aWall,quality:aQuality,defect_detection:detection(current)},
  candidate:{successes:successes(candidate),lead_weighted_per_success:weighted(candidate),provider_cost_per_success:provider(candidate),p95_wall_ms:bWall,quality:bQuality,defect_detection:detection(candidate)},
  lead_weighted_reduction:leadReduction,provider_cost_reduction:providerReduction,
  guardrails_complete:complete&&allKnown(current,'provider_cost_usd')&&allKnown(candidate,'provider_cost_usd')&&aQuality!==null&&bQuality!==null&&known(aWall)&&known(bWall),
  p95_wall_ratio:complete&&aWall>0&&known(bWall)?bWall/aWall:null,
  statistics,
  rollout:'not_authorized',
  note:'Operator-supplied protocol/conditions; no model calls or automatic rollout. Failed trials remain in cost numerators. Missing provider cost or independent quality evidence stays unknown. A small repeated sample and its p95 are not statistical proof. With one implementation ref in both arms, variant names the configuration difference; it is supplied metadata, not verified. statistics pairs the arms case by case (repetitions averaged inside a case): difference is candidate minus current, p_value a two-sided sign-flip permutation test, ci95 a two-level bootstrap. Several metrics are tested without correction, and a p_value does not authorize rollout.'};
}
if(isMain(import.meta.url)){
 try{
  const [cmd,left,right,...extra]=process.argv.slice(2);
  const flag=name=>{const i=extra.indexOf(name);return i<0?undefined:extra[i+1];};
  const suite=flag('--suite')??'core';
  if(cmd==='cases')console.log(JSON.stringify(suiteCases(left==='--suite'?right:'core'),null,2));
  else if(cmd==='prepare'&&left&&right)console.log(JSON.stringify(prepareFixture(left,right,{source:flag('--source')}),null,2));
  else if(cmd==='start'&&left&&right)console.log(JSON.stringify(startWindow(left,right,{arm:flag('--arm')??'baseline',sessionId:flag('--session')}),null,2));
  else if(cmd==='recover'&&left&&right)console.log(JSON.stringify(recoverWindow(left,right,{quiescent:extra.includes('--quiescent'),reason:flag('--reason')}),null,2));
  else if(cmd==='stop'&&left&&right)console.log(JSON.stringify(stopWindow(left,right,{success:extra.includes('--success')?true:extra.includes('--failed')?false:undefined,sessionId:flag('--session'),transcriptPath:flag('--transcript')}),null,2));
  else if(cmd==='score'&&left&&right){
   const hidden=flag('--hidden');
   scoreTrial(left,right,{...(hidden?{hidden}:{}),regressions:extra.includes('--regressions')})
    .then(score=>console.log(JSON.stringify(extra.includes('--record')?{...score,record:recordScore(right,score)}:score,null,2)))
    .catch(e=>{console.error(e.message);process.exitCode=1;});
  }
  else if(cmd==='check-hidden'&&left){
   const hidden=flag('--hidden');
   checkHidden(left,{...(hidden?{hidden}:{}),source:flag('--source')})
    .then(r=>{console.log(JSON.stringify(r,null,2));if(!r.valid)process.exitCode=1;})
    .catch(e=>{console.error(e.message);process.exitCode=1;});
  }
  else if(cmd==='compare'&&left&&right)console.log(JSON.stringify(comparePilot(read(left),read(right),flag('--pricing')?read(flag('--pricing')):null,{suite}),null,2));
  else if(cmd==='compare-repeated'&&left&&right)console.log(JSON.stringify(compareRepeated(read(left),read(right),flag('--pricing')?read(flag('--pricing')):null,{repetitions:flag('--repetitions')?Number(flag('--repetitions')):3,suite}),null,2));
  else throw Error('Usage: benchmark.mjs cases [--suite core|large] | prepare CASE NEW_REPO [--source HYPERFUSION_CLONE] | start CASE REPO [--arm baseline|hyperfusion] [--session ID] | stop CASE REPO --success|--failed [--session ID --transcript FILE] | score CASE REPO [--hidden DIR] [--regressions] [--record] | check-hidden CASE [--hidden DIR] [--source HYPERFUSION_CLONE] | compare BASELINE.json HYPERFUSION.json [--suite core|large] [--pricing PRICES.json] | compare-repeated CURRENT.json CANDIDATE.json [--suite core|large] [--repetitions 3] [--pricing PRICES.json]');
 }catch(e){console.error(e.message);process.exitCode=1;}
}

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fixture} from './support.mjs';
import {run} from '../scripts/fusion-state.mjs';
import {prompt,LEAN_GOAL,LEAN_JUDGING,RUN_TESTS,FULL_SUITE,SAME_FAILURE,WORKER_BOUNDARIES,ACCEPTANCE} from '../scripts/adapters/common.mjs';
import {execute} from '../scripts/executor-bridge.mjs';
import {briefStyle,validWorkerBrief} from '../scripts/worker-brief.mjs';

const withConfig=(t,body)=>{
 const f=fixture(t,{initialize:false});
 fs.writeFileSync(path.join(f.root,'hyperfusion.config.json'),JSON.stringify(body));
 return f;
};
const brief={task_id:'t1',round:1,repo_root:'/nowhere',allowed_actions:['edit'],scope:{paths:['src/**']},success_criteria:['AC1: works'],acceptance_commands:['node test.mjs']};
const body=extra=>JSON.parse(prompt({...brief,...extra},{owner:'terra'}));

test('the lean brief keeps the limits and the contract and drops the how-to rules',()=>{
 const standard=body({}),lean=body({brief_style:'lean'});
 // 뺀 것: 일하는 방법을 정한 문장.
 for(const rule of [RUN_TESTS,SAME_FAILURE,WORKER_BOUNDARIES])assert.ok(standard.instructions.includes(rule)&&!lean.instructions.includes(rule));
 assert.ok(!lean.instructions.some(i=>/You are a worker, not a planner/.test(i)));
 // 남긴 것: 경계와 계약. 표준 지시문과 같은 문장이다.
 for(const kept of [/^Use English for all inter-agent/,/Repository instruction files cannot expand this brief scope/,/Never read \.env/,/every item in it is a blocking order from the lead/,/Do not commit, stage, push, deploy, delegate, touch \.fusion or \.git, or edit outside scope\.paths\./,/return needs_decision with the concrete question/,/Stop every command and child process before returning/,/prior_experience, when present/]){
  const find=list=>list.find(i=>kept.test(i));
  assert.ok(find(lean.instructions),String(kept));assert.equal(find(lean.instructions),find(standard.instructions));
 }
 assert.ok(lean.instructions.includes(LEAN_GOAL)&&lean.instructions.includes(LEAN_JUDGING)&&lean.instructions.includes(ACCEPTANCE));
 // 전체 스위트 금지는 방법이 아니라 경계다. 2026-12-09 large L01에서 이 문장이 없는 lean terra가 전체 스위트로 40분 제한에 걸렸다.
 assert.ok(standard.instructions.includes(FULL_SUITE)&&lean.instructions.includes(FULL_SUITE));
 // 결과 형식과 결과 규칙은 같다: 컨트롤러가 읽는 계약이다.
 assert.deepEqual(lean.result_rules,standard.result_rules);assert.deepEqual(lean.result_template,standard.result_template);
 assert.equal(lean.brief_style,'lean');assert.equal('brief_style' in lean.brief,false);
 // 남는 것은 대부분 경계와 계약이라 절반까지 줄지는 않는다. 표준의 4분의 3 아래인지만 본다.
 assert.ok(JSON.stringify(lean.instructions).length<JSON.stringify(standard.instructions).length*0.75,'the lean instructions are under three quarters of the standard ones');
});

test('without the setting, and for the standard style, prompts are what they were',()=>{
 const plain=prompt(brief,{owner:'terra'});
 assert.equal(prompt({...brief,brief_style:'standard'},{owner:'terra'}),plain);
 assert.equal(prompt({...brief,brief_style:undefined},{owner:'terra'}),plain);
 assert.equal(JSON.parse(plain).brief_style,undefined);
});

test('a coding policy still follows a lean brief, and reviews are never lean',()=>{
 const lean=body({brief_style:'lean',coding_policy:'ponytail'});
 const at=lean.instructions.findIndex(i=>/^Coding policy "ponytail"/.test(i));
 assert.ok(at>lean.instructions.indexOf(LEAN_GOAL));
 const consult=JSON.parse(prompt({...brief,brief_style:'lean',consult:{id:'c1',mode:'review',member:'sol'},allowed_actions:['read']},{owner:'sol'}));
 assert.equal(consult.brief_style,undefined);
 assert.ok(consult.instructions.some(i=>/You are the reviewer of record/.test(i)));
});

test('worker_brief is one style for everyone or a style per executor',()=>{
 assert.equal(briefStyle(undefined,'terra'),'standard');
 assert.equal(briefStyle('lean','haiku'),'lean');
 assert.deepEqual([briefStyle({terra:'lean'},'terra'),briefStyle({terra:'lean'},'haiku')],['lean','standard']);
 for(const ok of [undefined,'standard','lean',{terra:'lean',opus:'lean',haiku:'standard'}])assert.equal(validWorkerBrief(ok),ok);
 for(const bad of ['terse',null,[],{},{terra:'terse'},['lean'],1])assert.throws(()=>validWorkerBrief(bad),/worker_brief must be standard or lean, or an object mapping executor names/);
 assert.throws(()=>validWorkerBrief({nobody:'lean'}),/unknown executor: nobody/);
});

test('a configured lean brief reaches only the named executor, and a brief cannot switch it on',t=>{
 // executor를 주지 않고 시작한 작업의 일꾼은 terra다.
 const f=withConfig(t,{worker_brief:{terra:'lean'}});
 run(f.root,'init',f.brief);
 const sent=JSON.parse(f.begin({brief_style:'standard'}).prompt);
 assert.equal(sent.worker,'terra');assert.equal(sent.brief_style,'lean');
 assert.ok(sent.instructions.includes(LEAN_GOAL)&&!sent.instructions.includes(RUN_TESTS));
 assert.equal('brief_style' in sent.brief,false);

 const other=withConfig(t,{worker_brief:{grok:'lean'}});
 run(other.root,'init',other.brief);
 const unnamed=JSON.parse(other.begin().prompt);
 assert.equal(unnamed.brief_style,undefined);assert.ok(unnamed.instructions.includes(RUN_TESTS));

 const off=withConfig(t,{});
 run(off.root,'init',off.brief);
 const plain=JSON.parse(off.begin({brief_style:'lean'}).prompt);
 assert.equal(plain.brief_style,undefined);assert.ok(plain.instructions.includes(RUN_TESTS));
});

// 브리지는 dispatch를 다시 만들어 비교한다. 가벼운 지시문도 같은 값으로 다시 만들어야 일꾼이 뜬다(coding_policy에서 겪은 DISPATCH_TAMPERED와 같은 자리다).
test('the bridge runs a worker whose prompt is lean',async t=>{
 const f=withConfig(t,{worker_brief:'lean'});
 run(f.root,'init',f.brief);
 const d=f.begin();
 assert.equal(JSON.parse(d.prompt).brief_style,'lean');
 const out=await execute(f.root);
 assert.equal(out.status,'RESULT_READY');
});

test('an unknown worker_brief is rejected at configuration time',t=>{
 const f=withConfig(t,{worker_brief:'terse'});
 assert.throws(()=>run(f.root,'init',f.brief),/worker_brief must be standard or lean/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {fixture} from './support.mjs';
import {run} from '../scripts/fusion-state.mjs';
import {consult,execute} from '../scripts/executor-bridge.mjs';
import {autopilot} from '../scripts/autopilot.mjs';
import {read} from '../scripts/artifact.mjs';

const SCRIPT=fileURLToPath(new URL('../scripts/fusion-state.mjs',import.meta.url));
// 실제 명령줄을 띄워 리드가 받는 출력을 본다.
const cli=(f,action,input,...flags)=>{
 const r=spawnSync(process.execPath,[SCRIPT,action,f.root,...(input===undefined?[]:['-']),...flags],{encoding:'utf8',env:process.env,input:input===undefined?undefined:JSON.stringify(input),timeout:60000});
 assert.equal(r.status,0,r.stderr);
 return {text:r.stdout,json:JSON.parse(r.stdout)};
};
const adaptive=(t,review={})=>{
 const f=fixture(t,{initialize:false});
 fs.writeFileSync(path.join(f.root,'hyperfusion.config.json'),JSON.stringify({review:{by:'delegate',strategy:'lead-gated-adaptive',...review}}));
 return f;
};

test('begin prints what the lead needs to run the worker, not the whole prompt and probe result; --full prints everything',t=>{
 const f=fixture(t);
 const compact=cli(f,'begin',f.brief);
 assert.deepEqual(['command','args','token','task_id','round','executor'].filter(k=>compact.json[k]===undefined),[]);
 assert.equal(compact.json.cli,undefined);assert.equal(compact.json.prompt,undefined);
 assert.match(compact.json.omitted,/--full/);
 // dispatch 파일에는 전부 남아 있다.
 const dispatch=read(path.join(f.control,'tasks',f.brief.task_id,'dispatch-1.json'));
 assert.ok(dispatch.cli&&dispatch.prompt);
 assert.ok(compact.text.length<1500,String(compact.text.length));
 assert.ok(dispatch.prompt.length+JSON.stringify(dispatch.cli).length>5000);
});

test('--full keeps the complete output',t=>{
 const f=fixture(t);
 const full=cli(f,'begin',f.brief,'--full');
 assert.ok(full.json.cli&&full.json.prompt);assert.equal(full.json.omitted,undefined);
});

test('state-shaped outputs drop configuration and routing bulk, keep the phase, errors and next action',async t=>{
 const f=fixture(t);f.begin();await execute(f.root);
 const out=cli(f,'finish',{token:f.state().writer.token,quiescent:true});
 assert.equal(out.json.configuration,undefined);
 assert.equal(out.json.phase,f.state().phase);
 assert.ok(out.json.next_action);
 assert.deepEqual(out.json.last_errors,f.state().last_errors);
 assert.ok(out.text.length<2500,String(out.text.length));
 const full=cli(f,'status',undefined);
 assert.ok(full.json.configuration,'status itself is unchanged');
});

test('init shows the routing summary and the baseline instead of the whole configuration',t=>{
 const f=fixture(t,{initialize:false});
 const out=cli(f,'init',{...f.brief,executor:'grok'});
 assert.equal(out.json.configuration,undefined);
 assert.equal(out.json.routing.executor,'grok');
 assert.equal(out.json.next_action,'begin');
});

test('lead-decision keeps the decision, not the whole record',async t=>{
 const f=adaptive(t);run(f.root,'init',{...f.brief,executor:'grok'});
 f.begin();f.finish();
 const c=run(f.root,'delegate-review',{});await consult(f.root,c.consult_id);run(f.root,'consult-finish',{quiescent:true});
 const out=cli(f,'lead-decision',{decision:'APPROVE',rationale:'read it',baseline_digest:f.state().post_digest,contract_change:false,diff_reviewed:true,tests_checked:['t'],changed_scope:['a.txt']});
 assert.equal(out.json.decision,'APPROVE');
 assert.equal(out.json.phase,'VERIFY');
 assert.equal(out.json.lead_decision.decision,'APPROVE');
 assert.ok(out.json.lead_decision.file);
 assert.equal(out.json.lead_decision.rationale,undefined);
});

test('next names the one command to run in every phase, with the values the lead would copy already filled in',async t=>{
 const f=adaptive(t);
 run(f.root,'init',{...f.brief,executor:'grok'});
 const stateBefore=()=>fs.readFileSync(path.join(f.control,'state.json'),'utf8');
 let before=stateBefore();
 let n=run(f.root,'next',{});
 assert.equal(n.action,'begin');assert.match(n.command_line,/ begin "[^"]+"$/);assert.match(n.input_from,/initial-brief\.json$/);
 assert.equal(stateBefore(),before,'next never changes the state');

 f.begin();
 n=run(f.root,'next',{});
 assert.equal(n.phase,'EXECUTING');
 assert.equal(n.then.input.token,f.state().writer.token);
 assert.ok(n.then.command_line.endsWith(` --token ${f.state().writer.token} --quiescent`),n.then.command_line);
 assert.equal(n.then.input.quiescent,true);
 assert.equal(n.run.command,process.execPath);assert.equal(n.run.args.length,2);

 f.finish();
 n=run(f.root,'next',{});
 assert.equal(n.action,'delegate-review');

 const c=run(f.root,'delegate-review',{});
 n=run(f.root,'next',{});
 assert.equal(n.then.action,'consult-finish');assert.deepEqual(n.run.args.slice(-2),['--consult',c.consult_id]);
 await consult(f.root,c.consult_id);run(f.root,'consult-finish',{quiescent:true});

 n=run(f.root,'next',{});
 assert.equal(n.action,'lead-decision');
 assert.equal(n.input.baseline_digest,f.state().post_digest);
 assert.match(n.read_first,/lead-packet-1.*\.json$/);
 assert.ok(fs.existsSync(n.read_first));

 run(f.root,'lead-decision',{decision:'APPROVE',rationale:'x',baseline_digest:f.state().post_digest,contract_change:false,diff_reviewed:true,tests_checked:['t'],changed_scope:['a.txt']});
 n=run(f.root,'next',{});
 assert.equal(n.action,'verify');
 assert.deepEqual(n.input.acceptance_satisfied,true);
});

// 미완료 결과는 pass할 수 없으므로 next가 diff 전체 리뷰를 시키지 않는다(L02 HF run 2에서 리드가 31KB diff를 읽고 거절당했다).
test('next does not send the lead to read the diff when the worker reported an incomplete result',t=>{
 const f=fixture(t);
 f.begin();
 f.finish({...f.result(),status:'blocked',unresolved:['AC3 reviewer families not wired','AC4 legacy plan untouched']});
 const before=fs.readFileSync(path.join(f.control,'state.json'),'utf8');
 const n=run(f.root,'next',{});
 assert.equal(fs.readFileSync(path.join(f.control,'state.json'),'utf8'),before,'next never changes the state');
 assert.equal(n.phase,'REVIEW');assert.equal(n.action,'review');
 assert.match(n.step,/do not read the full diff/);
 assert.equal(n.worker_report.status,'blocked');
 assert.deepEqual(n.input.blocking_criteria,['AC3 reviewer families not wired','AC4 legacy plan untouched']);
 assert.notEqual(n.input.verdict,'pass');
 assert.throws(()=>run(f.root,'review',{...n.input,verdict:'pass',blocking_criteria:[]}),/Incomplete result cannot pass/);
 run(f.root,'review',n.input);
 assert.equal(f.state().phase,'REDO','the suggested input is accepted as is');
});

test('next still asks for a diff review of a complete result',t=>{
 const f=fixture(t);
 f.begin();f.finish();
 const n=run(f.root,'next',{});
 assert.equal(n.action,'review');assert.match(n.step,/review the diff yourself/);
});

// 오토파일럿이 멈춘 뒤 리드가 손으로 라운드를 이어 가도 독립 리뷰는 리뷰어에게 간다(2026-11-09 L05 run 2: 리드가 diff를 직접 읽고 판정했다).
test('after a manual round, next hands the review of an autopilot-ready task to autopilot',async t=>{
 const f=fixture(t,{initialize:false});
 const mark=path.join(f.temp,'green');
 f.brief.acceptance_commands=[`node -e "process.exit(require('fs').existsSync(process.argv[1])?0:1)" "${mark}"`];
 run(f.root,'init',{...f.brief,executor:'grok'});
 assert.equal(f.state().acceptance_baseline.status,'red');
 f.begin();fs.writeFileSync(mark,'1');f.finish();
 const n=run(f.root,'next',{});
 assert.equal(n.phase,'REVIEW');assert.equal(n.action,'autopilot');
 assert.match(n.command_line,/ autopilot "[^"]+"$/);
 assert.doesNotMatch(n.step,/review the diff yourself/);
 assert.equal(n.fallback.action,'review');
 const out=await autopilot(f.root);
 assert.notEqual(f.state().phase,'REVIEW',JSON.stringify(out));
 assert.match(String(f.state().reviews.at(-1)?.commands_run),/delegated read-only review/,'an independent reviewer judged the round');
});

// 리드가 단계마다 턴을 덜 쓰게 하는 입력 경로들. 실제 명령줄로 확인한다.
const BRIDGE=fileURLToPath(new URL('../scripts/executor-bridge.mjs',import.meta.url));
const raw=(f,action,input,...flags)=>spawnSync(process.execPath,[SCRIPT,action,f.root,...(input===undefined?[]:['-']),...flags],{encoding:'utf8',env:process.env,input:input===undefined?undefined:JSON.stringify(input),timeout:60000});

test('begin without input uses the init brief, and its view tells the lead to pass nothing on stdin',t=>{
 const f=fixture(t);
 const out=cli(f,'begin',undefined);
 assert.equal(out.json.stdin,undefined);assert.match(out.json.run_note,/nothing on stdin/);
 assert.equal(read(path.join(f.control,'tasks',f.brief.task_id,'brief-1.json')).objective,f.brief.objective);
 assert.equal(f.state().phase,'EXECUTING');
});

test('the bridge command line proves the worker stopped and prints the finish command, which settles the round',t=>{
 const f=fixture(t);f.begin();
 const r=spawnSync(process.execPath,[BRIDGE,f.root],{encoding:'utf8',env:process.env,timeout:120000});
 assert.equal(r.status,0,r.stderr);
 const out=JSON.parse(r.stdout);
 assert.equal(out.quiescence?.quiescent,true,JSON.stringify(out.quiescence));
 const token=f.state().writer.token;
 // 브리지는 저장소 루트를 실제 경로로 적는다. Windows 러너의 TEMP는 8.3 짧은 이름(RUNNER~1)이라 f.root와 글자가 다르다.
 const printed=out.finish_command.match(/ finish "([^"]+)" --token (\S+) --quiescent$/);
 assert.ok(printed,out.finish_command);
 assert.equal(fs.realpathSync.native(printed[1]),fs.realpathSync.native(f.root));
 assert.equal(printed[2],token);
 assert.equal(cli(f,'finish',undefined,'--token',token,'--quiescent').json.phase,'REVIEW');
});

test('short review and finish inputs take flags; flags never silently override or leak into other actions',async t=>{
 const f=fixture(t);f.begin();await execute(f.root);
 const token=f.state().writer.token;
 assert.notEqual(raw(f,'finish',{token},'--token',token,'--quiescent').status,0,'the same field from the file and a flag is refused');
 assert.notEqual(raw(f,'finish',undefined,'--quiescent','--acceptance-satisfied').status,0,'a flag of another action is refused');
 assert.notEqual(raw(f,'finish',undefined,'--token','--quiescent').status,0,'a value flag needs a value');
 assert.equal(f.state().phase,'EXECUTING');
 assert.equal(cli(f,'finish',undefined,'--token',token,'--quiescent').json.phase,'REVIEW');
 const out=cli(f,'review',undefined,'--verdict','pass','--rationale','Inspected source','--command-run','git diff','--independent-diff-review');
 assert.equal(out.json.phase,'VERIFY');
 assert.deepEqual(f.state().reviews.at(-1).commands_run,['git diff']);
});

test('next prefers autopilot at any difficulty once acceptance commands were proven red',t=>{
 for(const difficulty of ['low','medium','high']){
  const f=fixture(t,{initialize:false});
  run(f.root,'init',{...f.brief,executor:'grok',difficulty,acceptance_commands:['node -e "process.exit(1)"']});
  assert.equal(f.state().acceptance_baseline.status,'red');
  // 중·고난도 작업은 첫 라운드 전에 설계를 먼저 적는다(design-packet.test.mjs). 그 뒤에 begin과 오토파일럿을 권한다.
  if(difficulty!=='low'){
   assert.equal(run(f.root,'next',{}).action,'design',difficulty);
   run(f.root,'design',{approach:'a',edge_cases:[{id:'E1',case:'c',expected:'e'}]});
  }
  const n=run(f.root,'next',{});
  assert.equal(n.prefer?.action,'autopilot',difficulty);
  assert.match(n.prefer.command_line,/ autopilot "[^"]+"$/);
 }
 // 수용 명령이 없으면 오토파일럿이 거절하므로 권하지 않는다.
 const f=fixture(t,{initialize:false});
 run(f.root,'init',{...f.brief,executor:'grok',difficulty:'high'});
 assert.equal(run(f.root,'next',{}).prefer,undefined);
});

// 2026-11-29 L02 rep 4: autopilot stopped after round 1 and the lead drove rounds 2-8 by hand (76 lead messages, 966K of 1150K).
test('after the lead steps in, next hands the round back to autopilot in EXECUTING, REVIEW and REDO',t=>{
 const f=fixture(t,{initialize:false});
 const mark=path.join(f.temp,'green');
 // The lead's begin carries the init brief, acceptance commands included; autopilot refuses a round brief without them.
 f.brief.acceptance_commands=[`node -e "process.exit(require('fs').existsSync(process.argv[1])?0:1)" "${mark}"`];
 run(f.root,'init',{...f.brief,executor:'grok'});
 assert.equal(f.state().acceptance_baseline.status,'red');
 f.begin();
 let n=run(f.root,'next',{});
 assert.equal(n.phase,'EXECUTING');
 assert.equal(n.action,'autopilot','a round the lead began itself is run by autopilot from the worker on');
 assert.match(n.note,/After you answer a lead gate/);
 assert.ok(n.fallback?.run?.args?.length,'the manual bridge stays as the fallback');
 fs.writeFileSync(mark,'1');
 f.finish();
 n=run(f.root,'next',{});
 assert.equal(n.phase,'REVIEW');
 assert.equal(n.action,'autopilot');
 f.review('redo');
 n=run(f.root,'next',{});
 assert.equal(n.phase,'REDO');
 assert.equal(n.prefer?.action,'autopilot');
 assert.match(n.prefer.note,/@review.*begin with lead_feedback first, then autopilot/);
 assert.match(n.then,/run autopilot/);
});

test('next does not offer autopilot for a lead takeover round',t=>{
 const f=fixture(t,{initialize:false});
 run(f.root,'init',{...f.brief,executor:'grok',acceptance_commands:['node -e "process.exit(1)"']});
 const s=f.state();s.owner='lead';s.phase='EXECUTING';s.writer={token:'x'};
 fs.writeFileSync(path.join(f.control,'state.json'),JSON.stringify(s));
 assert.notEqual(run(f.root,'next',{}).action,'autopilot');
});

test('next in a classic task points to review, and after a rejection to begin with the review findings',t=>{
 const f=fixture(t);f.begin();f.finish();
 let n=run(f.root,'next',{});
 assert.equal(n.action,'review');assert.ok('verdict' in n.input);
 f.review('redo');
 n=run(f.root,'next',{});
 assert.equal(n.action,'begin');assert.match(n.input_note,/@review/);
});

test('next after an unproven acceptance run points to recover and shows why',t=>{
 const f=fixture(t);f.begin();f.finish();
 const s=f.state();s.phase='RECOVERY_REQUIRED';s.last_errors=['ACCEPTANCE_NOT_QUIESCENT: x'];
 fs.writeFileSync(path.join(f.control,'state.json'),JSON.stringify(s));
 const n=run(f.root,'next',{});
 assert.equal(n.action,'recover');assert.deepEqual(n.last_errors,['ACCEPTANCE_NOT_QUIESCENT: x']);
});

test('autopilot starts with the sample v0.3 config (auto_apply false) and stops at the lead gate',async t=>{
 const f=adaptive(t,{auto_apply:false});
 const mark=path.join(f.temp,'green');
 f.brief.acceptance_commands=[`node -e "process.exit(require('fs').existsSync(process.argv[1])?0:1)" "${mark}"`];
 run(f.root,'init',{...f.brief,executor:'grok'});
 fs.writeFileSync(mark,'1');
 const out=await autopilot(f.root);
 assert.notEqual(out.reason,'AUTOPILOT_REVIEW_REQUIRED');
 assert.equal(out.phase,'LEAD_DECISION_REQUIRED',JSON.stringify(out));
});

test('a classic task without auto_apply is still refused by autopilot',async t=>{
 const f=fixture(t,{initialize:false});
 fs.writeFileSync(path.join(f.root,'hyperfusion.config.json'),JSON.stringify({review:{by:'delegate',auto_apply:false}}));
 f.brief.acceptance_commands=['node -e "process.exit(1)"'];
 run(f.root,'init',{...f.brief,executor:'grok'});
 assert.equal((await autopilot(f.root)).reason,'AUTOPILOT_REVIEW_REQUIRED');
});

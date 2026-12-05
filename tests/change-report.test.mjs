// 변경 종류 보고(관측 전용): 분류, 작업 유형 판정, finish가 남기는 기록.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {fixture} from './support.mjs';
import {run} from '../scripts/fusion-state.mjs';
import {read} from '../scripts/artifact.mjs';
import {brief as checkBrief} from '../scripts/contracts.mjs';
import {classifyChanges,judgeChanges,changeReport,decide,validChangeProfile,readChangeReports,formatChangeReports,changeReportFile,CHANGE_PROFILES,UNVERIFIED} from '../scripts/change-report.mjs';

const cli=fileURLToPath(new URL('../scripts/change-report.mjs',import.meta.url));
// 기준 트리(HEAD)를 메모리로 대신한다. tracked는 HEAD에 있는 경로, base는 그 내용이다.
function tree(now,base={}) {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'hf-change-'));
 for(const [rel,text] of Object.entries(now)){fs.mkdirSync(path.dirname(path.join(root,rel)),{recursive:true});fs.writeFileSync(path.join(root,rel),text);}
 return {root,opts:{tracked:new Set(Object.keys(base)),readBase:rel=>base[rel]??null},done:()=>fs.rmSync(root,{recursive:true,force:true})};
}
const kinds=found=>found.changes.map(c=>`${c.type}:${c.detail}`).sort();

test('the permission table is the same three profiles, and PATCH is the narrowest',()=>{
 assert.deepEqual(CHANGE_PROFILES,['PATCH','FEATURE','ARCHITECTURE']);
 assert.equal(decide('PATCH','new_dependency'),'blocked');
 assert.equal(decide('FEATURE','new_dependency'),'approval');
 assert.equal(decide('ARCHITECTURE','new_table'),'design_approval');
 assert.equal(decide('PATCH','new_module'),'conditional');
 assert.equal(decide('PATCH','public_api_change'),'approval');
 for(const p of CHANGE_PROFILES)assert.equal(decide(p,'unrequested_feature'),'blocked');
 assert.equal(decide('ARCHITECTURE','unrelated_refactor'),'separate_spec');
 assert.throws(()=>decide('HUGE','new_table'),/Unknown change profile/);
 assert.equal(validChangeProfile(undefined),true);assert.equal(validChangeProfile('FEATURE'),true);assert.equal(validChangeProfile('feature'),false);
});

test('an edit inside existing code is nothing structural',()=>{
 const t=tree({'src/a.mjs':'export function a(){return 2;}\n'},{'src/a.mjs':'export function a(){return 1;}\n'});
 try{
  const found=classifyChanges(t.root,['src/a.mjs'],t.opts);
  assert.deepEqual(found.changes,[]);
  assert.deepEqual(found.unverified,UNVERIFIED);
  assert.equal(judgeChanges('PATCH',found).ok,true);
 }finally{t.done();}
});

test('new dependencies, tables, procedures, source files and export changes are found; tests and docs are not',()=>{
 const base={'package.json':'{"dependencies":{"left":"1"}}','db/schema.sql':'CREATE TABLE users (id INTEGER);\n','src/a.mjs':'export const gone=1;\nexport function keep(){}\n','requirements.txt':'requests==2\n'};
 const t=tree({
  'package.json':'{"dependencies":{"left":"2","bull":"4"},"devDependencies":{"vitest":"1"}}',
  'db/schema.sql':'CREATE TABLE users (id INTEGER, nickname TEXT);\nCREATE TABLE users_history (id INTEGER);\nCREATE TRIGGER audit AFTER UPDATE ON users BEGIN SELECT 1; END;\n',
  'src/a.mjs':'export function keep(){}\nexport async function fresh(){}\n',
  'src/bus.mjs':'export const bus={};\n','src/bus.test.mjs':'x\n','tests/fixtures/seed.sql':'CREATE TABLE scratch (id INTEGER);\n','docs/n.md':'# n\n',
  'requirements.txt':'requests==2.31\ncelery>=5\n'
 },base);
 try{
  const found=classifyChanges(t.root,['package.json','db/schema.sql','src/a.mjs','src/bus.mjs','src/bus.test.mjs','tests/fixtures/seed.sql','docs/n.md','requirements.txt','src/deleted.mjs'],t.opts);
  assert.deepEqual(kinds(found),['new_dependency:bull (dependencies)','new_dependency:celery','new_dependency:vitest (devDependencies)','new_procedure:trigger audit',
   'new_source_file:added','new_table:users_history','public_api_change:export added: fresh','public_api_change:export removed: gone']);
  assert.equal(found.changes.find(c=>c.type==='new_source_file').path,'src/bus.mjs');
  assert.equal(found.changes.find(c=>c.detail==='celery').confidence,'heuristic');
  assert.equal(found.changes.find(c=>c.detail.startsWith('bull')).confidence,'exact');
  const patch=judgeChanges('PATCH',found);
  assert.equal(patch.ok,false);
  assert.deepEqual([...new Set(patch.blocked.map(r=>r.category))].sort(),['new_dependency','new_table']);
  assert.deepEqual(patch.needs_approval.map(r=>r.category),['public_api_change','public_api_change']);
  assert.deepEqual(patch.conditional.map(r=>r.path),['src/bus.mjs']);
  const feature=judgeChanges('FEATURE',found);
  assert.deepEqual(feature.blocked,[]);assert.equal(feature.needs_approval.length,5);
  const r=changeReport(t.root,{changed:['package.json','src/bus.mjs'],...t.opts});
  assert.equal(r.mode,'observe-only');assert.equal(r.declares_success,false);
  assert.equal(r.profile_declared,'PATCH');assert.equal(r.fits,null,'a new dependency needs approval under every profile');
  assert.equal(changeReport(t.root,{changed:['src/bus.mjs'],...t.opts}).fits,'PATCH');
  assert.equal(changeReport(t.root,{changed:['src/a.mjs'],...t.opts}).fits,'FEATURE');
 }finally{t.done();}
});

test('base content reads are bounded, and the report says when it stopped',()=>{
 const now={},base={};
 for(let i=0;i<70;i++){now[`src/f${i}.mjs`]='export const a=1;\nexport const b=2;\n';base[`src/f${i}.mjs`]='export const a=1;\n';}
 const t=tree(now,base);
 try{
  let reads=0;
  const found=classifyChanges(t.root,Object.keys(now),{tracked:t.opts.tracked,readBase:rel=>{reads++;return base[rel];}});
  assert.equal(reads,60);
  assert.match(found.truncated,/first 60 files/);
  assert.equal(found.counts.public_api_change,60);
 }finally{t.done();}
});

test('the brief accepts a change profile and rejects an unknown one',()=>{
 const f={task_id:'T',objective:'o',scope:{paths:['a.txt']},constraints:[],success_criteria:['AC1'],allowed_actions:['read','edit']};
 assert.equal(checkBrief({...f,change_profile:'FEATURE'}).change_profile,'FEATURE');
 assert.equal(checkBrief(f).change_profile,undefined);
 assert.throws(()=>checkBrief({...f,change_profile:'HUGE'}),/Invalid change_profile/);
});

test('finish records what the task brought in, and the round goes on exactly as before',t=>{
 const f=fixture(t,{initialize:false});
 fs.writeFileSync(path.join(f.root,'package.json'),'{"dependencies":{}}\n');
 f.git('add','package.json');f.git('commit','-qm','manifest');
 run(f.root,'init',{...f.brief,scope:{paths:['a.txt','package.json','src'],allowed_expansion:'ask-lead'}});
 f.begin({scope:{paths:['a.txt','package.json','src'],allowed_expansion:'ask-lead'}});
 fs.writeFileSync(path.join(f.root,'a.txt'),'fixed');
 fs.writeFileSync(path.join(f.root,'package.json'),'{"dependencies":{"bull":"4"}}\n');
 fs.mkdirSync(path.join(f.root,'src'));
 fs.writeFileSync(path.join(f.root,'src','queue.mjs'),'export const queue=[];\n');
 const s=f.finish(f.result(['a.txt','package.json','src/queue.mjs']));
 assert.equal(s.phase,'REVIEW','an over-profile change does not stop or return the round');
 assert.deepEqual(s.last_errors,[]);
 const dir=path.join(f.control,'tasks',f.brief.task_id);
 const report=read(path.join(dir,changeReportFile(1)));
 assert.equal(report.mode,'observe-only');
 assert.equal(report.round,1);assert.equal(report.executor,f.state().owner??report.executor);
 assert.deepEqual(report.changes.map(c=>`${c.type}:${c.path}`).sort(),['new_dependency:package.json','new_source_file:src/queue.mjs']);
 assert.equal(report.judgement.ok,false);
 assert.equal(report.judgement.blocked[0].detail,'bull (dependencies)');
 assert.equal(report.fits,null);
 // 보고 명령이 같은 기록을 읽는다.
 const listed=readChangeReports(path.join(f.control,'tasks'));
 assert.equal(listed.length,1);
 const text=formatChangeReports(listed);
 assert.match(text,/HF-test round 1 .* profile PATCH .* blocked: new_dependency package\.json \(bull \(dependencies\)\)/);
 assert.match(text,/rounds 1 \| over their profile 1 \| not measured: architecture_change, unrelated_refactor, unrequested_feature/);
 const out=spawnSync(process.execPath,[cli,path.join(f.control,'tasks')],{encoding:'utf8'});
 assert.equal(out.status,0,out.stderr);assert.match(out.stdout,/over their profile 1/);
});

test('a round that only edits existing code leaves a clean report',t=>{
 const f=fixture(t);
 f.begin();
 fs.writeFileSync(path.join(f.root,'a.txt'),'fixed');
 f.finish(f.result(['a.txt']));
 const report=read(path.join(f.control,'tasks',f.brief.task_id,changeReportFile(1)));
 assert.deepEqual(report.changes,[]);
 assert.equal(report.judgement.ok,true);assert.equal(report.fits,'PATCH');
 assert.match(formatChangeReports(readChangeReports(path.join(f.control,'tasks'))),/nothing structural/);
 assert.equal(formatChangeReports([]),'change reports: none\n');
});

// 리드 게이트: 작업 유형을 넘는 구조 변경이 있으면 패킷에 올린다. 추천은 그대로다.
test('the lead packet names structure over the profile and keeps its recommendation',async t=>{
 const {consult}=await import('../scripts/executor-bridge.mjs');
 const f=fixture(t,{initialize:false,executor:'grok'});
 fs.writeFileSync(path.join(f.root,'hyperfusion.config.json'),JSON.stringify({review:{by:'delegate',strategy:'lead-gated-adaptive',auto_apply:true}}));
 fs.writeFileSync(path.join(f.root,'package.json'),'{"dependencies":{}}\n');
 f.git('add','.');f.git('commit','-qm','config and manifest');
 const scope={paths:['a.txt','package.json'],allowed_expansion:'ask-lead'};
 run(f.root,'init',{...f.brief,scope,executor:'grok'});
 f.begin({scope});
 fs.writeFileSync(path.join(f.root,'a.txt'),'fixed');
 fs.writeFileSync(path.join(f.root,'package.json'),'{"dependencies":{"bull":"4"}}\n');
 f.finish(f.result(['a.txt','package.json']));
 const c=run(f.root,'delegate-review',{});await consult(f.root,c.consult_id);
 const out=run(f.root,'consult-finish',{quiescent:true});
 assert.equal(out.phase,'LEAD_DECISION_REQUIRED');
 const packet=read(path.join(f.control,'tasks',f.brief.task_id,'lead-packet-1.json'));
 assert.equal(packet.recommendation,'APPROVE','the report does not change the recommendation');
 assert.deepEqual(packet.structure_over_profile.blocked,['new_dependency package.json: bull (dependencies)']);
 assert.equal(packet.structure_over_profile.profile,'PATCH');
 assert.deepEqual(packet.structure_over_profile.not_measured,UNVERIFIED);
 assert.ok(packet.evidence.includes(changeReportFile(1)));
});

test('a lead packet for a round inside its profile has no structure field',async t=>{
 const {consult}=await import('../scripts/executor-bridge.mjs');
 const f=fixture(t,{initialize:false,executor:'grok'});
 fs.writeFileSync(path.join(f.root,'hyperfusion.config.json'),JSON.stringify({review:{by:'delegate',strategy:'lead-gated-adaptive',auto_apply:true}}));
 run(f.root,'init',{...f.brief,executor:'grok'});
 f.begin();f.finish();
 const c=run(f.root,'delegate-review',{});await consult(f.root,c.consult_id);
 run(f.root,'consult-finish',{quiescent:true});
 const packet=read(path.join(f.control,'tasks',f.brief.task_id,'lead-packet-1.json'));
 assert.equal('structure_over_profile' in packet,false);
});

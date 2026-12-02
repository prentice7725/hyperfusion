import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fixture} from './support.mjs';
import {run} from '../scripts/fusion-state.mjs';
import {consult,recheckConsult} from '../scripts/executor-bridge.mjs';
import {survivorsOf,processTable} from '../scripts/process-proof.mjs';

// 2026-11-30 rep 5 L03: a conhost.exe born 17 s before the Sol reviewer exited outlived the proof's re-checks.
// The failed proof is immutable and consult-finish needs a passing one, so the task stayed at REVIEW for good.
const jobs=executors=>executors.map((executor,i)=>({id:'read'+i,executor,paths:['a.txt'],focus:['Inspect concern '+i]}));
const setup=t=>{
 const f=fixture(t,{initialize:false});
 run(f.root,'init',{...f.brief,limits:{max_wall_ms:600000},read_only:{slots:2,subtasks:jobs(['sonnet','grok'])}});
 run(f.root,'consult',{mode:'committee',question:'Inspect the approved concerns without changing files',subtasks:['read0','read1']});
 return f;
};
const dir=f=>path.join(f.control,'tasks',f.brief.task_id);
const FAST={tries:3,delayMs:50};
const at=s=>new Date(s).toISOString();

test('survivors are matched by PID and creation time, with children born after them',()=>{
 const named=[{pid:10,created:at('2026-11-30T00:00:10Z')}];
 assert.deepEqual(survivorsOf([{pid:10,parent:1,created:at('2026-11-30T00:00:10Z')}],named).map(p=>p.pid),[10]);
 assert.deepEqual(survivorsOf([{pid:1,parent:0,created:at('2026-11-30T00:00:00Z')}],named),[],'gone');
 // The PID now belongs to a newer process: not ours, and neither are its children.
 assert.deepEqual(survivorsOf([{pid:10,parent:1,created:at('2026-11-30T00:05:00Z')},{pid:11,parent:10,created:at('2026-11-30T00:05:01Z')}],named),[]);
 // A child our survivor started before it exited is still ours, even after the PID was reused.
 assert.deepEqual(survivorsOf([{pid:10,parent:1,created:at('2026-11-30T00:05:00Z')},{pid:12,parent:10,created:at('2026-11-30T00:00:11Z')},{pid:13,parent:12,created:at('2026-11-30T00:00:12Z')}],named).map(p=>p.pid).sort(),[12,13]);
 // An older process that only points at the PID is not a child.
 assert.deepEqual(survivorsOf([{pid:14,parent:10,created:at('2026-11-30T00:00:01Z')}],named),[]);
});

test('a reviewer proof that named a survivor is rechecked, and consult-finish accepts the recheck once it has exited',async t=>{
 const f=setup(t);
 const first=await consult(f.root,'c1',{proveQuiescence:true});
 assert.ok(first.members.every(m=>m.ok),JSON.stringify(first));
 const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});
 t.after(()=>{try{child.kill('SIGKILL');}catch{/* gone */}});
 let row;for(let i=0;i<50&&!row;i++){row=(await processTable()).find(p=>p.pid===child.pid);if(!row)await new Promise(r=>setTimeout(r,100));}
 assert.ok(row,'the stand-in survivor is in the process table');
 const proofFile=path.join(dir(f),'quiescence-consult-c1-m1.json'),proof=JSON.parse(fs.readFileSync(proofFile,'utf8'));
 fs.writeFileSync(proofFile,JSON.stringify({...proof,quiescent:false,reason:'Supervised processes remain',remaining:[{pid:row.pid,parent:row.parent,created:row.created,name:'conhost.exe',orphan_check:false}]}));
 assert.throws(()=>run(f.root,'consult-finish',{quiescent:true}),/PROCESS_SHUTDOWN_UNPROVEN.*--recheck-consult c1/);

 // Still running: the recheck fails closed and writes nothing.
 const blocked=await recheckConsult(f.root,'c1',{settle:FAST});
 assert.equal(blocked.status,'CONSULT_SHUTDOWN_UNPROVEN');
 assert.deepEqual(blocked.members.map(m=>m.status),['survivors_remain','proven']);
 assert.equal(blocked.members[0].remaining[0].pid,row.pid);
 assert.equal(fs.existsSync(path.join(dir(f),'quiescence-recheck-consult-c1-m1.json')),false);
 assert.throws(()=>run(f.root,'consult-finish',{quiescent:true}),/PROCESS_SHUTDOWN_UNPROVEN/);

 child.kill('SIGKILL');
 await new Promise(r=>child.once('exit',r));
 const passed=await recheckConsult(f.root,'c1',{settle:{tries:40,delayMs:250}});
 assert.equal(passed.status,'CONSULT_RECHECKED',JSON.stringify(passed));
 assert.match(passed.finish_command,/consult-finish/);
 const again=JSON.parse(fs.readFileSync(path.join(dir(f),'quiescence-recheck-consult-c1-m1.json'),'utf8'));
 assert.equal(again.quiescent,true);assert.equal(again.first_proof,'quiescence-consult-c1-m1.json');
 assert.equal(JSON.parse(fs.readFileSync(proofFile,'utf8')).quiescent,false,'the first proof is kept as it was');
 const settled=run(f.root,'consult-finish',{quiescent:true});
 assert.equal(settled.results.length,2);
 assert.equal(f.state().open_consult,null);
});

test('a proof that failed for another reason is not rechecked',async t=>{
 const f=setup(t);
 await consult(f.root,'c1',{proveQuiescence:true});
 const proofFile=path.join(dir(f),'quiescence-consult-c1-m2.json');
 fs.writeFileSync(proofFile,JSON.stringify({quiescent:false,reason:'Executor termination was not confirmed'}));
 const out=await recheckConsult(f.root,'c1',{settle:FAST});
 assert.equal(out.status,'CONSULT_SHUTDOWN_UNPROVEN');
 assert.deepEqual(out.members.map(m=>m.status),['proven','not_recheckable']);
 assert.equal(fs.existsSync(path.join(dir(f),'quiescence-recheck-consult-c1-m2.json')),false);
 assert.throws(()=>run(f.root,'consult-finish',{quiescent:true}),/PROCESS_SHUTDOWN_UNPROVEN/);
 assert.ok(f.state().open_consult);
});

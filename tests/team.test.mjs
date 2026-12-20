import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {loadTeam,roster,pickWorker,leadModel,updateTeam,validateTeam} from '../scripts/team.mjs';

const tmp=()=>path.join(fs.mkdtempSync(path.join(os.tmpdir(),'hf-team-')),'team.json');
const OLD={version:1,generated_at:'2026-11-15T12:09:05.840Z',note:'by hand',members:{terra:{enabled:true},grok:{enabled:true},sonnet:{enabled:true},
 luna:{enabled:true},haiku:{enabled:true},sol:{enabled:true},opus:{enabled:true},antigravity:{enabled:false,note:'off'}}};
const now=new Date('2026-12-20T00:00:00Z');

test('reads the team file older releases wrote',()=>{
 const file=tmp();fs.writeFileSync(file,JSON.stringify(OLD));
 const team=loadTeam(file);
 const names=roster({team,now}).filter(w=>w.auto).map(w=>w.name);
 assert.deepEqual(names,['terra','grok','sonnet','luna','haiku']);
 assert.throws(()=>validateTeam({members:{x:{color:'red'}}}),/unknown keys/);
});

test('lead swap: Opus works only under a Fable lead, and the lead is never its own worker',()=>{
 const byName=(lead)=>Object.fromEntries(roster({team:OLD,lead,now}).map(w=>[w.name,w]));
 assert.equal(byName('claude-opus-5-5').opus.available,false);
 assert.equal(byName('claude-fable-5-2').opus.available,true);
 assert.equal(byName('gpt-6.1-terra').terra.reason,'this is the lead model');
 assert.equal(leadModel({flag:null,team:{lead:'claude-fable-5-2'},env:{}}),'claude-fable-5-2');
 assert.equal(leadModel({flag:null,team:{lead:'claude-fable-5-2'},env:{HF_LEAD_MODEL:'claude-opus-5-5'}}),'claude-opus-5-5');
 assert.equal(leadModel({flag:'x',team:null,env:{HF_LEAD_MODEL:'y'}}),'x');
});

test('disabled, expired and explicit-only workers are skipped by the automatic pick',()=>{
 const team={members:{terra:{enabled:false},grok:{until:'2026-12-01'},sonnet:{},sol:{}}};
 assert.equal(pickWorker({team,now}).name,'sonnet');
 assert.throws(()=>pickWorker({team,now,exclude:['sonnet']}),{code:'WORKER_UNAVAILABLE'});
 assert.throws(()=>pickWorker({team,now,worker:'terra'}),{code:'WORKER_UNAVAILABLE'});
 assert.equal(pickWorker({team,now,worker:'sol'}).name,'sol');
 assert.throws(()=>pickWorker({team:{members:{}},now}),{code:'WORKER_UNAVAILABLE'});
});

test('team changes keep the keys older releases wrote',()=>{
 const file=tmp();fs.writeFileSync(file,JSON.stringify({...OLD,interview:{at:'x',answers:{}}}));
 updateTeam({member:{name:'grok',enabled:false,until:'2027-01-31',note:'quota'}},{file,now});
 updateTeam({lead:'claude-fable-5-2'},{file,now});
 updateTeam({order:['grok','terra']},{file,now});
 const team=loadTeam(file);
 assert.deepEqual(team.members.grok,{enabled:false,until:'2027-01-31',note:'quota'});
 assert.equal(team.lead,'claude-fable-5-2');
 assert.deepEqual(team.interview,{at:'x',answers:{}});
 assert.equal(roster({team,lead:team.lead,now})[0].name,'grok');
 assert.throws(()=>updateTeam({member:{name:'nobody'}},{file,now}),{code:'WORKER_UNKNOWN'});
});

// 팀 인터뷰(scripts/team.mjs): 감지 → 구성안 → 확인 후 쓰기, 그리고 팀 파일의 기한(until).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fixture} from './support.mjs';
import {config} from '../scripts/executor-config.mjs';
import {MEMBERS} from '../scripts/member-registry.mjs';
import {validateTeam,loadTeam,activeMembers,teamExpiry,dateKey,validDate} from '../scripts/team-file.mjs';
import {detect,propose,apply,validateAnswers,membersOf} from '../scripts/team.mjs';

const NOW=new Date(2026,11,5,12);          // 2026-12-05, 이 컴퓨터의 시각
const day=n=>dateKey(new Date(2026,11,5+n,12));
function temp(t) {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hf-interview-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 return path.join(dir,'team.json');
}
// 설치된 CLI를 정한다. 그 CLI의 일꾼만 probe를 통과한다.
const installed=(...clis)=>name=>{if(!clis.includes(MEMBERS[name].binary))throw Object.assign(Error('missing'),{code:'ADAPTER_UNAVAILABLE'});};
const ALL=installed('claude','codex','grok','agy');
const answers=(clis,extra={})=>({clis,...extra});
const FULL={claude:{use:true},codex:{use:true},grok:{use:true},agy:{use:false}};

test('dates: until is a real calendar date and a member is used through that day',()=>{
 assert.equal(validDate('2027-01-31'),true);
 for(const bad of ['2027-02-30','2027-1-5','tomorrow','',null])assert.equal(validDate(bad),false,String(bad));
 const team={version:1,members:{grok:{enabled:true,until:day(0)},terra:{enabled:true,until:day(-1)},sol:{enabled:true,until:day(3)},sonnet:{enabled:true}}};
 validateTeam(team);
 assert.deepEqual(activeMembers(team,NOW),['grok','sol','sonnet']);
 assert.deepEqual(teamExpiry(team,NOW),{expired:[{member:'terra',until:day(-1)}],expiring:[{member:'grok',until:day(0)},{member:'sol',until:day(3)}]});
 assert.throws(()=>validateTeam({version:1,members:{grok:{enabled:false,until:day(3)}}}),/until has no effect on a disabled member/);
 assert.throws(()=>validateTeam({version:1,members:{grok:{enabled:true,until:'soon'}}}),/until must be a date/);
});

test('a member past its until date drops out of new tasks, and the reason is named when nobody is left',t=>{
 const f=fixture(t,{initialize:false}),file=temp(t);
 const write=members=>fs.writeFileSync(file,JSON.stringify({version:1,members,reviewers:['sol','grok']}));
 write({grok:{enabled:true,until:day(-1)},terra:{enabled:true},sol:{enabled:true}});
 const c=config(f.root,{teamFile:file});
 assert.deepEqual(c.external.available,['terra']);
 assert.deepEqual(c.review.reviewers,['sol'],'an expired reviewer is skipped instead of failing the file');
 assert.deepEqual(c.team.expired,[{member:'grok',until:day(-1)}]);
 assert.equal(c.team.enabled.includes('grok'),false);
 write({grok:{enabled:true,until:day(-1)},sol:{enabled:true}});
 assert.throws(()=>config(f.root,{teamFile:file}),/TEAM_FILE_EMPTY.*past their until date: grok/);
});

test('detect lists what is installed, asks only about installed CLIs, and says when an interview is due',t=>{
 const f=fixture(t,{initialize:false}),file=temp(t);
 const d=detect(f.root,{teamFile:file,now:NOW,probe:installed('claude','grok')});
 assert.deepEqual(Object.keys(d.clis).sort(),['agy','claude','codex','grok']);
 assert.equal(d.clis.codex.installed,false);assert.equal(d.clis.grok.installed,true);
 assert.deepEqual(d.clis.codex.members.map(m=>m.member).sort(),['luna','sol','terra']);
 assert.deepEqual(d.interview,{needed:true,reasons:['no team file on this machine yet']});
 assert.deepEqual(d.questions.map(q=>q.id),['clis.grok.use','clis.grok.until','clis.claude.use','clis.claude.until','priority']);
 assert.deepEqual(d.answers_template.clis,{grok:{use:true},claude:{use:true}});
 // agy가 설치돼 있으면 인증 방식도 묻는다.
 assert.ok(detect(f.root,{teamFile:file,now:NOW,probe:ALL}).questions.some(q=>q.id==='clis.agy.auth'));
 assert.deepEqual(membersOf('claude').sort(),['haiku','opus','sonnet']);
});

test('answers must cover every installed CLI and cannot name a past date',t=>{
 const f=fixture(t,{initialize:false}),file=temp(t);
 const go=(a,probe=ALL)=>propose(f.root,a,{teamFile:file,now:NOW,probe});
 assert.throws(()=>go(answers({claude:{use:true}})),/no answer for installed CLI: /);
 assert.throws(()=>go(answers({...FULL,grok:{use:true,until:day(-1)}})),/already past/);
 assert.throws(()=>go(answers({...FULL,grok:{use:false,until:day(9)}})),/no effect when use is false/);
 assert.throws(()=>go(answers({...FULL,agy:{use:true}})),/clis\.agy\.auth must be one of/);
 assert.throws(()=>go(answers({...FULL,codex:{use:true,auth:'api-key'}})),/apply to agy only/);
 assert.throws(()=>go(answers(FULL,{priority:'cheap'})),/priority must be one of/);
 assert.throws(()=>go(answers(FULL,{lead:'sol'})),/unknown keys lead/);
 assert.throws(()=>go(answers(FULL,{members:{sol:{sandbox:false}}})),/unknown keys sandbox/);
 assert.throws(()=>go(answers({...FULL,pi:{use:true}})),/unknown CLI pi/);
 assert.throws(()=>validateAnswers([], {}),/must be a JSON object/);
});

test('a proposal turns answers into a team: until dates, a dropped CLI, and no pinned models',t=>{
 const f=fixture(t,{initialize:false}),file=temp(t);
 const p=propose(f.root,answers({...FULL,grok:{use:true,until:day(31)}}),{teamFile:file,now:NOW,probe:ALL});
 assert.deepEqual(p.enabled.sort(),['grok','haiku','luna','opus','sol','sonnet','terra']);
 assert.equal(p.team.members.grok.until,day(31));
 assert.deepEqual(p.team.members.antigravity,{enabled:false,note:'the user does not use agy on this machine'});
 assert.match(p.members.grok.why,/in use until/);
 // 모델을 적지 않는다. 내장 기본값이 바뀌면(Sol 6.1 → 6.2) 팀 파일을 고치지 않아도 따라간다.
 for(const n of p.enabled)assert.equal('model' in p.team.members[n],false,n);
 assert.deepEqual(p.reviewers.slice(0,3),['sol','sonnet','grok']);
 assert.deepEqual(p.changes,{first_team_file:true});
 assert.match(p.digest,/^[0-9a-f]{16}$/);
 assert.equal(fs.existsSync(file),false,'propose writes nothing');
 validateTeam(p.team);
 // 사용자가 정한 모델과 끈 일꾼은 그대로 들어간다.
 const custom=propose(f.root,answers(FULL,{members:{sol:{model:'gpt-6.1-sol'},haiku:{enabled:false}}}),{teamFile:file,now:NOW,probe:ALL});
 assert.equal(custom.team.members.sol.model,'gpt-6.1-sol');
 assert.deepEqual(custom.team.members.haiku,{enabled:false,note:'turned off by the user'});
 assert.throws(()=>propose(f.root,answers(FULL,{members:{antigravity:{model:'x'}}}),{teamFile:file,now:NOW,probe:ALL}),/members\.antigravity cannot be configured/);
});

test('speed keeps Grok out of the review seat; agy on a personal login stays off unless the user accepts the risk',t=>{
 const f=fixture(t,{initialize:false}),file=temp(t);
 const go=a=>propose(f.root,a,{teamFile:file,now:NOW,probe:ALL});
 const fast=go(answers(FULL,{priority:'speed'}));
 assert.deepEqual(fast.team.members.grok.seats,['implement','consult']);
 assert.equal(fast.reviewers.includes('grok'),false);
 assert.match(fast.members.grok.why,/kept out of the review seat for speed/);
 assert.equal('seats' in go(answers(FULL)).team.members.grok,false);
 const personal=go(answers({...FULL,agy:{use:true,auth:'personal'}}));
 assert.equal(personal.team.members.antigravity.enabled,false);
 assert.match(personal.team.members.antigravity.note,/breaks the Antigravity terms/);
 const risk=go(answers({...FULL,agy:{use:true,auth:'personal',accept_tos_risk:true}}));
 assert.deepEqual(risk.team.members.antigravity,{enabled:true,seats:['implement'],min_interval_s:300});
 assert.ok(risk.warnings.some(w=>/suspended accounts/.test(w)));
 const key=go(answers({...FULL,agy:{use:true,auth:'api-key'}}));
 assert.equal(key.team.members.antigravity.enabled,true);
 assert.ok(key.warnings.some(w=>/does not verify which login/.test(w)));
});

test('a team with no implementer, no reviewer or one reviewer family is refused or flagged',t=>{
 const f=fixture(t,{initialize:false}),file=temp(t);
 const off={claude:{use:false},codex:{use:false},grok:{use:false},agy:{use:false}};
 assert.throws(()=>propose(f.root,answers(off),{teamFile:file,now:NOW,probe:ALL}),/TEAM_EMPTY: these answers leave no implementing worker/);
 const only=propose(f.root,answers({claude:{use:true}}),{teamFile:file,now:NOW,probe:installed('claude')});
 assert.ok(only.warnings.some(w=>/every reviewer is from one model family \(anthropic\)/.test(w)));
 const mixed=propose(f.root,answers(FULL),{teamFile:file,now:NOW,probe:ALL});
 assert.equal(mixed.warnings.some(w=>/one model family/.test(w)),false);
});

test('apply writes only the proposal the user saw, keeps a backup, and records the interview',t=>{
 const f=fixture(t,{initialize:false}),file=temp(t);
 const a=answers({...FULL,grok:{use:true,until:day(31)}});
 const p=propose(f.root,a,{teamFile:file,now:NOW,probe:ALL});
 assert.throws(()=>apply(f.root,a,{teamFile:file,now:NOW,probe:ALL}),/TEAM_CONFIRM_MISMATCH/);
 assert.throws(()=>apply(f.root,a,{confirm:'0000000000000000',teamFile:file,now:NOW,probe:ALL}),/TEAM_CONFIRM_MISMATCH/);
 // 답이 바뀌면 digest가 달라져 예전 확인으로는 쓰지 못한다.
 assert.throws(()=>apply(f.root,answers(FULL),{confirm:p.digest,teamFile:file,now:NOW,probe:ALL}),/TEAM_CONFIRM_MISMATCH/);
 assert.equal(fs.existsSync(file),false);
 const first=apply(f.root,a,{confirm:p.digest,teamFile:file,now:NOW,probe:ALL});
 assert.equal(first.status,'written');assert.equal('backup' in first,false);
 const saved=loadTeam(file);
 assert.equal(saved.members.grok.until,day(31));
 assert.deepEqual(saved.interview.answers,a);
 // 컨트롤러가 그 팀으로 돈다.
 const c=config(f.root,{teamFile:file});
 assert.equal(c.external.available.includes('antigravity'),false);
 assert.equal(c.external.available.includes('grok'),true);
 // 구독을 끊은 뒤 다시 인터뷰: 차이가 나오고, 이전 파일이 백업으로 남는다.
 const later=answers({...FULL,grok:{use:false}});
 const q=propose(f.root,later,{teamFile:file,now:NOW,probe:ALL});
 assert.deepEqual(q.changes.disable,['grok']);assert.deepEqual(q.changes.enable,[]);
 const second=apply(f.root,later,{confirm:q.digest,teamFile:file,now:NOW,probe:ALL});
 assert.equal(second.backup,file+'.bak');
 assert.equal(JSON.parse(fs.readFileSync(file+'.bak','utf8')).members.grok.enabled,true);
 assert.equal(loadTeam(file).members.grok.enabled,false);
});

test('detect asks for a new interview when the file drifts or a date passes, and stays quiet otherwise',t=>{
 const f=fixture(t,{initialize:false}),file=temp(t);
 const a=answers({...FULL,grok:{use:true,until:day(3)}});
 apply(f.root,a,{confirm:propose(f.root,a,{teamFile:file,now:NOW,probe:ALL}).digest,teamFile:file,now:NOW,probe:ALL});
 const soon=detect(f.root,{teamFile:file,now:NOW,probe:ALL});
 assert.deepEqual(soon.interview.reasons,[`until date within a week: grok (${day(3)})`]);
 const after=detect(f.root,{teamFile:file,now:new Date(2026,11,20,12),probe:ALL});
 assert.deepEqual(after.interview.reasons,[`past their until date: grok (${day(3)})`]);
 // Grok CLI를 지운 뒤: 켜 둔 일꾼이 설치돼 있지 않다.
 const gone=detect(f.root,{teamFile:file,now:NOW,probe:installed('claude','codex','agy')});
 assert.ok(gone.interview.reasons.some(r=>/enabled but not installed: grok/.test(r)));
 // 인터뷰로 끈 일꾼(agy)은 "정하지 않은 일꾼"으로 다시 묻지 않는다.
 const b=answers(FULL);
 apply(f.root,b,{confirm:propose(f.root,b,{teamFile:file,now:NOW,probe:ALL}).digest,teamFile:file,now:NOW,probe:ALL});
 assert.deepEqual(detect(f.root,{teamFile:file,now:NOW,probe:ALL}).interview,{needed:false,reasons:[]});
 assert.equal(detect(f.root,{teamFile:null,now:NOW,probe:ALL}).interview.needed,false,'HF_TEAM_FILE=off is the operator\'s choice');
});

#!/usr/bin/env node
// 이 컴퓨터의 팀 파일(~/.hyperfusion/team.json)을 리드와 사용자의 대화로 정한다. 모델은 호출하지 않는다.
//
//   detect  REPO                       설치된 CLI, 지금 팀 파일, 어긋난 곳, 사용자에게 물을 것을 낸다
//   propose REPO ANSWERS.json          답으로 구성안과 이유, 지금 파일과의 차이를 낸다. 아무것도 쓰지 않는다
//   apply   REPO ANSWERS.json --confirm DIGEST   사용자가 본 구성안(digest)과 같을 때만 팀 파일을 쓴다
//
// 나눈 일: 스크립트는 사실 확인(무엇이 설치됐나), 검증, 쓰기를 맡는다. 리드는 detect가 낸 질문을 사용자에게 묻고 답을 전한다.
// 스크립트가 알 수 없는 것만 묻는다: 어떤 구독을 쓰고 언제 끊는지, agy를 어떤 인증으로 쓰는지, 무엇을 우선하는지.
// 팀 파일은 누가 리뷰할 수 있는지를 정하는 운영자 파일이다. 그래서 apply는 방금 보여 준 구성안의 digest를 요구한다:
// 리드가 사용자에게 보여 주지 않은 구성을 쓸 수 없고, 답이 바뀌면 digest도 바뀐다. 보안 완화와 리드 선택은 여기서도 못 한다.
//
// 답(ANSWERS.json):
//   {"clis": {"codex": {"use": true}, "grok": {"use": true, "until": "2027-01-05"}, "claude": {"use": true},
//             "agy": {"use": false}},
//    "priority": "balanced" | "speed",
//    "members": {"sol": {"model": "gpt-6.2-sol"}, "haiku": {"enabled": false}}}
//   - clis: 설치된 CLI마다 답이 있어야 한다. until은 그 구독을 쓰는 마지막 날이다.
//   - agy를 쓰면 auth가 필요하다: "api-key"(API 키·Vertex), "personal"(개인 요금제 로그인). personal은 약관 위반 보고가 있어
//     끈다. 그래도 쓰려면 accept_tos_risk:true.
//   - members: 일꾼별로 끄거나(enabled:false) 모델·강도·자리를 정한다. 적지 않은 모델은 내장 기본값을 따른다.
import fs from 'node:fs';
import crypto from 'node:crypto';
import {config,REVIEWERS} from './executor-config.mjs';
import {MEMBERS} from './member-registry.mjs';
import {memberFamily} from './model-registry.mjs';
import {installationRoster} from './installation.mjs';
import {teamFilePath,loadTeam,validateTeam,writeTeam,teamDrift,teamExpiry,enabledMembers,validDate,dateKey,PACED_DEFAULTS,TEAM_FILE_VERSION} from './team-file.mjs';
import {SEATS,suspension} from './worker-pacing.mjs';

// 구독 단위는 CLI다. 일꾼 명단에서 CLI 이름을 뽑는다.
const CLIS=[...new Set(Object.values(MEMBERS).map(m=>m.binary))];
import {repo} from './artifact.mjs';
import {isMain} from './platform.mjs';
import {printError} from './cli.mjs';

const fail=(code,message)=>Object.assign(Error(`${code}: ${message}`),{code});
const plain=v=>v&&typeof v==='object'&&!Array.isArray(v);
export const PRIORITIES=['balanced','speed'];
export const AGY_AUTH=['api-key','personal'];
const CLI_KEYS=['use','until','auth','accept_tos_risk'];
const MEMBER_KEYS=['enabled','model','reasoning_effort','seats'];
const ANSWER_KEYS=['clis','priority','members'];

// CLI 하나가 여러 일꾼을 낸다(codex: luna·terra·sol). 구독은 CLI 단위라 질문도 CLI 단위다.
export const membersOf=cli=>REVIEWERS.filter(n=>MEMBERS[n].binary===cli);

// 팀 파일을 뺀 설정으로 본다. 팀 파일이 이미 끈 일꾼도 설치돼 있으면 다시 고를 수 있어야 한다.
const baseConfig=root=>config(root,{teamFile:null});

function inventory(root,{probe}={}) {
 const base=baseConfig(root);
 const roster=probe?installationRoster(base,probe):installationRoster(base);
 const clis=Object.fromEntries(CLIS.map(cli=>{
  const members=membersOf(cli).map(n=>{const r=roster.find(x=>x.member===n);return {member:n,installed:r?.installed===true,...(r?.installed?{}:{reason:r?.reason??'not installed'}),role:MEMBERS[n].role,implements:MEMBERS[n].implement};});
  const blocked=suspension(cli);
  return [cli,{installed:members.some(m=>m.installed),members,...(blocked?{suspended:{at:blocked.at}}:{})}];
 }));
 return {base,roster,clis};
}

function currentTeam(file,roster,now) {
 if(!file)return {path:null,exists:false,off:true};
 if(!fs.existsSync(file))return {path:file,exists:false};
 try{
  const team=loadTeam(file);
  return {path:file,exists:true,team,enabled:enabledMembers(team),reviewers:team.reviewers??null,drift:teamDrift(team,roster),...teamExpiry(team,now),
   interviewed_at:team.interview?.at??null};
 }catch(e){return {path:file,exists:true,error:e.message};}
}

// 사용자에게 물을 것. 설치된 CLI만 묻는다. 문장은 리드가 사용자의 언어로 옮긴다.
function questions(clis) {
 const out=[];
 for(const [cli,c] of Object.entries(clis)){
  if(!c.installed)continue;
  const names=c.members.filter(m=>m.installed).map(m=>m.member).join(', ');
  out.push({id:`clis.${cli}.use`,ask:`Use the ${cli} CLI on this machine (workers: ${names})?`,answer:'true | false'});
  out.push({id:`clis.${cli}.until`,ask:`If the ${cli} subscription ends on a known date, what is the last day to use it?`,answer:'YYYY-MM-DD, or leave out',when:`clis.${cli}.use is true`});
  if(cli==='agy')out.push({id:'clis.agy.auth',ask:'How does agy sign in on this machine?',answer:AGY_AUTH.join(' | '),when:'clis.agy.use is true',
   note:'Google staff have said that another agent driving agy on a personal-plan login breaks the Antigravity terms and can suspend the account (README, references/worker-pacing.md). "personal" is proposed as disabled unless the user sets accept_tos_risk.'});
 }
 out.push({id:'priority',ask:'What matters more for this machine: balanced, or speed (keeps the slowest reviewer out of the review seat)?',answer:PRIORITIES.join(' | '),default:'balanced'});
 return out;
}

export function detect(root,{teamFile=teamFilePath(),now=new Date(),probe}={}) {
 root=repo(root);
 const {roster,clis}=inventory(root,{probe});
 const current=currentTeam(teamFile,roster,now);
 const reasons=[];
 if(current.off)reasons.push('the team file is turned off (HF_TEAM_FILE=off)');
 else if(!current.exists)reasons.push('no team file on this machine yet');
 else if(current.error)reasons.push('the team file is invalid: '+current.error);
 else{
  if(current.drift.enabled_not_installed.length)reasons.push('enabled but not installed: '+current.drift.enabled_not_installed.join(', '));
  if(current.drift.installed_not_enabled.length&&!current.interviewed_at)reasons.push('installed but never decided: '+current.drift.installed_not_enabled.join(', '));
  if(current.expired.length)reasons.push('past their until date: '+current.expired.map(e=>`${e.member} (${e.until})`).join(', '));
  if(current.expiring.length)reasons.push('until date within a week: '+current.expiring.map(e=>`${e.member} (${e.until})`).join(', '));
 }
 const {team:_,...shown}=current;
 return {today:dateKey(now),team_file:shown,clis,
  interview:{needed:!current.off&&reasons.length>0,reasons},
  questions:questions(clis),
  answers_template:{clis:Object.fromEntries(Object.entries(clis).filter(([,c])=>c.installed).map(([cli])=>[cli,{use:true,...(cli==='agy'?{auth:'api-key'}:{})}])),priority:'balanced',members:{}},
  next_action:'Ask the user the questions (only those whose "when" holds), write the answers to a JSON file, run `team.mjs propose REPO ANSWERS.json`, show the user the proposal, and run `team.mjs apply REPO ANSWERS.json --confirm DIGEST` only after they agree.'};
}

export function validateAnswers(a,clis,now=new Date()) {
 if(!plain(a))throw fail('TEAM_ANSWERS','answers must be a JSON object');
 const extra=Object.keys(a).filter(k=>!ANSWER_KEYS.includes(k));
 if(extra.length)throw fail('TEAM_ANSWERS','unknown keys '+extra.join(', '));
 if(!plain(a.clis))throw fail('TEAM_ANSWERS','clis must be an object keyed by CLI name');
 const today=dateKey(now);
 for(const [cli,c] of Object.entries(a.clis)){
  if(!clis[cli])throw fail('TEAM_ANSWERS',`unknown CLI ${cli} (known: ${Object.keys(clis).join(', ')})`);
  if(!plain(c)||typeof c.use!=='boolean')throw fail('TEAM_ANSWERS',`clis.${cli}.use must be true or false`);
  const unknown=Object.keys(c).filter(k=>!CLI_KEYS.includes(k));
  if(unknown.length)throw fail('TEAM_ANSWERS',`clis.${cli} has unknown keys ${unknown.join(', ')}`);
  if(c.until!==undefined){
   if(!validDate(c.until))throw fail('TEAM_ANSWERS',`clis.${cli}.until must be a date like 2027-01-31`);
   if(c.until<today)throw fail('TEAM_ANSWERS',`clis.${cli}.until (${c.until}) is already past; answer use:false instead`);
   if(!c.use)throw fail('TEAM_ANSWERS',`clis.${cli}.until has no effect when use is false`);
  }
  if(cli!=='agy'&&(c.auth!==undefined||c.accept_tos_risk!==undefined))throw fail('TEAM_ANSWERS',`clis.${cli}: auth and accept_tos_risk apply to agy only`);
  if(cli==='agy'&&c.use){
   if(!AGY_AUTH.includes(c.auth))throw fail('TEAM_ANSWERS',`clis.agy.auth must be one of ${AGY_AUTH.join(', ')} when agy is used`);
   if(c.accept_tos_risk!==undefined&&typeof c.accept_tos_risk!=='boolean')throw fail('TEAM_ANSWERS','clis.agy.accept_tos_risk must be true or false');
  }
 }
 // 설치된 CLI마다 답이 있어야 한다. 빠진 CLI를 조용히 켜거나 끄지 않는다.
 const missing=Object.keys(clis).filter(cli=>clis[cli].installed&&!a.clis[cli]);
 if(missing.length)throw fail('TEAM_ANSWERS','no answer for installed CLI: '+missing.join(', '));
 if(a.priority!==undefined&&!PRIORITIES.includes(a.priority))throw fail('TEAM_ANSWERS','priority must be one of '+PRIORITIES.join(', '));
 if(a.members!==undefined){
  if(!plain(a.members))throw fail('TEAM_ANSWERS','members must be an object');
  for(const [name,m] of Object.entries(a.members)){
   if(!MEMBERS[name])throw fail('TEAM_ANSWERS',`unknown member ${name}`);
   const unknown=plain(m)?Object.keys(m).filter(k=>!MEMBER_KEYS.includes(k)):['(not an object)'];
   if(unknown.length)throw fail('TEAM_ANSWERS',`members.${name} has unknown keys ${unknown.join(', ')}`);
   if(m.enabled!==undefined&&typeof m.enabled!=='boolean')throw fail('TEAM_ANSWERS',`members.${name}.enabled must be true or false`);
  }
 }
 return a;
}

const digestOf=team=>crypto.createHash('sha256').update(JSON.stringify({members:team.members,reviewers:team.reviewers??null})).digest('hex').slice(0,16);

export function propose(root,answers,{teamFile=teamFilePath(),now=new Date(),probe}={}) {
 root=repo(root);
 const {base,roster,clis}=inventory(root,{probe});
 validateAnswers(answers,clis,now);
 const priority=answers.priority??'balanced';
 const members={},reasons={},warnings=[];
 for(const [cli,c] of Object.entries(clis))for(const m of c.members){
  const name=m.member,a=answers.clis[cli],own=answers.members?.[name]??{};
  let enabled=true,why;
  if(!m.installed){enabled=false;why=m.reason;}
  else if(c.suspended){enabled=false;why=`${cli} is blocked on this machine after an account suspension report (${c.suspended.at}); clear it with setup-doctor --clear-suspension ${cli}`;}
  else if(!a.use){enabled=false;why=`the user does not use ${cli} on this machine`;}
  else if(cli==='agy'&&a.auth==='personal'&&a.accept_tos_risk!==true){enabled=false;why='agy signs in with a personal-plan login; another agent driving it breaks the Antigravity terms (set accept_tos_risk to use it anyway)';}
  else if(own.enabled===false){enabled=false;why='turned off by the user';}
  else why=a.until?`in use until ${a.until}`:'installed and in use';
  if(!enabled){
   if(own.model!==undefined||own.reasoning_effort!==undefined||own.seats!==undefined||own.enabled===true)
    throw fail('TEAM_ANSWERS',`members.${name} cannot be configured: ${why}`);
   members[name]={enabled:false,note:why};reasons[name]=why;continue;
  }
  const seats=own.seats??(cli==='agy'?PACED_DEFAULTS.antigravity.seats:priority==='speed'&&name==='grok'?SEATS.filter(s=>s!=='review'):undefined);
  members[name]={enabled:true,...(own.model!==undefined?{model:own.model}:{}),...(own.reasoning_effort!==undefined?{reasoning_effort:own.reasoning_effort}:{}),
   ...(seats?{seats:[...seats]}:{}),...(cli==='agy'?{min_interval_s:PACED_DEFAULTS.antigravity.min_interval_s}:{}),...(a.until?{until:a.until}:{})};
  reasons[name]=why+(priority==='speed'&&name==='grok'&&!own.seats?'; kept out of the review seat for speed (its review runs at xhigh)':'');
  if(cli==='agy'&&a.auth==='personal')warnings.push('agy is enabled on a personal-plan login at the user\'s request; Google has suspended accounts for this');
  if(cli==='agy'&&a.auth==='api-key')warnings.push('agy is enabled for API-key sign-in; HyperFusion does not verify which login agy actually uses, so run /logout in agy first');
 }
 // 리뷰어 순서는 저장소 기본 순서를 따르고, 켜져 있고 리뷰 자리가 있는 일꾼만 남긴다.
 const canReview=n=>members[n]?.enabled&&(!members[n].seats||members[n].seats.includes('review'));
 const reviewers=[...new Set([...base.review.reviewers,...REVIEWERS])].filter(canReview);
 const team={version:TEAM_FILE_VERSION,generated_at:new Date(now).toISOString(),
  note:'Written by scripts/team.mjs from an interview. Change it by running the interview again (team.mjs detect), or edit by hand and rerun setup-doctor.',
  members,...(reviewers.length?{reviewers}:{}),interview:{at:new Date(now).toISOString(),answers}};
 const on=Object.keys(members).filter(n=>members[n].enabled);
 const implementers=on.filter(n=>MEMBERS[n].implement&&(!members[n].seats||members[n].seats.includes('implement')));
 if(!implementers.length)throw fail('TEAM_EMPTY','these answers leave no implementing worker; at least one installed CLI has to be used');
 if(!reviewers.length)throw fail('TEAM_EMPTY','these answers leave no reviewer; a worker with the review seat has to stay on');
 validateTeam(team,'proposal');
 const families=[...new Set(reviewers.map(n=>memberFamily(n,members[n].model)))];
 if(families.length<2)warnings.push(`every reviewer is from one model family (${families[0]}); a lead from that family has no independent reviewer on this machine`);
 const soon=teamExpiry(team,now).expiring;
 if(soon.length)warnings.push('until date within a week: '+soon.map(e=>`${e.member} (${e.until})`).join(', '));
 const current=currentTeam(teamFile,roster,now);
 const before=current.team?new Set(enabledMembers(current.team)):null;
 const changes=before?{enable:on.filter(n=>!before.has(n)),disable:[...before].filter(n=>!on.includes(n)),
  reviewers_before:current.team.reviewers??null,reviewers_after:reviewers}:{first_team_file:true};
 const digest=digestOf(team);
 return {team_file:teamFile,priority,enabled:on,implementers,reviewers,
  members:Object.fromEntries(Object.keys(members).map(n=>[n,{...members[n],cli:MEMBERS[n].binary,why:reasons[n]}])),
  changes,warnings,digest,team,
  next_action:`Show the user who is on and off with the reasons, the reviewer order, the changes and every warning. After they agree, run: team.mjs apply REPO ANSWERS.json --confirm ${digest}`};
}

export function apply(root,answers,{confirm,teamFile=teamFilePath(),now=new Date(),probe}={}) {
 if(!teamFile)throw fail('TEAM_FILE_OFF','HF_TEAM_FILE=off; set a path to write a team file');
 const p=propose(root,answers,{teamFile,now,probe});
 if(confirm!==p.digest)throw fail('TEAM_CONFIRM_MISMATCH',`--confirm must be the digest of the proposal the user saw (now ${p.digest}). Run propose again and show it to the user before applying`);
 const replaced=fs.existsSync(teamFile);
 writeTeam(teamFile,p.team,{force:true,backup:true});
 return {status:'written',team_file:teamFile,...(replaced?{backup:teamFile+'.bak'}:{}),enabled:p.enabled,reviewers:p.reviewers,warnings:p.warnings,
  next_action:'New tasks use this team from the next init. A task that is already running keeps the team it started with.'};
}

if(isMain(import.meta.url)){
 try{
  const [cmd,root,...rest]=process.argv.slice(2);
  const flag=name=>{const i=rest.indexOf(name);return i>=0?rest[i+1]:undefined;};
  const file=rest.find((a,i)=>!a.startsWith('--')&&rest[i-1]!=='--confirm');
  const answers=()=>{if(!file)throw fail('TEAM_ANSWERS','give the answers file: team.mjs '+cmd+' REPO ANSWERS.json');return JSON.parse(fs.readFileSync(file,'utf8').replace(/^﻿/,''));};
  let out;
  if(cmd==='detect'&&root)out=detect(root);
  else if(cmd==='propose'&&root){const {team:_,...shown}=propose(root,answers());out=shown;}
  else if(cmd==='apply'&&root)out=apply(root,answers(),{confirm:flag('--confirm')});
  else throw Error('Usage: team.mjs detect REPO | propose REPO ANSWERS.json | apply REPO ANSWERS.json --confirm DIGEST');
  console.log(JSON.stringify(out,null,2));
 }catch(e){printError(e);}
}

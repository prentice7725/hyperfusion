// 라운드 작성자 기준의 리뷰 계획. 모델 호출은 하지 않는다.
// 최소 원칙은 하나다: 라운드를 구현한 모델은 그 라운드를 리뷰하지 않는다.
// 계획은 기본 리뷰어와 자리 수를 정한다. 한도·장애로 기본 리뷰어가 못 하면 리드가 사유를 적고 다른 모델로 바꿔 끼운다.
// 저장소 설정이나 워커 JSON은 자리 수를 줄이거나 리뷰어를 바꾸지 못한다. 최종 판정은 언제나 리드다.

import {EXECUTORS,externalFirst,taskExecutorOptions,automaticImplementer,grantOnly} from './executor-config.mjs';
import {vendorOf,MEMBERS} from './member-registry.mjs';
import {vendorAllowed} from './vendor-policy.mjs';
import {independent,UNKNOWN} from './model-registry.mjs';
import {compose,familyReviewPlan,FAMILY_RULES_POLICY} from './team-composer.mjs';
import {apexMember,specialistMember,reservedMembers,compatibleLead,upperLead} from './team-roles.mjs';

export const CRITICALITIES=['standard','important','apex'];
export const ASSIGNMENT_STRATEGIES=['external_primary','dual_review','sonnet_implementation','sol_apex'];
const OWNERS=['grok','antigravity','haiku','luna','terra','sonnet','sol','opus','lead'];

// 이름을 받아 적기만 하면 승인된 것처럼 보이므로 아직 거절한다.
const LATER=['explicit_repair'];
// 기본 리뷰어의 강도. 바꿔 낀 리뷰어도 같은 값을 쓰고, 표에 없으면 설정값을 쓴다.
// 리뷰 자리는 구현 강도와 따로 간다: Sol xhigh, Sonnet max, Grok xhigh(구현은 Sonnet medium, Grok medium).
export const REVIEW_EFFORT={sol:'xhigh',sonnet:'max',grok:'xhigh'};
export const PAIRED_REVIEW_POLICY='cross-vendor-pairs-v1';
export const LEGACY_REVIEW_POLICY='legacy-v1';
// 비 Claude 리드의 일반 규칙. 배정에 기록된 팀(리드 모델·후보)으로 다시 계산한다.
export {FAMILY_RULES_POLICY};
const POLICIES=[PAIRED_REVIEW_POLICY,LEGACY_REVIEW_POLICY,FAMILY_RULES_POLICY];
// 같은 회사 모델끼리의 리뷰는 허용하되 교차 검증이 약하다는 표시를 남긴다.
export const sameFamily=(a,b)=>!!vendorOf(a)&&vendorOf(a)===vendorOf(b);

export function planReview(owner,assignment={review_policy:PAIRED_REVIEW_POLICY},{risk=[]}={}) {
 const {criticality='standard',strategy='external_primary',review_policy=LEGACY_REVIEW_POLICY}=assignment??{};
 if(!POLICIES.includes(review_policy))throw Error('ADAPTIVE_REVIEW: unknown review policy');
 if(!OWNERS.includes(owner))throw Error('ADAPTIVE_REVIEW: unknown round owner '+owner);
 if(!CRITICALITIES.includes(criticality))throw Error('ADAPTIVE_REVIEW: task_criticality must be standard, important, or apex');
 if(!ASSIGNMENT_STRATEGIES.includes(strategy))throw Error('ADAPTIVE_REVIEW: assignment_strategy is not enabled');
 if(review_policy===FAMILY_RULES_POLICY)return familyPlan(owner,assignment,{criticality,strategy,risk});
 // 이중 리뷰는 Grok/AGY에 대해서만 Sol+Sonnet이다. Luna/Haiku의 독립성 규칙을 숫자 맞추기로 깨지 않는다.
 // 위험 경로(risk_paths)를 건드린 라운드는 기록된 등급과 상관없이 중요 작업처럼 리뷰한다. 등급 기록은 바꾸지 않는다.
 const raised=criticality==='important'||criticality==='apex'||strategy==='dual_review'||risk.length>0;
 const paired=review_policy===PAIRED_REVIEW_POLICY;
 const dual=raised&&(paired?!['sol','lead'].includes(owner):(owner==='grok'||owner==='antigravity'));
 let reviewers;
 // OpenAI 일꾼(Luna·Terra)은 Sol과 같은 계열이라 Sonnet이 첫 자리다.
 const openai=owner==='luna'||owner==='terra';
 if(dual&&paired)reviewers=owner==='grok'?['sol','sonnet']:openai?['sonnet','grok']:['sol','grok'];
 else if(dual)reviewers=openai?['sonnet','grok']:['sol','sonnet'];
 else if(openai)reviewers=['sonnet'];
 else if(owner==='sol')reviewers=['lead'];
 else reviewers=['sol'];
 if(reviewers.includes(owner))throw Error('ADAPTIVE_REVIEW: self-review is refused');
 if(openai&&reviewers.includes('sol'))throw Error('ADAPTIVE_REVIEW: Sol cannot independently review '+(owner==='luna'?'Luna':'Terra'));
 if(owner==='haiku'&&reviewers.includes('sonnet'))throw Error('ADAPTIVE_REVIEW: Sonnet cannot replace Sol for a Haiku round');
 if(owner==='sonnet'&&reviewers.includes('sonnet'))throw Error('ADAPTIVE_REVIEW: Sonnet cannot review its own round');
 return {owner,criticality,strategy,review_policy,reviewers,effort:reviewEffort(reviewers,{deepGrok:paired&&dual}),risk:[...risk]};
}

export function reviewEffort(reviewers,{deepGrok=false}={}) {
 return {...Object.fromEntries(reviewers.filter(e=>REVIEW_EFFORT[e]).map(e=>[e,REVIEW_EFFORT[e]])),
  ...(deepGrok&&reviewers.includes('grok')?{grok:'xhigh'}:{})};
}

// 배정에 기록된 팀으로 family-rules-v1 계획을 만든다. 계열 표(families)를 계획에 실어 자리 검사가 같은 값을 쓰게 한다.
export const teamOfAssignment=assignment=>compose({lead:{model:assignment?.team?.lead_model},candidates:assignment?.team?.candidates??[]});
function familyPlan(owner,assignment,{criticality,strategy,risk}) {
 const team=teamOfAssignment(assignment);
 const p=familyReviewPlan(team,owner,{criticality,strategy,risk});
 const families={lead:team.lead.family,...Object.fromEntries(Object.entries(team.members).map(([n,m])=>[n,m.family]))};
 return {owner,criticality,strategy,review_policy:FAMILY_RULES_POLICY,reviewers:p.reviewers,effort:p.effort,risk:[...risk],families,seat_reason:p.seat_reason};
}
// 계획에 계열 표가 있으면 그것으로, 없으면 지금처럼 CLI 회사로 같은 계열인지 본다.
const familyIn=(plan,e)=>plan.families?(plan.families[e]??UNKNOWN):vendorOf(e);
export const sameFamilyIn=(plan,a,b)=>plan.families?!independent(familyIn(plan,a),familyIn(plan,b)):sameFamily(a,b);

// 이번 위임에서 채울 자리와 리뷰어. 이미 끝난 리뷰(kept)는 다시 돌리지 않는다. 실패한 리뷰어는 기본값에서 빠지고, 다시 쓰려면 이름을 적는다.
// 기본 리뷰어가 아닌 모델을 넣으면 substitution_reason이 필요하다. 작성자 자신과 리드는 위임 리뷰어가 될 수 없다.
// reviewed는 이 라운드에 이미 판정을 낸 리뷰어 전체(교체된 반려 포함)다. 같은 모델에게 다시 묻지 않는다.
export function panelSeats(plan,{asked,kept=[],reviewed=[],failed=[],reason}={}) {
 const owner=plan.owner;
 const seats=plan.reviewers.length-kept.length;
 if(seats<=0)throw Error('ADAPTIVE_REVIEW: mandatory review already finished for this round');
 const defaults=plan.reviewers.filter(e=>!kept.includes(e)&&!failed.includes(e));
 const picks=asked===undefined?defaults:asked;
 if(!Array.isArray(picks)||picks.some(e=>typeof e!=='string'))throw Error('ADAPTIVE_REVIEW: executors must be a list of reviewer names');
 if(picks.length!==seats){
  const avoid=[owner,...kept].filter((e,i,a)=>a.indexOf(e)===i).join(', ');
  throw Error(`ADAPTIVE_REVIEW: ${seats} reviewer(s) needed; name executors other than ${avoid}${failed.length?' (failed: '+failed.join(', ')+')':''} with substitution_reason`);
 }
 if(new Set(picks).size!==picks.length)throw Error('ADAPTIVE_REVIEW: reviewers must be distinct');
 if(picks.includes(owner))throw Error('ADAPTIVE_REVIEW: self-review is refused; '+owner+' implemented this round');
 if(picks.includes('lead'))throw Error('ADAPTIVE_REVIEW: the lead is not a delegated reviewer; use lead-decision');
 const reused=picks.filter(e=>kept.includes(e)||reviewed.includes(e));
 if(reused.length)throw Error('ADAPTIVE_REVIEW: already reviewed this round: '+reused.join(', '));
 const substitutes=picks.filter(e=>!plan.reviewers.includes(e));
 const why=typeof reason==='string'?reason.trim():'';
 if(substitutes.length&&!why)throw Error('ADAPTIVE_REVIEW: substitution_reason is required to replace the planned reviewer ('+plan.reviewers.join(', ')+')');
 if(plan.review_policy===PAIRED_REVIEW_POLICY||plan.review_policy===FAMILY_RULES_POLICY){
  const all=[...kept,...picks];
  if(all.some(e=>sameFamilyIn(plan,e,owner)))throw Error('ADAPTIVE_REVIEW: same-vendor review cannot fill an independent seat');
  if(all.some((e,i)=>all.slice(0,i).some(o=>sameFamilyIn(plan,e,o))))throw Error('ADAPTIVE_REVIEW: paired reviewers must use distinct vendors');
 }
 return {reviewers:picks,effort:reviewEffort(picks,{deepGrok:plan.review_policy===PAIRED_REVIEW_POLICY&&plan.reviewers.length>1}),substitutes,substitution_reason:substitutes.length?why:null,kept:[...kept]};
}

// 계획한 자리 수만큼 작성자와 다른 모델이 같은 digest에서 pass했는지. 이름이 아니라 자리로 센다.
export function reviewCoverage(plan,records,digest) {
 const passed=[...new Set((records??[]).filter(r=>r?.ok&&r.verdict==='pass'&&r.digest===digest&&r.executor!==plan.owner).map(r=>r.executor))];
 const substitutes=passed.filter(e=>!plan.reviewers.includes(e));
 const gaps=plan.reviewers.filter(e=>e!=='lead'&&!passed.includes(e)).slice(substitutes.length);
 const same_family=passed.filter(e=>sameFamilyIn(plan,e,plan.owner));
 return {covered:gaps.length===0&&passed.length>=plan.reviewers.filter(e=>e!=='lead').length,passed,substitutes,gaps,same_family};
}

// 컨트롤러가 init에서만 남기는 배정. 브리프나 저장소 설정으로 다시 읽지 않는다.
export function takeAssignment(configuration,input) {
 if(input?.review_policy!==undefined)throw Error('ADAPTIVE_REVIEW: review_policy is a controller record, not a brief field');
 const adaptive=configuration?.review?.strategy==='lead-gated-adaptive';
 const present=['task_criticality','assignment_strategy','assignment_reason'].filter(k=>input?.[k]!==undefined);
 if(!adaptive){
  if(present.length)throw Error('ADAPTIVE_REVIEW: task_criticality requires review.strategy lead-gated-adaptive');
  // 계열 규칙을 집행하는 것은 adaptive 리뷰뿐이다. 비 adaptive 위임 리뷰는 자기 리뷰만 막는다.
  if(!compatibleLead(configuration))throw Error('ADAPTIVE_REVIEW: a non-Claude lead requires review.strategy lead-gated-adaptive');
  return null;
 }
 if(LATER.includes(input.assignment_strategy))throw Error('ADAPTIVE_REVIEW: '+input.assignment_strategy+' is not enabled in this phase');
 const criticality=input.task_criticality??'standard';
 const strategy=input.assignment_strategy??'external_primary';
 if(!CRITICALITIES.includes(criticality))throw Error('ADAPTIVE_REVIEW: task_criticality must be standard, important, or apex');
 if(!ASSIGNMENT_STRATEGIES.includes(strategy))throw Error('ADAPTIVE_REVIEW: assignment_strategy must be external_primary, dual_review, sonnet_implementation, or sol_apex');
 if(strategy==='sonnet_implementation'&&criticality!=='important')throw Error('ROLE_GATE: sonnet_implementation requires task_criticality important');
 if(strategy==='sol_apex'&&criticality!=='apex')throw Error('ROLE_GATE: sol_apex requires task_criticality apex');
 const reason=input.assignment_reason??'controller assignment at init';
 if(typeof reason!=='string'||!reason.trim())throw Error('ADAPTIVE_REVIEW: assignment_reason must be text');
 delete input.task_criticality;delete input.assignment_strategy;delete input.assignment_reason;
 // sonnet_implementation은 전문가 자리, sol_apex는 외부 최상위 자리다. 누가 그 자리인지는 리드 계열이 정한다(Opus 리드면 Sonnet·Sol).
 const authorized_implementer=strategy==='sonnet_implementation'?specialistMember(configuration):strategy==='sol_apex'?apexMember(configuration):null;
 if((strategy==='sonnet_implementation'||strategy==='sol_apex')&&!authorized_implementer)throw Error('ROLE_GATE: '+strategy+' has no eligible member for this lead');
 const base={criticality,strategy,reason:reason.trim(),revision:1,final_decider:'lead',set_by:'controller',authorized_implementer};
 // 비 Claude 리드와 Opus보다 위 Claude 리드(Fable)는 일반 규칙(family-rules-v1)으로 리뷰한다. Fable 리드에서는 Opus가 리뷰·전문가 자리에 든다. 팀(리드 모델·후보)을 기록해 이후 계산이 같은 값을 쓰게 한다.
 if(!compatibleLead(configuration)||upperLead(configuration)){
  const candidates=Object.keys(MEMBERS).filter(n=>vendorAllowed(configuration,n)&&(configuration?.external?.available?.includes(n)||configuration?.review?.reviewers?.includes(n)));
  const team={lead_model:configuration.lead_model,candidates};
  compose({lead:{model:team.lead_model},candidates});
  return {...base,review_policy:FAMILY_RULES_POLICY,team};
 }
 // Preserve approved installations without Grok (e.g. the Claude+Codex preset).
 // A missing binary in a Grok-enabled team is still an error, never a downgrade.
 const grokEnabled=vendorAllowed(configuration,'grok')&&(configuration?.external?.available?.includes('grok')||configuration?.review?.reviewers?.includes('grok'));
 return {...base,review_policy:grokEnabled?PAIRED_REVIEW_POLICY:LEGACY_REVIEW_POLICY};
}

export function sameAssignment(recorded,current) {
 if(!recorded||!current)return false;
 return recorded.criticality===current.criticality&&recorded.strategy===current.strategy
  &&recorded.revision===current.revision&&recorded.reason===current.reason
  &&recorded.final_decider===current.final_decider&&recorded.set_by===current.set_by
  &&(recorded.review_policy??LEGACY_REVIEW_POLICY)===(current.review_policy??LEGACY_REVIEW_POLICY)
  &&(recorded.authorized_implementer??null)===(current.authorized_implementer??null)
  &&JSON.stringify(recorded.team??null)===JSON.stringify(current.team??null);
}

// 구현 승인은 라운드가 끝나면 만료된다. 저장소 설정이나 워커 JSON에는 만들지 않는다.
// 강도·sandbox는 일꾼 CLI의 성질이다. Codex의 Sol은 평소 읽기 전용이라 승인 라운드에만 workspace-write를 연다.
export const grantProfile=executor=>executor==='sol'
 ?{effort:'medium',sandbox:'workspace-write'}
 :{effort:'high',sandbox:null};
export function makeGrant({executor,strategy,criticality,reason,revision}) {
 return {revision,executor,role:'implement',strategy,criticality,reason,round:null,set_by:'controller',...grantProfile(executor)};
}

export function initialGrant(assignment) {
 if(assignment?.strategy==='sonnet_implementation'||assignment?.strategy==='sol_apex')return makeGrant({executor:assignment.authorized_implementer,strategy:assignment.strategy,criticality:assignment.criticality,reason:assignment.reason,revision:1});
 return null;
}
const SPECIALIST_STRATEGIES=['sonnet_implementation','reassign_to_sonnet'];
const display=name=>name[0].toUpperCase()+name.slice(1);

export function sameGrant(recorded,grant) {
 if(!recorded||!grant||recorded.round!=null)return false;
 const fields=['revision','executor','role','strategy','criticality','reason','effort','sandbox','set_by'];
 return fields.every(k=>recorded[k]===grant[k]);
}

// 옵트인 작업에서 grant 전용 일꾼(Opus 리드면 Sol) 구현은 소모되지 않은 컨트롤러 승인이 있을 때만 연다.
// A급 Sonnet은 승인 없이 구현하지만, 리드가 연 승인(중요 작업·재배정)이 있으면 그 라운드가 승인을 소모하고 승인의 강도로 돈다.
export function assertImplementRound(state,owner) {
 const c=state?.configuration;
 if(c?.review?.strategy!=='lead-gated-adaptive'){
  if(externalFirst(c)&&grantOnly(c).includes(owner))throw Error('ROLE_GATE: '+owner+' requires adaptive controller authorization');
  return null;
 }
 const grant=state.implement_grant;
 const open=grant&&grant.executor===owner&&grant.role==='implement'&&grant.round==null&&grant.set_by==='controller';
 if(!grantOnly(c).includes(owner)&&!open)return null;
 if(!open)throw Error(`ROLE_GATE: ${owner} needs an unconsumed controller implement grant`);
 const profile=grantProfile(owner);
 if(owner===apexMember(c)&&!(grant.strategy==='sol_apex'&&grant.sandbox===profile.sandbox&&grant.criticality==='apex'&&grant.effort===profile.effort)){
  throw Error(`ROLE_GATE: ${display(owner)} implements only an APEX round`);
 }
 if(owner!==apexMember(c)&&!(owner===specialistMember(c)&&grant.effort===profile.effort&&(grant.sandbox??null)===profile.sandbox&&SPECIALIST_STRATEGIES.includes(grant.strategy))){
  throw Error(`ROLE_GATE: ${display(owner)} implements only an authorized important or reassigned round`);
 }
 if(grant.strategy==='sonnet_implementation'&&grant.criticality!=='important')throw Error('ROLE_GATE: sonnet_implementation requires task_criticality important');
 return grant;
}

// 실행 직전과 검증이 같은 강도와 sandbox를 다시 만들게 한다. 승인 없는 Sol은 여기서 쓰기가 되지 않는다.
export function implementDispatch(state,owner) {
 // 리드 설계가 기록된 작업이면 낮은 구현 강도(design-packet.mjs DESIGNED_EFFORT). 브리지 검증도 같은 state로 같은 값을 만든다.
 const options=taskExecutorOptions(state.configuration,owner,state.routing?.difficulty,{designed:!!state.design});
 const grant=state.implement_grant;
 const adaptive=state.configuration?.review?.strategy==='lead-gated-adaptive';
 const round=state.iteration??0;
 const active=!!(adaptive&&grant&&grant.executor===owner&&grant.role==='implement'&&grant.set_by==='controller'&&(grant.round==null||grant.round===round));
 // External-First: 운영자가 강도를 직접 적지 않은 Grok/AGY는 작업 난이도에 맞춘다.
 if(active&&grant.effort)options.reasoning_effort=grant.effort;
 // 평소 읽기 전용인 CLI(Codex의 Sol)에 쓰기를 여는 것은 승인된 자리의 grant뿐이다.
 const c=state.configuration;
 const opened=owner===apexMember(c)?grant?.strategy==='sol_apex'&&grant?.criticality==='apex':owner===specialistMember(c)&&SPECIALIST_STRATEGIES.includes(grant?.strategy);
 const apexGrant=!!(active&&grant.sandbox==='workspace-write'&&grantProfile(owner).sandbox==='workspace-write'&&opened);
 // 평소 리뷰 전용인 Claude 일꾼(Opus)에 쓰기를 여는 것도 승인된 자리의 grant뿐이다.
 const granted=!!(active&&opened);
 return {options,apexGrant,granted};
}

export function executionAllowed(state) {
 if(!state||state.phase!=='EXECUTING')return false;
 const owner=state.owner;
 const adaptive=state.configuration?.review?.strategy==='lead-gated-adaptive';
 const grant=state.implement_grant;
 const c=state.configuration;
 const held=!!(grant&&grant.executor===owner&&grant.round===state.iteration&&grant.role==='implement');
 if(owner===apexMember(c)){
  return !!(adaptive&&held&&grant.strategy==='sol_apex'&&grant.sandbox===grantProfile(owner).sandbox);
 }
 const gated=grantOnly(c).includes(owner);
 if(!EXECUTORS.includes(owner)&&!gated)return false;
 if(reservedMembers(c).includes(owner)&&!automaticImplementer(c,owner)&&!explicitImplementation(state,owner))return false;
 if(adaptive&&gated)return held;
 // External-First만 켜진 작업에는 grant 장치가 없다. grant 전용 일꾼의 구현 라운드를 열 수 없다.
 if(!adaptive&&gated&&externalFirst(c))return false;
 return true;
}

export function explicitImplementation(state,owner) {
 return (state.routing?.mode==='explicit'&&state.initial_executor===owner)
  ||(state.lead_decision?.next_executor===owner)
  ||(state.implementation_selection?.executor===owner&&state.implementation_selection?.source==='explicit');
}

export function samePlan(recorded,current) {
 if(!recorded||!current)return false;
 if(JSON.stringify(recorded.risk??[])!==JSON.stringify(current.risk??[]))return false;
 const reviewers=recorded.reviewers??[];
 return recorded.owner===current.owner&&recorded.criticality===current.criticality&&recorded.strategy===current.strategy
  &&(recorded.review_policy??LEGACY_REVIEW_POLICY)===(current.review_policy??LEGACY_REVIEW_POLICY)
  &&recorded.revision===current.revision&&JSON.stringify(recorded.effort)===JSON.stringify(current.effort)
  &&reviewers.length===current.reviewers.length&&reviewers.every((e,i)=>e===current.reviewers[i]);
}

// 한 명의 pass를 전원 pass로 세지 않는다. digest가 다르면 합의로 치지 않는다.
export function aggregateVerdicts(records) {
 if(!Array.isArray(records)||!records.length)return {status:'reviewer_failed'};
 if(records.some(r=>!r?.ok||!r.verdict))return {status:'reviewer_failed'};
 const digest=records[0].digest;
 if(!digest||records.some(r=>r.digest!==digest))return {status:'conflict'};
 const verdicts=new Set(records.map(r=>r.verdict));
 if(verdicts.size!==1)return {status:'conflict'};
 return {status:'unanimous',verdict:records[0].verdict,digest};
}

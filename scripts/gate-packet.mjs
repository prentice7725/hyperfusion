// Gate packet: what the lead needs to decide when autopilot stops at a lead gate, in one read-only view.
// No model call, no state change, no approval. Raw controller artifacts stay authoritative.
// Why: in the 2026-12-09 worker_brief large L01 runs the lead spent 87-93% of its tokens after autopilot stops,
// six to fourteen turns per stop, listing the task directory, parsing review and result JSON with node -e and
// reading the cited source lines with sed. Each turn re-reads a 100-190K context. This packet brings those
// pieces in the stop output so the lead can decide in one or two turns.
import fs from 'node:fs';
import path from 'node:path';
import {findingLedger,sourceLines} from './finding-ledger.mjs';
import {evidencePacket} from './evidence-index.mjs';
import {redactText} from './redaction.mjs';

const FINDING_LIMIT=8,EXCERPT_RADIUS=3,LINE_CHARS=240,HISTORY_LIMIT=6;
const SEVERITY_ORDER=['blocker','major','minor','nit'];
const mask=s=>redactText(String(s??''),{},{preserveLines:true});
const clip=(s,n)=>mask(s).slice(0,n);
const optional=(dir,name)=>{try{return JSON.parse(fs.readFileSync(path.join(dir,name),'utf8').replace(/^﻿/,''));}catch{return null;}};
const rank=severity=>{const i=SEVERITY_ORDER.indexOf(severity);return i<0?SEVERITY_ORDER.length:i;};

// The rule the lead applies to a not_converging gate. fusion-state returns it from consult-finish too.
export const NOT_CONVERGING_RULE='Judge each finding against the success criteria as written. If every item the brief names is met and the findings are further cases it does not name, pass and list them in follow_ups. Send it back only for a named item that is still unmet or a regression, and list those in unmet_stated_items. A finding is not a new case just because its trigger (a platform, a git setting, an encoding) goes unmentioned: if the words of the criterion cover the input (every file, any deletion, each round) and the finding shows ordinary input handled wrong, that named item is unmet. A finding raised in an earlier round too is usually a named item.';

const NOTE='Decide from this packet. Open a file only when a finding has no code excerpt or you need lines outside it; do not list the task directory or parse raw artifacts by hand. Do not write probe scripts to confirm a finding: send it back with its repro, and the next worker writes it as a failing test and reports it in repro_results (worker_report shows the last round\'s). The packet is not authoritative: every controller check still applies.';

// Lines around a finding, read only from a file that still matches the reviewed snapshot (sourceLines checks
// scope, symlinks, size, binary content and the post-N hash). Anything else gets a reason instead of code.
function excerpt(root,post,scope,file,line) {
 if(!file||!line)return {code:null,code_missing:'no file and line'};
 const lines=sourceLines(root,post,file,scope);
 if(!lines)return {code:null,code_missing:'file unreadable, out of scope or changed since the review'};
 if(line>lines.length)return {code:null,code_missing:`line ${line} is past the end (${lines.length} lines)`};
 const start=Math.max(1,line-EXCERPT_RADIUS),end=Math.min(lines.length,line+EXCERPT_RADIUS);
 const code=[];
 for(let n=start;n<=end;n++)code.push(`${n}${n===line?'>':':'} ${clip(lines[n-1],LINE_CHARS)}`);
 return {code};
}

function findings(root,state,dir) {
 const n=state.iteration,brief=optional(dir,`brief-${n}.json`)??optional(dir,'initial-brief.json'),scope=brief?.scope?.paths??[];
 const post=optional(dir,`post-${n}.json`);
 let ledger;
 try{ledger=findingLedger(state,dir);}catch{return {items:[],omitted:0,unavailable:'finding ledger unreadable'};}
 // Earlier rounds' findings per file: a repeat on the same file and criterion is the usual sign of a named item still unmet.
 const earlier=ledger.issues.flatMap(g=>g.observations).filter(o=>o.round<n);
 const rows=ledger.issues.flatMap(g=>g.observations.filter(o=>o.round===n&&!o.pending).map(o=>({g,o})))
  .sort((a,b)=>rank(a.o.severity)-rank(b.o.severity));
 const items=rows.slice(0,FINDING_LIMIT).map(({g,o})=>{
  const located=['original','unchanged','mapped'].includes(o.current_location?.status)?o.current_location.line:null;
  const line=located??o.line;
  const repeats=earlier.filter(e=>e.file&&e.file===o.file&&e.ac_ids.some(id=>o.ac_ids.includes(id))).map(e=>e.round);
  return {id:g.id,reviewer:o.reviewer,severity:o.severity,ac_ids:o.ac_ids,file:o.file,line,
   issue:clip(o.issue,600),...(o.suggestion?{suggestion:clip(o.suggestion,300)}:{}),...(o.repro?{repro:clip(o.repro,400)}:{}),...(o.evidence?{evidence:clip(o.evidence,300)}:{}),
   ...(repeats.length?{earlier_rounds_same_file_and_criterion:[...new Set(repeats)].sort((x,y)=>x-y)}:{}),
   ...excerpt(root,post,scope,o.file,line)};
 });
 return {items,omitted:Math.max(0,rows.length-items.length)};
}

function worker(dir,n) {
 const raw=optional(dir,`raw-result-${n}.json`);
 if(!raw)return null;
 const list=(v,k,len)=>Array.isArray(v)?v.filter(x=>typeof x==='string').slice(0,k).map(x=>clip(x,len)):[];
 const repro=Array.isArray(raw.repro_results)?raw.repro_results.slice(0,12).map(r=>({finding:clip(r?.finding,200),status:r?.status??null,test:clip(r?.test,200)})):[];
 return {status:raw.status??null,needs_lead_decision:raw.needs_lead_decision===true,
  unresolved:list(raw.unresolved,8,300),risks:list(raw.risks,5,200),summary:clip(raw.summary,400),...(repro.length?{repro_results:repro}:{})};
}

function acceptance(state,dir) {
 const a=state.acceptance;
 if(!a||a.round!==state.iteration)return null;
 const record=typeof a.file==='string'&&path.basename(a.file)===a.file?optional(dir,a.file):null;
 return {round:a.round,status:a.status??null,quiescent:a.quiescent===true,
  commands:(record?.results??[]).slice(0,8).map(r=>({command:clip(r.command,200),status:r.status??null,exit_code:r.exit_code??null,...(r.timed_out?{timed_out:true}:{})}))};
}

function pending(state) {
 const p=state.pending_review;
 if(!p)return null;
 const why=p.not_converging?'not_converging':p.evidence===false?'rejection_without_evidence':p.risk_paths?'risk_paths':'held';
 return {reason:why,delegated_verdict:p.verdict??null,reviewer:p.reviewed_by??null,
  blocking_criteria:(p.blocking_criteria??[]).slice(0,12).map(x=>clip(x,300)),
  ...(p.not_converging?{criteria:p.not_converging.criteria,earlier_rounds:p.not_converging.rounds,decision_rule:NOT_CONVERGING_RULE}:{}),
  ...(p.risk_paths?{risk_paths:p.risk_paths}:{})};
}

export function gatePacket(root,state,dir,{reason=null}={}) {
 const n=state.iteration;
 const history=(state.reviews??[]).slice(-HISTORY_LIMIT).map(r=>({round:r.round,verdict:r.verdict,by:r.reviewed_by??'lead',
  blocking_criteria:(r.blocking_criteria??[]).slice(0,6).map(x=>clip(x,200))}));
 const changed=optional(dir,`validation-${n}.json`)?.changed;
 let signals=[];
 try{signals=evidencePacket(state,dir).signals.slice(0,10);}catch{signals=[{code:'EVIDENCE_PACKET_UNAVAILABLE'}];}
 const p=pending(state),w=worker(dir,n),acc=acceptance(state,dir);
 return {packet_revision:1,authoritative:false,task_id:state.task_id,round:n,phase:state.phase??null,owner:state.owner??null,stop:reason,
  ...(p?{pending_review:p}:{}),
  ...(w?{worker_report:w}:{}),
  ...(acc?{acceptance:acc}:{}),
  ...(Array.isArray(changed)?{round_changed_files:changed.slice(0,30),...(changed.length>30?{round_changed_omitted:changed.length-30}:{})}:{}),
  findings:findings(root,state,dir),
  review_history:history,
  signals,
  note:NOTE};
}

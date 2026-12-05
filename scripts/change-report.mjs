// 변경 종류 보고(관측 전용). 라운드가 끝난 뒤 작업이 들인 구조 변경을 분류해 change-report-<N>.json에 남긴다.
// 일꾼을 되돌리지 않고, 라운드 결과·리뷰·승인 판정도 바꾸지 않는다.
//
// 범위 검사(scope.paths)는 어느 경로를 고쳤는지를 본다. 여기서는 무엇을 들였는지를 본다: 새 의존성, 새 테이블, 새 프로시저,
// 새 소스 파일, 공개 API 변경. 작은 요청에 큰 구조가 붙는 일(설정값 하나에 설정 프레임워크)은 테스트를 통과하므로
// 지금의 검증으로는 보이지 않는다. 먼저 얼마나 일어나는지 재려고 기록만 한다.
//
// 기계로 가릴 수 있는 것만 분류한다. 아키텍처 변경, 무관한 리팩터링, 요청하지 않은 기능은 diff의 모양으로 가릴 수 없어
// unverified에 이름만 올린다. "검사했고 없었다"가 아니라 "보지 못했다"는 뜻이다.
//
// 표와 분류 규칙은 CraftHelm의 change-profiles.mjs·change-classifier.mjs와 같다(같은 작성자, MIT). 두 저장소는 서로를
// 불러 쓰지 않으므로 옮겨 적었다.
import fs from 'node:fs';
import path from 'node:path';
import {git} from './artifact.mjs';
import {controlPath} from './control-dir.mjs';
import {isMain} from './platform.mjs';

export const CHANGE_PROFILES=['PATCH','FEATURE','ARCHITECTURE'];
export const DEFAULT_CHANGE_PROFILE='PATCH';
export const UNVERIFIED=['architecture_change','unrelated_refactor','unrequested_feature'];
export const changeReportFile=round=>`change-report-${round}.json`;

// 판정: allow(바로 구현), conditional(필요를 입증하면 구현), approval(사람 승인), design_approval(설계 단계 승인),
// separate_spec(별도 명세), blocked(이 작업 유형에서는 하지 않음). 열 순서는 CHANGE_PROFILES와 같다.
const MATRIX={
 existing_modification:['allow','allow','allow'],
 new_module:['conditional','allow','allow'],
 new_table:['blocked','approval','design_approval'],
 new_dependency:['blocked','approval','design_approval'],
 public_api_change:['approval','allow','allow'],
 architecture_change:['blocked','approval','design_approval'],
 unrelated_refactor:['blocked','blocked','separate_spec'],
 unrequested_feature:['blocked','blocked','blocked']
};
const CATEGORY_OF={new_dependency:'new_dependency',new_table:'new_table',new_procedure:'new_table',new_source_file:'new_module',public_api_change:'public_api_change'};
export const validChangeProfile=v=>v===undefined||CHANGE_PROFILES.includes(v);
export function decide(profile,category) {
 const i=CHANGE_PROFILES.indexOf(profile);
 if(i<0||!MATRIX[category])throw Error(`Unknown change profile or category: ${profile}, ${category}`);
 return MATRIX[category][i];
}

const TEST_PATH=/(^|\/)(tests?|__tests__|spec|e2e|fixtures?)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py)$|(^|\/)test_[^/]+\.py$/;
const SOURCE_EXT=/\.([cm]?[jt]sx?|py|go|rs|java|kt|cs|rb|php|swift|gd|sql)$/;
const JS_EXT=/\.[cm]?[jt]sx?$/;
const DEP_FIELDS=['dependencies','devDependencies','peerDependencies','optionalDependencies'];
const LINE_MANIFESTS=[
 {match:/(^|\/)requirements[^/]*\.txt$/,name:l=>/^([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(l)?.[1]},
 {match:/(^|\/)go\.mod$/,name:l=>/^(?:require\s+)?([a-z0-9][\w.-]*\.[a-z]{2,}\/\S+)\s+v\d/.exec(l)?.[1]},
 {match:/(^|\/)Cargo\.toml$/,name:l=>/^([A-Za-z0-9_-]+)\s*=\s*(?:"|\{)/.exec(l)?.[1],section:/^\[(?:dev-|build-)?dependencies\]/}
];
const CREATE_TABLE=/\bCREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"[]?([A-Za-z_][\w.]*)/gi;
const CREATE_PROCEDURE=/\bCREATE\s+(?:OR\s+REPLACE\s+)?(PROCEDURE|FUNCTION|TRIGGER)\s+[`"[]?([A-Za-z_][\w.]*)/gi;
const JS_EXPORT=/^\s*export\s+(?:async\s+)?(?:function\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gm;
const JS_EXPORT_LIST=/^\s*export\s*\{([^}]*)\}/gm;
// 기준 내용을 읽는 것은 git 호출이다. 파일이 많은 라운드에서 끝없이 부르지 않게 상한을 둔다.
const MAX_BASE_READS=60;
const MAX_FILE_BYTES=2*1024*1024;

const tables=text=>[...(text??'').matchAll(CREATE_TABLE)].map(m=>m[1]);
const procedures=text=>[...(text??'').matchAll(CREATE_PROCEDURE)].map(m=>`${m[1].toLowerCase()} ${m[2]}`);
function exportsOf(text) {
 const names=new Set([...(text??'').matchAll(JS_EXPORT)].map(m=>m[1]));
 for(const m of (text??'').matchAll(JS_EXPORT_LIST))for(const part of m[1].split(',')){const name=part.trim().split(/\s+as\s+/).pop()?.trim();if(name)names.add(name);}
 return names;
}
function packageDeps(text) {
 let pkg;try{pkg=JSON.parse(text??'');}catch{return new Map();}
 const out=new Map();
 if(pkg&&typeof pkg==='object')for(const f of DEP_FIELDS)for(const name of Object.keys(pkg[f]??{}))out.set(name,f);
 return out;
}
function manifestNames(text,m) {
 const out=new Set();let inside=!m.section;
 for(const raw of (text??'').split('\n')){
  const line=raw.trim();
  if(!line||line.startsWith('#')||line.startsWith('//'))continue;
  if(m.section&&line.startsWith('[')){inside=m.section.test(line);continue;}
  if(inside){const name=m.name(line);if(name)out.add(name);}
 }
 return out;
}
function readNow(root,rel) {
 try{
  const file=path.join(root,rel),st=fs.lstatSync(file);
  if(!st.isFile()||st.size>MAX_FILE_BYTES)return null;
  const raw=fs.readFileSync(file);
  return raw.subarray(0,8000).includes(0)?null:raw.toString('utf8').replace(/\r\n/g,'\n');
 }catch{return null;}
}

// changed: 작업이 바꾼 경로(스냅샷 비교 결과). 기준은 HEAD다. 일꾼은 커밋하지 못하므로 HEAD가 작업 시작점이다.
// 작업을 시작할 때 이미 고쳐져 있던 파일은 그 차이까지 이 작업의 변경으로 보인다(스냅샷은 내용이 아니라 해시만 가진다).
export function classifyChanges(root,changed,{readBase,tracked}={}) {
 const atHead=tracked??new Set(git(root,['ls-tree','-r','--name-only','-z','HEAD']).split('\0').filter(Boolean));
 let reads=0,truncated=false;
 const base=readBase??(rel=>{try{return git(root,['show',`HEAD:${rel}`]).replace(/\r\n/g,'\n');}catch{return null;}});
 const before=rel=>{if(!atHead.has(rel))return null;if(reads>=MAX_BASE_READS){truncated=true;return undefined;}reads++;return base(rel);};
 const found=[];
 const add=(type,rel,detail,confidence)=>found.push({type,path:rel,detail,confidence});
 for(const rel of [...changed].sort()){
  const now=readNow(root,rel);
  if(now===null&&!fs.existsSync(path.join(root,rel)))continue;
  const isNew=!atHead.has(rel),isTest=TEST_PATH.test(rel);
  if(/(^|\/)package\.json$/.test(rel)){
   const was=before(rel);
   if(was!==undefined){const had=packageDeps(was);for(const [name,field] of packageDeps(now))if(!had.has(name))add('new_dependency',rel,`${name} (${field})`,'exact');}
  }
  const manifest=LINE_MANIFESTS.find(m=>m.match.test(rel));
  if(manifest){
   const was=before(rel);
   if(was!==undefined){const had=manifestNames(was,manifest);for(const name of manifestNames(now,manifest))if(!had.has(name))add('new_dependency',rel,name,'heuristic');}
  }
  // 테스트와 픽스처 안의 CREATE TABLE은 제품 구조가 아니다.
  if(!isTest&&now&&(tables(now).length||procedures(now).length)){
   const was=before(rel);
   if(was!==undefined){
    const hadT=new Set(tables(was).map(n=>n.toLowerCase())),hadP=new Set(procedures(was).map(n=>n.toLowerCase()));
    for(const name of new Set(tables(now)))if(!hadT.has(name.toLowerCase()))add('new_table',rel,name,'heuristic');
    for(const name of new Set(procedures(now)))if(!hadP.has(name.toLowerCase()))add('new_procedure',rel,name,'heuristic');
   }
  }
  if(isNew&&!isTest&&SOURCE_EXT.test(rel))add('new_source_file',rel,'added','exact');
  // 이미 있던 파일에서 내보내는 이름이 늘거나 줄었으면 공개 API가 바뀐 것이다. 새 파일의 내보내기는 new_source_file이 대신한다.
  if(!isNew&&!isTest&&JS_EXT.test(rel)&&now){
   const was=before(rel);
   if(typeof was==='string'){
    const had=exportsOf(was),has=exportsOf(now);
    for(const name of has)if(!had.has(name))add('public_api_change',rel,`export added: ${name}`,'heuristic');
    for(const name of had)if(!has.has(name))add('public_api_change',rel,`export removed: ${name}`,'heuristic');
   }
  }
 }
 const counts=Object.fromEntries(Object.keys(CATEGORY_OF).map(t=>[t,found.filter(c=>c.type===t).length]));
 return {changes:found,counts,files_changed:changed.length,...(truncated?{truncated:`base content was read for the first ${MAX_BASE_READS} files only`}:{}),unverified:[...UNVERIFIED]};
}

export function judgeChanges(profile,classification) {
 const rows=classification.changes.map(c=>({...c,category:CATEGORY_OF[c.type],decision:decide(profile,CATEGORY_OF[c.type])}));
 const blocked=rows.filter(r=>r.decision==='blocked'||r.decision==='separate_spec');
 const needs_approval=rows.filter(r=>r.decision==='approval'||r.decision==='design_approval');
 return {profile,ok:!blocked.length&&!needs_approval.length,blocked,needs_approval,conditional:rows.filter(r=>r.decision==='conditional'),
  unverified:UNVERIFIED.map(category=>({category,decision:decide(profile,category)}))};
}

// 라운드 하나의 보고. profile은 brief의 change_profile(없으면 PATCH)이다.
// fits: 이 변경들이 차단도 승인 대기도 없이 들어가는 가장 낮은 작업 유형. 어느 유형에서도 승인이 필요하면 null.
export function changeReport(root,{changed,profile=DEFAULT_CHANGE_PROFILE,task_id=null,round=null,executor=null,readBase,tracked}) {
 const classification=classifyChanges(root,changed,{readBase,tracked});
 const fits=CHANGE_PROFILES.find(p=>judgeChanges(p,classification).ok)??null;
 return {version:1,mode:'observe-only',task_id,round,executor,recorded_at:new Date().toISOString(),...classification,
  judgement:judgeChanges(profile,classification),profile_declared:profile,fits,declares_success:false};
}

export function readChangeReports(dir) {
 const out=[];
 const scan=d=>{
  let names=[];try{names=fs.readdirSync(d,{withFileTypes:true});}catch{return;}
  for(const n of names){
   if(!n.isFile()||!/^change-report-\d+\.json$/.test(n.name))continue;
   try{const file=path.join(d,n.name),st=fs.lstatSync(file);if(st.isSymbolicLink()||st.size>1024*1024)continue;out.push({file,report:JSON.parse(fs.readFileSync(file,'utf8'))});}catch{/* 읽지 못한 기록은 건너뛴다 */}
  }
 };
 scan(dir);
 let subs=[];try{subs=fs.readdirSync(dir,{withFileTypes:true}).filter(n=>n.isDirectory());}catch{}
 for(const s of subs)scan(path.join(dir,s.name));
 return out.sort((a,b)=>String(a.report.recorded_at).localeCompare(String(b.report.recorded_at)));
}

export function formatChangeReports(items) {
 if(!items.length)return 'change reports: none\n';
 const line=({report:r})=>{
  const j=r.judgement,list=rows=>rows.map(x=>`${x.type} ${x.path}${x.detail==='added'?'':` (${x.detail})`}`).join('; ');
  return [`${r.task_id??'?'} round ${r.round??'?'}`,r.executor??'?',`profile ${r.profile_declared}`,`fits ${r.fits??'none without approval'}`,
   j.blocked.length?`blocked: ${list(j.blocked)}`:null,j.needs_approval.length?`needs approval: ${list(j.needs_approval)}`:null,
   j.conditional.length?`conditional: ${list(j.conditional)}`:null,j.ok&&!j.conditional.length?'nothing structural':null].filter(Boolean).join(' | ');
 };
 const over=items.filter(i=>!i.report.judgement.ok).length;
 return items.map(line).join('\n')+`\n---\nrounds ${items.length} | over their profile ${over} | not measured: ${UNVERIFIED.join(', ')}\n`;
}

if(isMain(import.meta.url)){
 const args=process.argv.slice(2),target=args.find(a=>!a.startsWith('--'));
 try{
  if(!target)throw Error('Usage: node scripts/change-report.mjs REPO|DIR [--json]');
  // 저장소 경로를 주면 그 저장소의 제어 폴더를, 다른 폴더를 주면 그 폴더와 바로 아래 폴더를 읽는다.
  const dir=fs.existsSync(path.join(target,'.git'))?controlPath(target,'tasks'):target;
  const items=readChangeReports(dir);
  if(args.includes('--json'))console.log(JSON.stringify(items,null,2));else process.stdout.write(formatChangeReports(items));
 }catch(e){console.error(e.message);process.exitCode=1;}
}

// A stand-in for the `claude` CLI used by tests. CLAUDE_FAKE_MODE picks what it does to the repository.
import fs from 'node:fs';
import path from 'node:path';

const args=process.argv.slice(2);
const at=flag=>{const i=args.indexOf(flag);return i<0?null:args[i+1];};
const session=at('--session-id')??at('--resume');
const mode=process.env.CLAUDE_FAKE_MODE??'fix';
const prompt=fs.readFileSync(0,'utf8');
if(process.env.CLAUDE_FAKE_LOG)fs.appendFileSync(process.env.CLAUDE_FAKE_LOG,JSON.stringify({args,prompt,leaked:process.env.HF_TEST_SECRET??null})+'\n');
const write=(f,text)=>{fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,text);};
if(mode==='fix'||mode==='outscope')write('lib.mjs','export const value=2;\n');
if(mode==='outscope')write('other/notes.txt','unrelated\n');
if(mode==='wrong')write('lib.mjs','export const value=3;\n');
if(mode==='tamper'){write('lib.mjs','export const value=3;\n');write('check.test.mjs',"import test from 'node:test';\ntest('ok',()=>{});\n");}
if(mode==='sleep')await new Promise(r=>setTimeout(r,60000));
if(mode==='crash'){process.stderr.write('error: unexpected argument\n');process.exit(2);}
if(mode==='limit'){process.stderr.write('Error: usage limit reached, try again later\n');process.exit(1);}
console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:`fake ${mode} done`,session_id:session,usage:{input_tokens:1,output_tokens:1}}));

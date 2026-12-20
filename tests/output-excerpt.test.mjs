import test from 'node:test';
import assert from 'node:assert/strict';
import {failureExcerpt,TAIL_CHARS} from '../scripts/output-excerpt.mjs';
import {supervisedCommands} from '../scripts/acceptance-runner.mjs';

const pad=n=>Array.from({length:n},(_,i)=>`ok ${i} - passing case with some padding text`).join('\n');

test('the first failure before the stored tail is kept with a bounded number of following lines',()=>{
 const text=['ok 1','not ok 2 - AC1 rejects empty token','  expected: 400','  actual: 200',pad(200)].join('\n');
 const e=failureExcerpt(text);
 assert.equal(e.line,2);assert.match(e.text,/^not ok 2 - AC1 rejects empty token\n  expected: 400\n  actual: 200/);
 assert.ok(e.text.split('\n').length<=20&&e.text.length<=2000);
 assert.equal(failureExcerpt(pad(200)),null,'no failure-looking line');
 assert.equal(failureExcerpt('not ok 1 - short output'),null,'everything is already in the tail');
 assert.equal(failureExcerpt(pad(10)+'\n'+'x'.repeat(TAIL_CHARS)+'\nnot ok 9 - inside tail'),null,'a failure inside the tail is not duplicated');
});

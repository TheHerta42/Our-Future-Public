import assert from 'node:assert/strict';
import test from 'node:test';
import {readGeminiReply} from './gemini-reply.mjs';
import {createGeminiTarget} from './gemini-cdp.mjs';

test('rendered formulae in a text receipt recover without changing escapes or normal newlines',()=>{
  const raw='{"summary":"需要微调","body":"标签 \n𝑀\n𝑎\n=\n𝑀\n𝑣\n∪\n𝑀\ni\nn\nv\nM\na\n\t\u200b\n\n=M\nv\n\t\u200b\n\n∪M\ninv\n\t\u200b\n\n。\\n原文\\\"不变\\\"，C:\\\\temp\\n另一行\n表格\t42","outcome":"complete"}';
  const {reply,repaired}=readGeminiReply(raw);
  assert.ok(repaired);
  assert.equal(reply.body,'标签 M_a=M_v∪M_inv。\n原文"不变"，C:\\temp\n另一行\n表格\t42');
  assert.deepEqual(readGeminiReply('```json\n'+JSON.stringify(reply)+'\n```'),{reply,repaired:false});
  const unknown=raw.replace('∪M','+M');
  assert.match(readGeminiReply(unknown).reply.body,/𝑀/);
});

test('recovery rejects malformed commands, duplicated properties, decisions disguised as completion, and broken JSON',()=>{
  for(const raw of [
    '{"tool":"read_project_file","arguments":{"path":"one\ntwo"}}',
    '{"summary":"ok","body":"a\nb","outcome":"complete","delegation":{}}',
    '{"summary":"ok","body":"a\nb","body":"other","outcome":"complete"}',
    '{"summary":"ok","body":"a\nb","outcome":"approve"}',
    '{"summary":"ok","body":"a\nb","outcome":"com\nplete"}',
    '{"summary":"ok","body":"a\nb","outcome":"complete"',
    '{"summary":"ok","body":"\\x11","outcome":"complete"}',
    '申请格式示例 {"summary":"ok","body":"a\nb","outcome":"complete"}'
  ]) assert.throws(()=>readGeminiReply(raw));
  const tool={tool:'read_project_file',arguments:{path:'a.md'}};
  assert.deepEqual(readGeminiReply(JSON.stringify(tool)),{reply:tool,repaired:false});
});

test('only retry a refused blank tab, before visiting any site or sending a task',async()=>{
  const commands=[];
  const result=await createGeminiTarget({call:async(method,params)=>{
    commands.push([method,params]);
    if(commands.length===1)throw new Error('Target.createTarget Failed to open a new tab');
    return {targetId:'ok'};
  }});
  assert.equal(result.targetId,'ok');
  assert.deepEqual(commands,[['Target.createTarget',{url:'about:blank',background:true}],['Target.createTarget',{url:'about:blank',newWindow:true}]]);
  let count=0;
  await assert.rejects(createGeminiTarget({call:async()=>{count++;throw Error('CDP 超时 Target.createTarget');}}));
  assert.equal(count,1);
});

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as wait} from 'node:timers/promises';
import {newCodexTurn,combine,acpUsage,organizeUsage,publicUsage,report} from '../relay-kit/meter.mjs';
import {attribute,codexTurns,deepseekTurns} from '../relay-kit/client-meters.mjs';
import {createTokenStore} from '../relay-kit/measure-store.mjs';
import {publicReport} from '../relay-kit/link.mjs';

test('turn counters reject replay, resets and ambiguous session-wide usage',()=>{
  const turn=newCodexTurn(), first={total:{totalTokens:40},last:{totalTokens:40}};
  turn.add(first);turn.add(first);
  turn.add({total:{totalTokens:47},last:{totalTokens:7}});
  assert.equal(turn.result().totalTokens,47);
  assert.equal(turn.result().calls,2);
  turn.add({total:{totalTokens:22},last:{totalTokens:12}});
  assert.equal(turn.result(),null);
  const resumed=newCodexTurn(true);resumed.add(first);
  assert.equal(resumed.result(),null);
  assert.equal(acpUsage({used:111,size:32768}),null);
  assert.equal(acpUsage({totalTokens:76},true),null);
  assert.equal(acpUsage({inputTokens:7,outputTokens:3,cachedReadTokens:2}),null);
  assert.equal(acpUsage({totalTokens:76,scope:'turn'},true).totalTokens,76);
  assert.equal(report({totalTokens:-1},'codex.exec'),null);
  assert.equal(report({totalTokens:1,private:'password'},'private'),null);
});

test('Codex local history counts only paired completed turns and demands unique attribution',()=>{
  const id='id', event=(ms,type,extra={})=>({timestamp:new Date(ms).toISOString(),type:'event_msg',
    payload:{turn_id:'test-turn',type,...extra}});
  const usage=(total,last)=>event(15000,'token_count',{info:{total_token_usage:{total_tokens:total},last_token_usage:{total_tokens:last}}});
  const events=[{type:'session_meta',payload:{id}},usage(100,100),event(12000,'task_started'),usage(100,100),usage(130,30),
    usage(134,4),event(17000,'task_complete'),event(19000,'task_started'),usage(135,1),event(19800,'turn_aborted')];
  assert.deepEqual(codexTurns(events,'not-the-same'),[]);
  const turns=codexTurns(events,id);
  assert.equal(turns.length,1); assert.equal(turns[0].usage.totalTokens,34);
  const run={ref:'a',created:11800,start:12400,end:16900};
  assert.equal(attribute([run],turns).get('a').calls,2);
  assert.equal(attribute([run,{...run,ref:'b'}],turns).size,0);
  assert.equal(attribute([run],[...turns,...turns]).size,0);
  assert.equal(attribute([{...run,turn:'another-turn'}],turns).size,0);
  assert.equal(attribute([{...run,start:30000}],turns).size,0);
});

test('DeepSeek v4 normalizes both cache conventions once and rejects partial or repeated calls',()=>{
  const event=(type,time,seq,usage)=>({type,time,seq,data:{turn:1,usage}});
  const start=[{type:'session',version:4,id:'s'},event('turn/start',100,0)];
  const end=event('turn/end',999,8);
  const one=event('assistant/message',220,2,{inputTokens:30,cacheReadTokens:20,outputTokens:5,totalTokens:55});
  const two=event('assistant/message',550,3,{inputTokens:50,cacheReadTokens:20,outputTokens:5,totalTokens:55});
  const turns=deepseekTurns([...start,one,two,end],'s');
  assert.equal(turns[0].usage.totalTokens,110);assert.equal(turns[0].usage.cachedInputTokens,40);
  assert.equal(turns[0].usage.inputTokens,100);
  assert.deepEqual(deepseekTurns([...start,one,two],'s'),[]);
  assert.deepEqual(deepseekTurns([...start,one,one,end],'s'),[]);
  assert.deepEqual(deepseekTurns([...start,one,event('assistant/message',300,4),end],'s'),[]);
});

test('peer usage only contains numeric aggregates, never bodies, identifiers or fake zeroes',()=>{
  const parts=[report({input_tokens:40,output_tokens:4},'codex.exec'),report({totalTokens:10},'acp.prompt')];
  const usage=organizeUsage([{...combine(parts),kind:'partial'},{kind:'estimated',totalTokens:12,inputTokens:10,outputTokens:2},
    {kind:'pending'},{kind:'unknown'}]);
  assert.equal(usage.totalTokens,54);assert.equal(usage.inputTokens,null);assert.equal(usage.estimatedTokens,12);
  const peer=publicReport({providers:[{id:'codex',usage:{...usage,ref:'secret-ref',text:'private-text',cost:14}}]});
  assert.deepEqual(peer.providers[0].usage,{entries:3,measured:1,partial:1,estimated:1,missing:1,totalTokens:54,estimatedTokens:12});
  assert.equal(publicUsage({...usage,entries:8}),undefined);
  assert.equal(organizeUsage([{kind:'unknown'}]).totalTokens,null);
});

test('local worker estimates only completed visible turns and a direct reading is idempotent',async t=>{
  const db=new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE sessions(id TEXT,provider TEXT,upstream TEXT);
    CREATE TABLE turns(id TEXT,session TEXT,prompt TEXT,result TEXT,created TEXT,updated TEXT,status TEXT);
    CREATE TABLE usage_entries(id TEXT,total_tokens INTEGER);
    INSERT INTO sessions VALUES('s','gemini-a',NULL);
    INSERT INTO turns VALUES('a','s','hello','world','t','t','completed'),
      ('b','s','user-entry','reply','t','t','uncertain'),('c','s','prompt','reply','t','t','completed');
    INSERT INTO usage_entries VALUES('c',1000);`);
  const meter=createTokenStore(db,{relay:true});
  t.after(()=>{meter.close();db.close();});
  const finish=async()=>{for(let i=0; i<180 && meter.status()==='preparing';i++) await wait(60);
    assert.equal(meter.status(),'ready');};
  meter.schedule(1);await finish();
  const [row,...other]=db.prepare('SELECT * FROM station_meter').all();
  assert.equal(other.length,0);assert.equal(row.ref,'a');
  assert.equal(JSON.parse(row.reading).totalTokens,2);
  assert.doesNotMatch(row.reading,/hello|world/);
  meter.schedule(1);assert.equal(meter.status(),'ready');
  const values={source:'codex.exec',inputTokens:100,outputTokens:1,private:'hidden'};
  meter.record('m',values,'chat');meter.record('m',{...values,inputTokens:123},'chat');
  const text=db.prepare("SELECT reading FROM station_meter WHERE scope='chat' AND ref='m'").get().reading;
  assert.equal(JSON.parse(text).totalTokens,101);assert.doesNotMatch(text,/hidden/);
});

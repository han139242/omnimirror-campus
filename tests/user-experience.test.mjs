import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Sessions } from '../lib/sessions.mjs';
import { AgentClient,bindAssistantShortcuts } from '../public/agent-client.js';
import { Store } from '../lib/store.mjs';
import { AgentCoordinator } from '../lib/agent.mjs';
import { Assistant,authorizedAction } from '../lib/assistant.mjs';

const actor='owner:'+'a'.repeat(24),requestId='ux_request_0001';
const memory=()=>{const map=new Map();return {getItem:k=>map.get(k),setItem:(k,v)=>map.set(k,v),removeItem:k=>map.delete(k)};};
test('assistant shortcuts fill the editable draft and never submit it',()=>{
 const shortcut=Object.assign(new EventTarget(),{dataset:{assistantPrompt:'帮我看看今天还有什么要做'}});
 const empty=Object.assign(new EventTarget(),{dataset:{assistantPrompt:' '}});
 const calls=[];
 const input=Object.assign(new EventTarget(),{
  value:'已有草稿',
  focus:()=>calls.push('focus'),
  form:{submit:()=>calls.push('submit'),requestSubmit:()=>calls.push('requestSubmit')}
 });
 const container={querySelectorAll(selector){
  assert.equal(selector,'button[type="button"][data-assistant-prompt]');
  return [shortcut,empty];
 }};
 input.addEventListener('input',event=>calls.push([event.type,event.bubbles,input.value]));
 bindAssistantShortcuts(container,input);
 empty.dispatchEvent(new Event('click'));
 assert.equal(input.value,'已有草稿');
 assert.deepEqual(calls,[]);
 shortcut.dispatchEvent(new Event('click'));
 assert.equal(input.value,shortcut.dataset.assistantPrompt);
 assert.deepEqual(calls,[['input',true,shortcut.dataset.assistantPrompt],'focus']);
 assert.doesNotThrow(()=>bindAssistantShortcuts(null,input));
});
test('remembered pairing persists across session manager restart, expiry and selective logout',()=>{
 const db=new DatabaseSync(':memory:');let now=100000;const s=new Sessions(db,{now:()=>now}),a=s.issue(true),b=s.issue(false);
 assert.equal(a.maxAge,30*86400);assert.equal(b.maxAge,12*3600);assert.ok(new Sessions(db,{now:()=>now}).actor(a.token));
 assert.ok(!JSON.stringify(db.prepare('SELECT * FROM paired_sessions').all()).includes(a.token));
 s.revoke(b.token);assert.equal(s.actor(b.token),null);assert.ok(s.actor(a.token));now+=30*86400000;assert.equal(s.actor(a.token),null);db.close();
});
test('a lost POST response resumes the same server run without a second mutation',async()=>{
 let run=null,posts=0;const storage=memory(),client=new AgentClient({storage,requestId:()=>requestId,sleep:async()=>{},api:async(path,method,body)=>{
  if(path.startsWith('/api/agent/lookup'))return {run};
  if(method==='POST'){posts++;run={id:'server-run',status:'succeeded',steps:[],reply:'done'};assert.equal(body.requestId,requestId);throw Error('response lost');}
  return run;
 }});assert.equal((await client.submit('查看课表',actor)).id,'server-run');assert.equal(posts,1);assert.equal(storage.getItem(client.key),undefined);
});
test('refresh resumes persisted request and network poll errors retain its identity',async()=>{
 const storage=memory();storage.setItem('campus.pending-agent.v1',JSON.stringify({actor,requestId,text:'查看课表',id:'already-started'}));let polls=0;
 const client=new AgentClient({storage,sleep:async()=>{},api:async(path,method)=>{assert.equal(method,undefined);assert.equal(path,'/api/agent/runs/already-started');if(++polls===1)throw Error('offline');return {id:'already-started',status:'succeeded',steps:[]};}});
 assert.equal((await client.resume(actor)).id,'already-started');assert.equal(polls,2);
});
test('expired pairing retains pending request; re-pair looks up original actor',async()=>{
 const storage=memory();let allowed=false;const client=new AgentClient({storage,requestId:()=>requestId,api:async path=>{if(!allowed)throw Object.assign(Error('pair'),{status:401});assert.match(path,new RegExp(encodeURIComponent(actor)));return {run:{id:'old-run',status:'succeeded',steps:[]}};}});
 await assert.rejects(client.submit('查看课表',actor),{status:401});assert.ok(client.record);allowed=true;assert.equal((await client.resume('owner:'+'b'.repeat(24))).id,'old-run');
});
test('forget on logout prevents delayed response from restoring private UI',async()=>{
 let release,paint=0;const client=new AgentClient({storage:memory(),requestId:()=>requestId,onRun:()=>paint++,api:()=>new Promise(resolve=>release=resolve)});
 const pending=client.submit('查看课表',actor);client.forget();release({run:{id:'late',status:'succeeded',steps:[]}});assert.equal(await pending,null);assert.equal(paint,0);assert.equal(client.record,null);
});
test('cancel before delayed start creates durable cancellation and never executes',async()=>{
 const store=new Store(':memory:');let calls=0;const agent=new AgentCoordinator(store,{answer:async()=>{calls++;return {reply:'must not execute'};}});
 const payload={requestId,text:'十分钟后提醒我拿衣服'},cancelled=agent.cancelRequest(payload,actor),start=agent.start(payload,actor);
 assert.equal(start.id,cancelled.id);assert.equal(start.status,'cancelled');assert.equal(start.cancelledBeforeStart,true);await Promise.resolve();assert.equal(calls,0);
 assert.throws(()=>agent.cancelRequest({...payload,text:'另一句话'},actor),/另一句话/);agent.close();store.db.close();
});
test('exact volume command works with AI disabled and keeps real receipt pending',async()=>{
 const store=new Store(':memory:'),a=new Assistant(store),deviceId=store.meta('settings').deviceId;
 store.put('device',{id:deviceId,lastSeen:Date.now(),state:{}});
 try{const r=await a.answer('把音量调到百分之二十',actor,'volume_ux_0001');assert.equal(r.command.action,'set_volume');assert.equal(r.command.params.value,20);assert.equal(r.command.state,'pending');assert.equal(r.command.result,null);
 assert.equal(authorizedAction('control_mirror','不要把音量调到百分之二十',{deviceAction:'set_volume',params:{value:20}}),false);
 assert.equal(authorizedAction('control_mirror','音量调到百分之二十可以吗',{deviceAction:'set_volume',params:{value:20}}),false);
 }finally{store.db.close();}
});

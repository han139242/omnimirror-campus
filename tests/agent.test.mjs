import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../lib/store.mjs';
import { Assistant } from '../lib/assistant.mjs';
import { AgentCoordinator,planClauses } from '../lib/agent.mjs';
import { capabilities,sensorHistory } from '../lib/capabilities.mjs';
import { acceptUplink } from '../lib/transport.mjs';

function fixture(t,answer,options={}){
 const dir=mkdtempSync(join(tmpdir(),'campus-agent-')),store=new Store(join(dir,'test.sqlite'));
 const agent=new AgentCoordinator(store,{answer},options);
 t.after(()=>{agent.close();store.db.close();rmSync(dir,{recursive:true,force:true});});return {store,agent};
}
async function finished(agent,id){for(let i=0;i<200;i++){const r=agent.get(id);if(!['queued','running'].includes(r.status))return r;await new Promise(r=>setTimeout(r,5));}throw Error('run did not finish');}
test('explicit clauses are bounded; a question stays read-only as one clause',()=>{
 assert.deepEqual(planClauses('唤醒，然后LED闪一下'),['唤醒','LED闪一下']);
 assert.equal(planClauses('能不能唤醒然后LED闪一下').length,1);
 assert.throws(()=>planClauses('一然后二然后三然后四然后五'));
});
test('idempotency is durable and rejects request reuse with other text',async t=>{
 let calls=0;const {agent}=fixture(t,async()=>{calls++;return {reply:'fixture read'};});
 const a=agent.start({text:'查看课程',requestId:'request_0001'},'alice');
 assert.equal(agent.start({text:'查看课程',requestId:'request_0001'},'alice').id,a.id);
 await finished(agent,a.id);assert.equal(calls,1);
 assert.equal(agent.start({text:'查看课程',requestId:'request_0001'},'alice').id,a.id);
 assert.throws(()=>agent.start({text:'换一句',requestId:'request_0001'},'alice'),/另一句话/);
 assert.throws(()=>agent.get(a.id,'bob'),/权限/);
});
test('a downlink is not successful until a real-format acknowledgment arrives',async t=>{
 let f;f=fixture(t,async(text,actor,id)=>({reply:'等待执行',command:f.store.command('fixture-device','set_display_mode',{mode:'awake'},id)}),{receiptTimeout:100});
 const r=f.agent.start({text:'唤醒',requestId:'request_0002'},'alice');
 await new Promise(r=>setTimeout(r,10));let pending=f.agent.get(r.id);assert.equal(pending.steps[0].status,'waiting_receipt');
 f.store.ack('fixture-device',pending.steps[0].commandId,{ok:true,at:Date.now(),reply:'fixture acknowledgment'});
 const end=await finished(f.agent,r.id);assert.equal(end.status,'succeeded');assert.equal(end.steps[0].receipt.result.ok,true);
});
test('receipt timeout stops a subsequent mutation and records partial failure',async t=>{
 let calls=0,f;f=fixture(t,async(text,actor,id)=>{calls++;return {reply:'pending',command:f.store.command('fixture-device','set_display_mode',{mode:'awake'},id)};},{receiptTimeout:15,sleep:()=>new Promise(r=>setTimeout(r,2))});
 const r=f.agent.start({text:'唤醒然后LED闪一下',requestId:'request_0003'},'alice'),end=await finished(f.agent,r.id);
 assert.equal(end.status,'failed');assert.equal(calls,1);assert.equal(end.steps[1].status,'cancelled');assert.match(end.reply,/未确认/);
});
test('cancel during model wait invalidates later writes and later steps',async t=>{
 let release,allowed,calls=0;const {agent}=fixture(t,async(text,actor,id,draft,options)=>{calls++;await new Promise(r=>release=r);allowed=options.allowExecution();return {reply:'cancel fence observed'};});
 const r=agent.start({text:'唤醒然后LED闪一下',requestId:'request_0004'},'alice');await new Promise(r=>setTimeout(r,5));agent.cancel(r.id);release();
 const end=await finished(agent,r.id);assert.equal(allowed,false);assert.equal(calls,1);assert.equal(end.status,'cancelled');
});
test('restart records interruption and does not replay old business writes',t=>{
 const {store,agent}=fixture(t,async()=>({reply:'unused'}));
 agent.save({id:'crash-run',actor:'device',requestId:'crash_request',createdAt:Date.now(),status:'running',steps:[{status:'running',commandId:'already-sent'}]});
 const recovered=new AgentCoordinator(store,{answer:()=>{throw Error('must not replay');}});assert.equal(recovered.get('crash-run').status,'interrupted');recovered.close();
});
test('capabilities age out and history returns actual stored typed values',t=>{
 const {store}=fixture(t,async()=>({reply:'unused'}));const deviceId=store.meta('settings').deviceId,now=Date.now();
 acceptUplink(store,'telemetry',{deviceId,seq:1,sampledAt:now,quality:'ok',state:{sensors:{light:{quality:'ok',at:now,value:42}},actuator:{available:true,kind:'led'}}},deviceId);
 acceptUplink(store,'status',{deviceId,seq:2,sampledAt:now,quality:'ok'},deviceId);
 assert.equal(capabilities(store).actuator.available,true);assert.equal(sensorHistory(store,{sensor:'light'}).rows[0].value.value,42);
 const d=store.get('device',deviceId);store.put('device',{...d,lastSeen:now-16000});assert.equal(capabilities(store).actuator.available,false);
});
test('camera questions use fresh device capability and never queue a photo',async t=>{
 const {store}=fixture(t,async()=>({reply:'unused'})),assistant=new Assistant(store),deviceId=store.meta('settings').deviceId;
 const previous=Object.fromEntries(['CAMPUS_AI_APPROVED','CAMPUS_AI_KEY','CAMPUS_AI_VISION'].map(key=>[key,process.env[key]]));
 Object.assign(process.env,{CAMPUS_AI_APPROVED:'yes',CAMPUS_AI_KEY:'fixture-only',CAMPUS_AI_VISION:'yes'});
 t.after(()=>{for(const [key,value] of Object.entries(previous)){if(value===undefined)delete process.env[key];else process.env[key]=value;}});
 t.mock.method(globalThis,'fetch',async()=>{throw Error('capability questions should use the live device record');});
 const device={id:deviceId,lastSeen:Date.now(),state:{camera:{available:true}}};store.put('device',device);
 for(const question of ['你有摄像头功能吗？','小镜，摄像头能用吗','你支持视觉识别吗','你刚不是有摄像头吗','你现在能不能看见我','能不能用摄像头拍照','设备状态']){
  const answer=await assistant.answer(question,'fixture-owner');
  assert.equal(answer.source,'local',question);assert.match(answer.reply,/摄像头已就绪/,question);
 }
 store.put('device',{...device,lastSeen:Date.now()-20000});
 assert.match((await assistant.answer('你有摄像头吗','fixture-owner')).reply,/支持.*暂未在线/);
 store.put('device',device);store.putMeta('settings',{...store.meta('settings'),privacy:true});
 assert.match((await assistant.answer('你有摄像头吗','fixture-owner')).reply,/隐私模式/);
 assert.equal(store.snapshot().commands.length,0);
});

test('generic assistant does not receive photos and cleans model emphasis before publishing',async t=>{
 const {store}=fixture(t,async()=>({reply:'unused'})),assistant=new Assistant(store);
 const previous=Object.fromEntries(['CAMPUS_AI_APPROVED','CAMPUS_AI_KEY'].map(key=>[key,process.env[key]]));
 Object.assign(process.env,{CAMPUS_AI_APPROVED:'yes',CAMPUS_AI_KEY:'fixture-only'});
 t.after(()=>{for(const [key,value] of Object.entries(previous)){if(value===undefined)delete process.env[key];else process.env[key]=value;}});
 t.mock.method(globalThis,'fetch',async (_endpoint,{body})=>{
  const request=JSON.parse(body);
  assert.ok(request.messages.every(message=>typeof message.content==='string'));
  assert.match(request.messages[0].content,/本轮普通问答未传入图片/);
  assert.match(request.messages[0].content,/旧回答不能作为硬件或权限证据/);
  return Response.json({choices:[{finish_reason:'stop',message:{content:'我没收到**那张照片**。这个符号是 `*`。'}}]});
 });
 const answer=await assistant.answer('刚才图片里的星号是什么意思？','fixture-owner');
 assert.equal(answer.reply,'我没收到那张照片。这个符号是 `*`。');
});
test('hardware authorization rejects questions, negation, targets and expired guards',t=>{
 const {store}=fixture(t,async()=>({reply:'unused'})),a=new Assistant(store),deviceId=store.meta('settings').deviceId;
 store.put('device',{id:deviceId,lastSeen:Date.now(),state:{actuator:{available:true,kind:'led'}}});
 for(const text of ['不要让LED闪一下','LED闪一下怎么实现？'])assert.throws(()=>a.authorizeTool({action:'pulse_actuator',target:'led',durationMs:300},text,'a'));
 const buzzer=a.authorizeTool({action:'pulse_actuator',target:'active_buzzer',durationMs:300},'让蜂鸣器响一下','a');assert.throws(()=>a.runTool(buzzer,'a','hardware_0001'),/登记/);
 a.executionGuards.set('a',()=>false);assert.throws(()=>a.runTool({action:'pulse_actuator',target:'led',durationMs:300},'a','hardware_0002'),/停止/);assert.equal(store.snapshot().commands.length,0);
});

test('restart suppresses pending commands without inventing physical receipts',t=>{
 const {store,agent}=fixture(t,async()=>({reply:'unused'}));const command=store.command('fixture-device','change_volume',{delta:5},'crash_pending_001');
 agent.save({id:'crash-wait',actor:'device',requestId:'crash_wait_request',createdAt:Date.now(),status:'running',steps:[{status:'waiting_receipt',commandId:command.id}]});
 const recovered=new AgentCoordinator(store,{answer:()=>{throw Error('must not replay');}});
 assert.equal(recovered.get('crash-wait').status,'interrupted');assert.deepEqual(store.commands('fixture-device'),[]);assert.equal(store.commandById(command.id).result,null);recovered.close();
});

test('recovery closes crash window before answer has saved its commandId',t=>{
 const {store,agent}=fixture(t,async()=>({reply:'unused'}));const command=store.command('fixture-device','change_volume',{delta:5},'ag_crash_window_00001');
 const original=store.db.prepare('SELECT data FROM commands WHERE id=?').get(command.id).data;
 agent.save({id:'crash-before-answer',actor:'device',requestId:'crash_before_answer',createdAt:Date.now(),status:'running',steps:[{status:'running',requestId:command.id}]});
 const recovered=new AgentCoordinator(store,{answer:()=>{throw Error('must not replay');}});
 assert.deepEqual(store.commands('fixture-device'),[]);assert.equal(recovered.get('crash-before-answer').steps[0].commandId,command.id);
 assert.equal(store.db.prepare('SELECT data FROM commands WHERE id=?').get(command.id).data,original);assert.equal(store.commandById(command.id).result,null);recovered.close();
});

test('history summaries exclude invalid readings and expose actual coverage',t=>{
 const {store}=fixture(t,async()=>({reply:'unused'}));const deviceId=store.meta('settings').deviceId,now=Date.now();
 for(const [i,value] of [{quality:'ok',at:now-2000,value:{temperature:20,humidity:40}},{quality:'error',at:now-1000,value:{temperature:99,humidity:99}},{quality:'ok',at:now,value:{temperature:22,humidity:42}}].entries())acceptUplink(store,'telemetry',{deviceId,seq:i+1,sampledAt:now-2000+i*1000,quality:'ok',state:{sensors:{climate:value}}},deviceId);
 const h=sensorHistory(store,{sensor:'climate',minutes:30});assert.equal(h.coverage.samples,3);assert.equal(h.coverage.validSamples,2);assert.equal(h.statistics.temperature.max,22);assert.equal(h.statistics.temperature.mean,21);assert.equal(h.qualityCounts.error,1);assert.equal(h.coverage.firstAt,now-2000);assert.equal(h.coverage.truncated,false);assert.match(h.factualReply,/22°C、42%/);assert.match(h.factualReply,/温度20–22°C，湿度40–42%/);assert.ok(!h.factualReply.includes('99'));assert.ok(h.factualReply.includes(new Date(now+28800000).toISOString().slice(0,19).replace('T',' ')));
});
test('history with only invalid readings never announces a numeric range',t=>{
 const {store}=fixture(t,async()=>({reply:'unused'})),deviceId=store.meta('settings').deviceId,now=Date.now();
 acceptUplink(store,'telemetry',{deviceId,seq:1,sampledAt:now,quality:'ok',state:{sensors:{climate:{quality:'error',at:now,value:{temperature:99,humidity:99}}}}},deviceId);
 const h=sensorHistory(store,{sensor:'climate',minutes:30});assert.equal(h.coverage.validSamples,0);assert.match(h.factualReply,/没有.*有效读数/);assert.ok(!h.factualReply.includes('99'));assert.ok(!h.factualReply.includes('本段记录范围'));
});

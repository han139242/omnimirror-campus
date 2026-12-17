import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NotificationSummaries } from '../lib/notification-summary.mjs';
import { Store } from '../lib/store.mjs';

test('owner can delete exactly one inbox message and old companion retries cannot restore it', async t=>{
 const runtime=mkdtempSync(join(tmpdir(),'campus-inbox-delete-'));
 const root=fileURLToPath(new URL('../',import.meta.url)),base='http://127.0.0.1:20751';
 const offline='globalThis.fetch=()=>Promise.reject(new Error("No external requests in this test"));';
 const child=spawn(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(offline),'server.mjs'],{
  cwd:root,env:{...process.env,CAMPUS_DATA_DIR:runtime,CAMPUS_HOST:'127.0.0.1',CAMPUS_PORT:'20751',
   CAMPUS_MQTT_PORT:'20752',CAMPUS_AI_APPROVED:'no',CAMPUS_TLS_CERT:'',CAMPUS_TLS_KEY:'',CAMPUS_DEMO:'no'},
 });
 let errors='';child.stderr.on('data',chunk=>{errors+=chunk;});child.stdout.resume();
 const exit=once(child,'exit');
 t.after(async()=>{if(child.exitCode===null)child.kill();await exit;rmSync(runtime,{recursive:true,force:true});});
 for(let n=0;n<80;n++){
  if(await fetch(base+'/api/health').then(response=>response.ok,()=>false))break;
  if(n===79)throw Error(errors||'Local fixture did not start');
  await new Promise(resolve=>setTimeout(resolve,40));
 }

 const secrets=JSON.parse(readFileSync(join(runtime,'access.json')));
 const call=async(path,body,headers={})=>{
  const response=await fetch(base+path,{method:body===undefined?'GET':'POST',
   headers:{...headers,...(body===undefined?{}:{'Content-Type':'application/json'})},
   body:body===undefined?undefined:JSON.stringify(body)});
  return {response,value:await response.json()};
 };
 const login=await call('/api/login',{pin:secrets.ownerPin});
 assert.equal(login.response.status,200);
 const cookie={Cookie:login.response.headers.get('set-cookie').split(';')[0]};
 const owner=(path,body)=>call(path,body,cookie);
 const bearer=token=>({Authorization:'Bearer '+token});
 const companion=await owner('/api/companion/pair',{});
 assert.equal(companion.response.status,200);
 const phone=bearer(companion.value.token),edge=bearer(secrets.deviceToken);
 const relay=await owner('/api/notification-relay',{});
 assert.equal(relay.response.status,200);
 const delivery={app:'com.tencent.mm',key:'same-phone-key',title:'实验群',text:'今晚8点开会。',postedAt:Date.now(),_queueId:randomUUID()};
 const sync=notification=>call('/api/companion/sync',{name:'隔离测试手机',battery:60,sampledAt:Date.now(),notifications:[notification]},phone);
 assert.equal((await sync(delivery)).response.status,200);
 const other=await owner('/api/inbox',{app:'测试来源',title:'实验群',text:'带实验报告。'});
 assert.equal(other.response.status,200);
 const original=(await owner('/api/inbox')).value.messages.find(message=>message.key===delivery.key);
 assert.ok(original);

 // Seed a real, source-bound digest with a local fake completion. No API calls leave the fixture.
 const summary=await fetch(base+'/api/inbox/summary-settings',{method:'PUT',headers:{...cookie,'Content-Type':'application/json'},body:'{"enabled":true}'});
 assert.equal(summary.status,200);
 const db=new Store(join(runtime,'campus.sqlite'));
 try{
  let now=Date.now();
  const worker=new NotificationSummaries(db,{now:()=>now,available:()=>true,complete:async()=>({message:{content:JSON.stringify({
   summaries:[],events:[{text:'今晚8点开会，记得带实验报告。',sources:[{id:original.id,quote:delivery.text},{id:other.value.id,quote:'带实验报告。'}]}],
  })}})});
  await worker.tick();now+=5100;await worker.tick();
 }finally{db.db.close();}
 const before=(await owner('/api/state')).value;
 assert.equal(before.view.notificationDigest.events.length,1);

 const remove='/api/inbox/delete',body={id:original.id};
 for(const headers of [{},phone,edge,bearer(relay.value.token)])assert.equal((await call(remove,body,headers)).response.status,401);
 for(const badId of [17,[original.id],` ${original.id}`])assert.equal((await owner(remove,{id:badId})).response.status,400);
 assert.equal((await owner(remove,{id:randomUUID()})).response.status,404);
 assert.equal((await owner('/api/inbox')).value.messages.length,2);

 const removed=await owner(remove,body);
 assert.equal(removed.response.status,200);
 assert.deepEqual(removed.value,{ok:true,version:before.version});
 assert.equal((await owner(remove,body)).response.status,404);
 assert.equal((await sync(delivery)).response.status,200);
 assert.deepEqual((await owner('/api/inbox')).value.messages.map(message=>message.id),[other.value.id]);
 const after=(await owner('/api/state')).value;
 const pi=await call('/api/device/sync',undefined,edge);
 assert.deepEqual(after.view.messages.map(message=>message.id),[other.value.id]);
 assert.deepEqual(pi.value.plan.messages.map(message=>message.id),[other.value.id]);
 assert.equal(after.view.notificationDigest,null);
 assert.equal(pi.value.plan.notificationDigest,null);

 assert.equal((await sync({...delivery,_queueId:randomUUID(),postedAt:delivery.postedAt+1,text:'开完会了。'})).response.status,200);
 const fresh=(await owner('/api/inbox')).value.messages.find(message=>message.key===delivery.key);
 assert.notEqual(fresh?.id,original.id);
 assert.equal(fresh?.text,'开完会了。');
});

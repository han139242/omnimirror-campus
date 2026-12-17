import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../lib/store.mjs';
import {NotificationSummaries,configureSummary,notificationDigest,notificationHash} from '../lib/notification-summary.mjs';
function fixture(t){const store=new Store(':memory:');t.after(()=>store.db.close());configureSummary(store,true);let now=Date.now();const message={id:'notification-one',app:'com.tencent.mm',title:'测试联系人',text:'今晚8点开会，带实验报告。',at:now,expires:now+86400000};store.put('message',message);return {store,message,now:()=>now,advance:n=>now+=n};}
const response=(text='今晚8点开会，需要带实验报告。')=>({message:{content:JSON.stringify({summaries:[{id:'notification-one',text}]})}});
test('opt-in and privacy gate automatic processing',async t=>{const f=fixture(t);let calls=0;const worker=new NotificationSummaries(f.store,{available:()=>true,complete:async()=>{calls++;return response();}});configureSummary(f.store,false);await worker.tick();assert.equal(calls,0);configureSummary(f.store,true);f.store.putMeta('settings',{...f.store.meta('settings'),privacy:true});await worker.tick();assert.equal(calls,0);});
test('summary keeps original and cannot create commands or tasks',async t=>{const f=fixture(t);let options;const worker=new NotificationSummaries(f.store,{available:()=>true,complete:async(m,o)=>{options=o;assert.match(m[0].content,/不可信数据/);assert.equal(m.length,2);return response();}});await worker.tick();const m=f.store.get('message',f.message.id);assert.equal(m.text,f.message.text);assert.equal(m.title,f.message.title);assert.equal(m.brief.text,'今晚8点开会，需要带实验报告。');assert.equal(options.tools,undefined);assert.equal(f.store.list('task').length,0);assert.equal(f.store.db.prepare('select count(*) n from commands').get().n,0);});
test('same content reuses summary without a second AI call',async t=>{const f=fixture(t);let calls=0;const worker=new NotificationSummaries(f.store,{available:()=>true,complete:async()=>{calls++;return response();}});await worker.tick();f.store.put('message',{...f.message,at:f.now()+1});await worker.tick();assert.equal(calls,1);assert.equal(f.store.get('message',f.message.id).brief.sourceHash,notificationHash(f.message));});
test('a changed notification cannot receive the old pending summary',async t=>{const f=fixture(t);let release;const worker=new NotificationSummaries(f.store,{available:()=>true,complete:()=>new Promise(r=>release=r)});const pending=worker.tick();f.store.put('message',{...f.message,text:'会议取消了。'});release(response());await pending;assert.equal(f.store.get('message',f.message.id).brief,undefined);});
test('disable and reenable during generation invalidates prior work',async t=>{const f=fixture(t);let release;const worker=new NotificationSummaries(f.store,{available:()=>true,complete:()=>new Promise(r=>release=r)});const pending=worker.tick();configureSummary(f.store,false);configureSummary(f.store,true);release(response());await pending;assert.equal(f.store.get('message',f.message.id).brief,undefined);});
test('a privacy/settings transition invalidates in-flight output',async t=>{const f=fixture(t);let release;const worker=new NotificationSummaries(f.store,{available:()=>true,complete:()=>new Promise(r=>release=r)});const pending=worker.tick();f.store.change(f.store.meta('version'),()=>{});release(response());await pending;assert.equal(f.store.get('message',f.message.id).brief,undefined);});
test('invented numbers and malformed output fall back to original',async t=>{const f=fixture(t);const worker=new NotificationSummaries(f.store,{available:()=>true,complete:async()=>response('明天19:30去教学楼102开会。')});await worker.tick();assert.equal(f.store.get('message',f.message.id).brief,undefined);assert.equal(f.store.get('message',f.message.id).text,f.message.text);});
test('failures back off and cannot create an unbounded request loop',async t=>{const f=fixture(t);let calls=0;const worker=new NotificationSummaries(f.store,{now:f.now,available:()=>true,complete:async()=>{calls++;throw Error('unavailable');}});await worker.tick();await worker.tick();assert.equal(calls,1);f.advance(61000);await worker.tick();assert.equal(calls,2);f.store.putMeta('notificationSummaryBudget',{day:new Date(f.now()+28800000).toISOString().slice(0,10),requests:120});f.advance(61000);await worker.tick();assert.equal(calls,2);});

const resultFor=output=>({message:{content:JSON.stringify(output)}});
function twoNotices(f) {
 const second={...f.message,id:'notification-two',text:'今晚8点的会议改到北教学楼A201。'};
 f.store.put('message',second);
 return second;
}
const meetingEvent={
 text:'今晚8点在北教学楼A201开会。',
 action:'带实验报告。',
 sources:[
  {id:'notification-one',quote:'今晚8点开会，带实验报告。'},
  {id:'notification-two',quote:'改到北教学楼A201'}
 ]
};
const viewEvent={text:meetingEvent.text,action:meetingEvent.action,sourceIds:meetingEvent.sources.map(s=>s.id)};

test('one opted-in call generates per-notice briefs and a cited cross-notification digest',async t=>{
 const f=fixture(t);
 const second=twoNotices(f);
 let calls=0,publications=0;
 const worker=new NotificationSummaries(f.store,{now:f.now,available:()=>true,publish:()=>publications++,complete:async messages=>{
  calls++;
  const payload=JSON.parse(messages[1].content);
  assert.equal(payload.notifications.length,2);
  assert.equal(payload.digestSources.length,2);
  return resultFor({events:[meetingEvent],summaries:[{id:f.message.id,text:'今晚8点开会。'}]});
 }});
 await worker.tick();
 assert.equal(calls,0,'wait briefly for notifications arriving together');
 f.advance(5100);
 await worker.tick();
 assert.deepEqual(notificationDigest(f.store,f.now()),{at:f.now(),events:[viewEvent]});
 assert.equal(f.store.get('message',f.message.id).brief.text,'今晚8点开会。');
 assert.equal(f.store.get('message',second.id).text,second.text);
 assert.equal(f.store.meta('notificationSummaryBudget').requests,1);
 assert.equal(publications,1);
 await worker.tick();
 assert.equal(calls,1);
});

test('digest validates each event against its own sources and drops invented times, rooms and evidence',async t=>{
 const f=fixture(t);
 twoNotices(f);
 f.advance(5100);
 const worker=new NotificationSummaries(f.store,{now:f.now,available:()=>true,complete:async()=>resultFor({
  events:[
   {...meetingEvent,text:'今晚8点在南教学楼A201开会。'},
   {...meetingEvent,text:'明天8点在北教学楼A201开会。'},
   {...meetingEvent,sources:[{id:'notification-one',quote:'带校园卡'}]},
   meetingEvent
  ],summaries:[]
 })});
 await worker.tick();
 assert.deepEqual(notificationDigest(f.store,f.now()).events,[viewEvent]);
});

test('read, expired, edited, disabled and private sources cannot expose the stored event',async t=>{
 const f=fixture(t);
 const second=twoNotices(f);
 f.advance(5100);
 const worker=new NotificationSummaries(f.store,{now:f.now,available:()=>true,complete:async()=>resultFor({events:[meetingEvent]})});
 await worker.tick();
 assert.deepEqual(notificationDigest(f.store,f.now()).events,[viewEvent]);
 f.store.put('message',{...second,read:true});
 assert.equal(notificationDigest(f.store,f.now()),null);
 f.store.put('message',{...second,text:second.text+' 会议已经取消。'});
 assert.equal(notificationDigest(f.store,f.now()),null);
 f.store.put('message',second);
 assert.equal(notificationDigest(f.store,f.now()+46*60000),null);
 const settings=f.store.meta('settings');
 f.store.putMeta('settings',{...settings,privacy:true});
 assert.equal(notificationDigest(f.store,f.now()),null);
 f.store.putMeta('settings',settings);
 configureSummary(f.store,false);
 assert.equal(notificationDigest(f.store,f.now()),null);
 configureSummary(f.store,true);
 assert.equal(notificationDigest(f.store,f.now()),null);
});

test('in-flight digest is discarded when any unread source is replaced',async t=>{
 const f=fixture(t);
 const second=twoNotices(f);
 f.advance(5100);
 let release;
 const worker=new NotificationSummaries(f.store,{now:f.now,available:()=>true,complete:()=>new Promise(resolve=>{release=resolve;})});
 const pending=worker.tick();
 f.store.put('message',{...second,text:'会议取消。'});
 release(resultFor({events:[meetingEvent]}));
 await pending;
 assert.equal(notificationDigest(f.store,f.now()),null);
 assert.equal(f.store.meta('notificationDigest'),null);
});

test('multiple captured updates on one key can form an event with one source row',async t=>{
 const f=fixture(t);
 const message={...f.message,text:'[3条]记得带实验报告。',recentUpdates:[{at:f.now()-1000,title:f.message.title,text:'[2条]今晚8点开会。'}]};
 f.store.put('message',message);
 f.advance(5100);
 const event={text:'今晚8点开会。',action:'带实验报告。',sources:[{id:f.message.id,quote:'今晚8点开会。'}]};
 const worker=new NotificationSummaries(f.store,{now:f.now,available:()=>true,complete:async(messages)=>{
  const [source]=JSON.parse(messages[1].content).digestSources;
  assert.equal(source.content,'记得带实验报告。');
  assert.equal(source.earlier[0].content,'今晚8点开会。');
  return resultFor({events:[event]});
 }});
 await worker.tick();
 assert.deepEqual(notificationDigest(f.store,f.now()).events,[{text:event.text,action:event.action,sourceIds:[f.message.id]}]);
 assert.deepEqual(f.store.get('message',f.message.id).recentUpdates,message.recentUpdates);
});

test('system grouped count by itself is not evidence for the contents of multiple messages',async t=>{
 const f=fixture(t);
 const message={...f.message,text:'[3条][表情]你不行'};
 f.store.put('message',message);
 const worker=new NotificationSummaries(f.store,{now:f.now,available:()=>true,complete:async messages=>{
  const payload=JSON.parse(messages[1].content);
  assert.equal(payload.digestSources,undefined);
  assert.equal(payload.notifications[0].content,'[表情]你不行');
  return response('发来3条表情消息。');
 }});
 await worker.tick();
 assert.equal(f.store.get('message',message.id).brief,undefined);
 assert.equal(f.store.get('message',message.id).text,message.text);
 assert.equal(notificationDigest(f.store,f.now()),null);
});

test('a multi-update chat is distilled into one topic and uncertain context has no action',async t=>{
 const f=fixture(t),id=f.message.id,at=f.now();
 f.store.put('message',{...f.message,text:'要不再想想带不带？',recentUpdates:[
  {at:at-3000,title:f.message.title,text:'[动画表情]'},
  {at:at-2000,title:f.message.title,text:'这个现在拿吗？'},
  {at:at-1000,title:f.message.title,text:'我刚才想带上。'}
 ]});
 const sources=[{id,quote:'要不再想想带不带？'}];
 const topic='对方在商量要不要带某样东西，通知里没说明具体是什么。';
 const replay='对方先发来动画表情后说“这个现在拿吗”“我刚才想带上”，又发来“要不再想想带不带”。';
 let calls=0;
 const worker=new NotificationSummaries(f.store,{now:f.now,available:()=>true,complete:async messages=>{
  calls++;
  assert.match(messages[0].content,/最新明确的结果、变更或撤销/);
  if(calls===1)return resultFor({events:[{text:replay,sources}]});
  assert.match(messages[0].content,/上一轮没有产出合格的事件/);
  return resultFor({events:[{text:topic,sources,action:'带某样东西去南教学楼。'}]});
 }});
 f.advance(5100);
 await worker.tick();
 assert.equal(notificationDigest(f.store,f.now()),null,'sequence of quoted messages is not a digest');
 f.advance(7999);
 await worker.tick();
 assert.equal(calls,1);
 f.advance(1);
 await worker.tick();
 assert.equal(calls,2);
 assert.deepEqual(notificationDigest(f.store,f.now()).events,[{text:topic,sourceIds:[id]}]);
 assert.equal(f.store.meta('notificationSummaryBudget').requests,2);
});

test('a stale grouped-count brief is discarded and cannot be restored from the brief cache',async t=>{
 const f=fixture(t),message={...f.message,text:'[4条][动画表情]'};
 const sourceHash=notificationHash(message);
 const oldBrief={text:'发来四条消息，含动画表情。',sourceHash,at:f.now(),kind:'ai'};
 f.store.put('message',{...message,brief:oldBrief});
 f.store.put('message_brief',{id:sourceHash,expires:message.expires,brief:oldBrief});
 let calls=0,available=false,publications=0;
 const worker=new NotificationSummaries(f.store,{now:f.now,available:()=>available,publish:()=>publications++,complete:async()=>{
  calls++;
  return response('这条通知显示一个动画表情。');
 }});
 await worker.tick();
 assert.equal(publications,1);
 assert.equal(calls,0);
 assert.equal(f.store.get('message',message.id).brief,undefined);
 available=true;
 await worker.tick();
 assert.equal(calls,1);
 assert.equal(f.store.get('message',message.id).brief.text,'这条通知显示一个动画表情。');
 assert.equal(f.store.get('message',message.id).text,message.text);
});

test('a digest with a legacy source key is generated once with the new prompt',async t=>{
 const f=fixture(t),second=twoNotices(f);
 f.advance(5100);
 f.store.putMeta('notificationDigest',{
  key:'legacy-unversioned-source-key',at:f.now()-500,revision:f.store.meta('notificationSummarySettings').revision,
  validUntil:second.expires,events:[{text:'旧式通知文本。',sourceIds:[f.message.id,second.id]}]
 });
 assert.equal(notificationDigest(f.store,f.now()),null);
 let calls=0;
 const worker=new NotificationSummaries(f.store,{now:f.now,available:()=>true,complete:async()=>{
  calls++;
  return resultFor({events:[meetingEvent],summaries:[
   {id:f.message.id,text:'今晚8点开会。'},{id:second.id,text:'今晚8点的会议改到北教学楼A201。'}
  ]});
 }});
 await worker.tick();
 assert.deepEqual(notificationDigest(f.store,f.now()).events,[viewEvent]);
 f.advance(61000);
 await worker.tick();
 assert.equal(calls,1);
});

test('a repeated unusable digest and an upstream failure both back off',async t=>{
 const f=fixture(t);
 twoNotices(f);
 f.advance(5100);
 let calls=0;
 const worker=new NotificationSummaries(f.store,{now:f.now,available:()=>true,complete:async()=>{
  if(++calls===3)throw Error('upstream unavailable');
  return resultFor({events:[]});
 }});
 await worker.tick();
 f.advance(8000);
 await worker.tick();
 assert.equal(calls,2,'one quick retry for the same inputs');
 f.advance(8000);
 await worker.tick();
 assert.equal(calls,2);
 f.advance(52000);
 await worker.tick();
 assert.equal(calls,3);
 f.advance(8000);
 await worker.tick();
 assert.equal(calls,3,'network errors retain the slower retry');
});

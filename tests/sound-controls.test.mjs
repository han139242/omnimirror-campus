import test from 'node:test';
import assert from 'node:assert/strict';
import {SoundControls,soundReadiness} from '../public/sound-controls.js';

function fixture({reserveTrace}={}){
 const elements=new Map();
 const el=id=>elements.get(id)||elements.set(id,{id,hidden:false,value:'20',textContent:'',disabled:false,removeAttribute(name){delete this[name];}}).get(id);
 const buttons=['notification','reminder','alert'].map(sound=>({dataset:{playSound:sound},disabled:false}));
 const remoteButton={dataset:{playSound:'notification'},disabled:false,closest:()=>({id:'remote-sound-panel'})};
 const root={getElementById:el,querySelectorAll:()=>[...buttons,remoteButton]};
 const device={state:{audio:{volume:20,present:true,cues:{supported:true,available:true,playing:false}}}};
 const writes=[];
 const connection={online:true,session:1};
 const control=new SoundControls({root,device:()=>device,online:()=>connection.online,session:()=>connection.session,reserveTrace,refresh:async()=>{},api:async(path,method,body)=>{
  if(method==='POST'){writes.push(body);return{id:body.requestId};}
  const command=writes.find(entry=>path.endsWith(entry.requestId));
  return {id:command.requestId,action:command.action,result:{ok:true,reply:'设备已执行'}};
 }});
 return {control,device,el,buttons,remoteButton,writes,connection};
}

const flush=()=>new Promise(resolve=>setImmediate(resolve));
async function advance(t,ms){
 for(let remaining=ms;remaining>0;){
  const step=Math.min(remaining,500);
  t.mock.timers.tick(step);
  remaining-=step;
  await flush();
 }
}

test('unavailable, old firmware, privacy and offline states cannot advertise ready',()=>{
 const {device}=fixture();
 assert.equal(soundReadiness(device,true).ready,true);
 assert.equal(soundReadiness(device,false).ready,false);
 device.state.audio.cues.supported=false;assert.equal(soundReadiness(device,true).ready,false);
 device.state.audio.cues.supported=true;device.state.audio.cues.blockedReason='隐私模式';
 assert.equal(soundReadiness(device,true).reason,'隐私模式');
});

test('a lost POST reply is rechecked with a read-only lookup even while audio is busy',async()=>{
 const {control,buttons,writes,el,device}=fixture();
 const lookups=[];
 control.api=async(path,method,body)=>{
  if(method==='POST'){writes.push(body);throw Error('response lost');}
  lookups.push(path);
  return {id:writes[0].requestId,action:'play_sound',result:{ok:true,reply:'播放完成'}};
 };
 await control.play('notification');
 assert.equal(el('sound-retry').hidden,false);
 assert.ok(buttons.every(b=>b.disabled));
 const original=writes[0];
 device.state.audio.cues.playing=true;
 device.state.audio.cues.commandId='different-current-sound-0001';
 await control.retry();
 assert.equal(writes.length,1);
 assert.deepEqual(lookups,['/api/commands/'+original.requestId]);
 assert.equal(control.retryRequest,null);
 assert.ok(buttons.every(b=>b.disabled));
 assert.equal(el('sound-command-id').textContent,original.requestId);
 assert.match(el('sound-receipt-link').href,new RegExp(original.requestId));
});

test('a device-reported quiet refusal is displayed as refusal',async()=>{
 const {control,el}=fixture();
 control.api=async(path,method,body)=>method==='POST'?{id:body.requestId}:{action:'play_sound',result:{ok:false,code:'audio_quiet',reply:'勿扰时段内未播放'}};
 await control.play('alert');
 assert.equal(el('sound-result').textContent,'勿扰时段内未播放');
 assert.equal(el('sound-retry').hidden,true);
});

test('the receipt can be looked up with an offline or privacy-blocked mirror',async()=>{
 const {control,device,writes,el,connection}=fixture();
 control.api=async(path,method,body)=>{
  if(method==='POST'){writes.push(body);throw Error('没有收到回复');}
  assert.equal(path,'/api/commands/'+writes[0].requestId);
  return {id:writes[0].requestId,action:'play_sound',result:{ok:false,reply:'隐私模式下未播放'}};
 };
 await control.play('notification','remote');
 assert.equal(writes.length,1);
 device.state.audio.cues.blockedReason='隐私模式';
 connection.online=false;
 control.render();
 assert.equal(el('remote-sound-retry').disabled,false);
 await control.retry('remote');
 assert.equal(writes.length,1);
 assert.equal(el('remote-command-state').textContent,'隐私模式下未播放');
 assert.equal(control.retryRequest,null);
});

test('stop targets the known playing command and never a later unrelated sound',async()=>{
 const {control,device,writes}=fixture();
 device.state.audio.cues.commandId='sound-playing-0001';device.state.audio.cues.playing=true;
 await control.stop();
 assert.equal(writes[0].action,'stop_sound');
 assert.deepEqual(writes[0].params,{targetCommandId:'sound-playing-0001'});
});

test('live refresh preserves a volume being edited until its acknowledged save',async()=>{
 const {control,device,el}=fixture();
 el('sound-volume').value='35';el('sound-volume').oninput();
 device.state.audio.volume=20;control.render();assert.equal(el('sound-volume').value,'35');
 await control.volume();assert.equal(control.volumeEditing,false);
});

test('a late play result cannot overwrite a newer stop result and receipt number',async()=>{
 const {control,device,el}=fixture();
 let finishPlay,playing;
 const queued=new Promise(r=>playing=r);
 control.api=async(path,method,body)=>{
  if(method==='POST')return{id:body.requestId};
  if(path.includes('stop-target'))return {action:'stop_sound',result:{ok:true,reply:'STOP_RESULT'}};
  playing();return new Promise(resolve=>finishPlay=()=>resolve({action:'play_sound',result:{ok:false,reply:'PLAY_RESULT'}}));
 };
 const play=control.run({requestId:'play-target-0001',action:'play_sound',params:{sound:'alert'}});
 await queued;
 device.state.audio.cues.commandId='play-target-0001';device.state.audio.cues.playing=true;
 await control.run({requestId:'stop-target-0001',action:'stop_sound',params:{targetCommandId:'play-target-0001'}});
 finishPlay();await play;
 assert.equal(el('sound-command-id').textContent,'stop-target-0001');
 assert.equal(el('sound-result').textContent,'STOP_RESULT');
});

test('the clicked surface owns the receipt while volume draft and command state are shared',async()=>{
 const {control,el,device,writes}=fixture();
 let acknowledge,receiptRequested;
 const polling=new Promise(resolve=>{receiptRequested=resolve;});
 control.api=async(path,method,body)=>{
  if(method==='POST'){writes.push(body);return{id:body.requestId};}
  receiptRequested();
  return new Promise(resolve=>{acknowledge=resolve;});
 };
 el('remote-volume').value='0';el('remote-volume').oninput();
 assert.equal(el('sound-volume').value,'0');
 assert.equal(writes.length,0);
 const saving=el('remote-volume-apply').onclick();
 await polling;
 const [command]=writes;
 assert.equal(command.action,'set_volume');
 assert.deepEqual(command.params,{value:0});
 assert.equal(el('sound-volume-apply').disabled,true);
 assert.equal(await el('sound-volume-apply').onclick(),undefined);
 assert.equal(writes.length,1);
 assert.equal(el('sound-trace').hidden,true);
 assert.match(el('remote-command-link').href,new RegExp(command.requestId));
 assert.match(el('remote-command-state').textContent,/等待/);
 acknowledge({id:command.requestId,action:'set_volume',state:'executed',result:{ok:true,reply:'音量已设置为0%。',at:100}});
 await saving;
 assert.equal(el('sound-result').textContent,'');
 assert.equal(el('remote-command-state').textContent,'音量已设置为0%。');
 assert.equal(el('sound-volume-value').textContent,'0%');
 assert.equal(el('remote-volume-state').textContent,'当前音量 0%');
 device.sampledAt=101;device.state.audio.volume=40;control.render();
 assert.equal(el('remote-volume-value').textContent,'40%');
});

test('Remote sound uses the unified trace and expiry states do not claim playback',async()=>{
 const {control,remoteButton,el,device,writes}=fixture();
 device.state.audio.cues.blockedReason='勿扰时段';control.render();
 assert.equal(remoteButton.disabled,true);
 await remoteButton.onclick();assert.equal(writes.length,0);
 device.state.audio.cues.blockedReason=null;control.render();
 control.api=async(path,method,body)=>{
  if(method==='POST'){writes.push(body);return{id:body.requestId};}
  return {id:writes[0].requestId,action:'play_sound',state:'expired',deliveryStatus:'timeout'};
 };
 await remoteButton.onclick();
 assert.equal(el('sound-trace').hidden,true);
 assert.equal(el('remote-command-trace').hidden,false);
 assert.match(el('remote-command-link').href,new RegExp(writes[0].requestId));
 assert.match(el('remote-command-state').textContent,/执行情况未确认/);
 assert.doesNotMatch(el('remote-command-state').textContent,/已播放/);
});

test('receipt polling survives transient GET failures and loss of live telemetry across a 30-second command TTL',async t=>{
 const {control,remoteButton,el,writes,connection}=fixture();
 t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
 connection.online=false;control.render();
 assert.ok(remoteButton.disabled&&el('remote-volume').disabled);
 await remoteButton.onclick();assert.equal(writes.length,0);
 connection.online=true;control.render();
 const start=Date.now();
 let reads=0;
 control.api=async(path,method,body)=>{
  if(method==='POST'){writes.push(body);connection.online=false;return{id:body.requestId,expires:start+30_000};}
  assert.equal(path,'/api/commands/'+writes[0].requestId);
  if(++reads<=2)throw Error('暂时无法获取回执');
  const terminal=Date.now()-start>=29_000;
  return {id:writes[0].requestId,action:'play_sound',expires:start+30_000,state:terminal?'executed':'pending',
   result:terminal?{ok:true,reply:'提示音已播放完成。',at:Date.now()}:null};
 };
 const action=remoteButton.onclick();
 await flush();
 await advance(t,31_000);
 await action;
 assert.ok(reads>2);
 assert.equal(writes.length,1);
 assert.equal(el('remote-sound-retry').hidden,true);
 assert.match(el('remote-command-link').href,new RegExp(writes[0].requestId));
 assert.match(el('remote-command-state').textContent,/以现场听音确认/);
});

test('404 for an unconfirmed receipt unlocks playback and requires a new explicit click',async()=>{
 const {control,remoteButton,el,writes}=fixture();
 control.api=async(path,method,body)=>{
  if(method==='POST'){
   writes.push(body);
   if(writes.length===1)throw Error('发送连接中断');
   return{id:body.requestId};
  }
  if(path.endsWith(writes[0].requestId))throw Object.assign(Error('命令不存在'),{status:404});
  return {id:writes[1].requestId,action:'play_sound',result:{ok:true,reply:'提示音已播放完成。'}};
 };
 await remoteButton.onclick();
 assert.equal(el('remote-sound-retry').hidden,false);
 await control.retry('remote');
 assert.equal(writes.length,1);
 assert.equal(control.retryRequest,null);
 assert.equal(remoteButton.disabled,false);
 await remoteButton.onclick();
 assert.equal(writes.length,2);
 assert.notEqual(writes[0].requestId,writes[1].requestId);
});

test('the background rechecks an uncertain receipt even when the mirror is offline',async t=>{
 const {control,remoteButton,el,writes,connection}=fixture();
 t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
 let recovered=false,lookups=0;
 control.api=async(path,method,body)=>{
  if(method==='POST'){
   writes.push(body);
   connection.online=false;
   return {id:body.requestId};
  }
  lookups++;
  assert.equal(path,'/api/commands/'+writes[0].requestId);
  if(!recovered)throw Error('查询连接中断');
  return {id:writes[0].requestId,action:'play_sound',result:{ok:true,reply:'提示音已播放完成。'}};
 };
 const action=remoteButton.onclick();
 await flush();
 await advance(t,36_000);
 await action;
 assert.equal(el('remote-sound-retry').hidden,false);
 assert.equal(writes.length,1);
 const oldLookups=lookups;
 recovered=true;
 await control.syncReceipt();
 await flush();
 assert.ok(lookups>oldLookups);
 assert.equal(writes.length,1);
 assert.equal(control.retryRequest,null);
 assert.equal(remoteButton.disabled,true);
 assert.match(el('remote-command-state').textContent,/提示音已播放完成/);
});

test('a matching terminal playback receipt releases only its own stale hardware busy state',async()=>{
 const {control,remoteButton,device,writes}=fixture();
 const cues=device.state.audio.cues;
 control.api=async(path,method,body)=>{
  if(method==='POST'){
   writes.push(body);
   cues.playing=true;
   cues.commandId=body.requestId;
   return {id:body.requestId};
  }
  return {id:cues.commandId,action:'play_sound',state:'executed',result:{ok:true,at:Date.now(),reply:'提示音已播放完成。'}};
 };
 await remoteButton.onclick();
 assert.equal(cues.playing,true);
 assert.equal(remoteButton.disabled,false);
 const original=cues.commandId;
 cues.commandId='genuine-different-play-0001';control.render();
 assert.equal(remoteButton.disabled,true);
 await remoteButton.onclick();
 assert.equal(writes.length,1);
 cues.commandId=original;control.render();
 await remoteButton.onclick();
 assert.equal(writes.length,2);
 assert.notEqual(writes[0].requestId,writes[1].requestId);
});

test('a refused submit stays out of the receipt trace while a failed lookup retains it',async t=>{
 const {control,remoteButton,el}=fixture();
 t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
 const unavailable=()=>Object.assign(Error('设备连接暂不可用。'),{status:503});
 control.api=async()=>{throw unavailable();};
 await remoteButton.onclick();
 assert.equal(el('remote-command-trace').hidden,true);
 assert.equal(el('remote-command-link').href,undefined);
 assert.equal(el('remote-sound-result').textContent,'设备连接暂不可用。');

 let submitted;
 control.api=async(path,method,body)=>{
  if(method==='POST'){submitted=body;return{id:body.requestId};}
  throw unavailable();
 };
 const action=remoteButton.onclick();
 await flush();
 await advance(t,36_000);
 await action;
 assert.equal(el('remote-command-trace').hidden,false);
 assert.match(el('remote-command-link').href,new RegExp(submitted.requestId));
 assert.equal(el('remote-sound-retry').hidden,false);
});

test('a new remote action or logout makes an earlier audio receipt unable to change the trace',async()=>{
 let epoch=0;
 const {control,remoteButton,el,connection}=fixture({reserveTrace:()=>{const claim=++epoch;return ()=>claim===epoch;}});
 let resolveReceipt,started;
 const waitForPoll=()=>new Promise(resolve=>{started=resolve;});
 control.api=async(path,method,body)=>{
  if(method==='POST')return{id:body.requestId};
  started();return new Promise(resolve=>{resolveReceipt=resolve;});
 };
 const firstPoll=waitForPoll(),first=remoteButton.onclick();await firstPoll;
 ++epoch;
 el('remote-command-state').textContent='镜面唤醒已执行。';
 el('remote-command-link').href='/records?commandId=newer-wake';
 resolveReceipt({action:'play_sound',result:{ok:true,reply:'过时声音回执'}});await first;
 assert.equal(el('remote-command-state').textContent,'镜面唤醒已执行。');
 assert.match(el('remote-command-link').href,/newer-wake/);

 const secondPoll=waitForPoll(),second=remoteButton.onclick();await secondPoll;
 connection.session++;connection.online=false;control.reset();
 resolveReceipt({action:'play_sound',result:{ok:true,reply:'退出前的声音回执'}});await second;
 assert.equal(el('remote-command-state').textContent,'');
 assert.equal(el('remote-command-trace').hidden,true);
 assert.equal(el('remote-command-link').href,undefined);
 assert.equal(control.pending.size,0);
});

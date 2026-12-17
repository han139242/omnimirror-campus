// Isolated local fixture; no requests or simulated telemetry reach the real platform.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {validateCommand} from '../lib/commands.mjs';
import {actionLabel} from '../public/records-language.js';

test('sound commands admit only named local presets and a bound stop target',()=>{
 assert.deepEqual(validateCommand('play_sound',{sound:'alert'}),{sound:'alert'});
 assert.throws(()=>validateCommand('play_sound',{sound:'../../unknown.wav'}));
 assert.throws(()=>validateCommand('stop_sound',{targetCommandId:'x'}));
 assert.deepEqual(validateCommand('stop_sound',{targetCommandId:'sound-request-001'}),{targetCommandId:'sound-request-001'});
 assert.equal(actionLabel('play_sound',{sound:'notification'}),'音箱播放提示音');
 assert.equal(actionLabel('stop_sound'),'停止指定音箱提示音');
});

test('speaker HTTP: authenticated capability, stable IDs, immutable intent and exact receipt lookup',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'campus-sound-api-')),base='http://127.0.0.1:20731',deviceId='speaker-http-fixture';
 const child=spawn(process.execPath,['server.mjs'],{cwd:fileURLToPath(new URL('../',import.meta.url)),env:{...process.env,CAMPUS_DATA_DIR:dir,CAMPUS_HOST:'127.0.0.1',CAMPUS_PORT:'20731',CAMPUS_MQTT_PORT:'20732',CAMPUS_AI_APPROVED:'no',CAMPUS_TLS_CERT:'',CAMPUS_TLS_KEY:'',CAMPUS_DEVICE_ID:deviceId}});
 let errors='';child.stderr.on('data',d=>errors+=d);child.stdout.resume();
 t.after(async()=>{const exit=new Promise(r=>child.once('exit',r));child.kill();await exit;rmSync(dir,{recursive:true,force:true});});
 for(let i=0;i<100;i++){try{if((await fetch(base+'/api/health')).ok)break;}catch{}await new Promise(r=>setTimeout(r,40));if(i===99)throw Error(errors);}
 const secrets=JSON.parse(readFileSync(join(dir,'access.json')));
 const login=await fetch(base+'/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pin:secrets.ownerPin})});
 const owner={'Content-Type':'application/json',Cookie:login.headers.get('set-cookie').split(';')[0]},device={'Content-Type':'application/json',Authorization:'Bearer '+secrets.deviceToken};
 const post=(path,data,headers=owner)=>fetch(base+path,{method:'POST',headers,body:JSON.stringify(data)});
 const sound=(requestId,preset='notification')=>({action:'play_sound',params:{sound:preset},requestId});
 assert.equal((await post('/api/commands',sound('sound-auth-0001'),{'Content-Type':'application/json'})).status,401);
 assert.equal((await post('/api/commands',sound('sound-offline-01'))).status,503);
 let seq=0;
 const capability=async(supported,available=true)=>{
  for(const channel of ['status','telemetry'])assert.equal((await post('/api/device/'+channel,{deviceId,seq:++seq,sampledAt:Date.now(),quality:'ok',state:{audio:{present:true,available:true,enabled:true,volume:20,cues:{supported,available,playing:false}}}},device)).status,200);
 };
 await capability(false);
 assert.equal((await post('/api/commands',sound('sound-old-edge-01'))).status,503);
 await capability(true);
 const created=await (await post('/api/commands',sound('sound-exact-id-01'))).json();
 assert.equal(created.id,'sound-exact-id-01');
 assert.equal((await fetch(base+'/sound-controls.js')).status,200);
 assert.equal((await post('/api/commands',sound(created.id,'alert'))).status,409);
 const at=Date.now();
 const ack={deviceId,seq:++seq,sampledAt:at,quality:'ok',commandId:created.id,result:{ok:true,code:'played',commandId:created.id,sound:'notification',at,startedAt:at-350,finishedAt:at,durationMs:300,reply:'提示音已播放完成。'}};
 assert.equal((await post('/api/device/ack',ack,device)).status,200);
 await capability(true,false);
 const retry=await post('/api/commands',sound(created.id));
 assert.equal(retry.status,200);
 const replay=await retry.json();assert.equal(replay.id,created.id);assert.equal(replay.result.code,'played');
 assert.equal((await post('/api/commands',sound('sound-unavailable-01'))).status,503);
 const records=await (await fetch(base+'/api/records/receipts?commandId='+created.id,{headers:owner})).json();
 assert.equal(records.rows.length,1);assert.equal(records.rows[0].commandId,created.id);
 assert.equal(records.meta.ackFrames[0].data.commandId,created.id);
 const stop=await post('/api/commands',{action:'stop_sound',params:{targetCommandId:created.id},requestId:'sound-stop-http-01'});
 assert.equal(stop.status,200);
});

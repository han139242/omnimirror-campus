// Isolated HTTP/SQLite fixtures only; never sent to the real Pi or cloud.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {authorizedAction} from '../lib/assistant.mjs';
test('actuator authorization binds the action to the named target',()=>{
 assert.equal(authorizedAction('pulse_actuator','让蜂鸣器响一下，LED现在亮着。',{target:'led'}),false);
 assert.equal(authorizedAction('pulse_actuator','让蜂鸣器响一下，LED现在亮着。',{target:'active_buzzer'}),true);
 assert.equal(authorizedAction('pulse_actuator','让LED闪一下，蜂鸣器是黑色的。',{target:'active_buzzer'}),false);
 assert.equal(authorizedAction('pulse_actuator','让LED闪一下，然后让蜂鸣器响一下',{target:'led'}),false);
});
test('manual HTTP controls require fresh, matching and available hardware',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'campus-hardware-api-')),base='http://127.0.0.1:20721',deviceId='hardware-api-fixture';
 const child=spawn(process.execPath,['server.mjs'],{cwd:fileURLToPath(new URL('../',import.meta.url)),env:{...process.env,CAMPUS_DATA_DIR:dir,CAMPUS_HOST:'127.0.0.1',CAMPUS_PORT:'20721',CAMPUS_MQTT_PORT:'20722',CAMPUS_AI_APPROVED:'no',CAMPUS_TLS_CERT:'',CAMPUS_TLS_KEY:'',CAMPUS_DEVICE_ID:deviceId}});let errors='';child.stderr.on('data',d=>errors+=d);child.stdout.resume();
 t.after(async()=>{const ended=new Promise(r=>child.once('exit',r));child.kill();await ended;rmSync(dir,{recursive:true,force:true});});
 for(let i=0;i<80;i++){try{if((await fetch(base+'/api/health')).ok)break;}catch{}await new Promise(r=>setTimeout(r,50));if(i===79)throw Error(errors);}
 const secrets=JSON.parse(readFileSync(join(dir,'access.json'))),login=await fetch(base+'/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pin:secrets.ownerPin})});const owner={Cookie:login.headers.get('set-cookie').split(';')[0],'Content-Type':'application/json'};
 const pulse=(params,requestId)=>fetch(base+'/api/commands',{method:'POST',headers:owner,body:JSON.stringify({action:'pulse_actuator',params,requestId})});
 const list=async()=>(await (await fetch(base+'/api/state',{headers:owner})).json()).commands;
 let seq=0;const capability=async(kind,available=true)=>{for(const channel of ['status','telemetry']){const r=await fetch(base+'/api/device/'+channel,{method:'POST',headers:{Authorization:'Bearer '+secrets.deviceToken,'Content-Type':'application/json'},body:JSON.stringify({deviceId,seq:++seq,sampledAt:Date.now(),quality:'ok',state:{actuator:{kind,available,configured:available}}})});assert.equal(r.status,200);}};
 assert.equal((await pulse({durationMs:100,target:'led'},'offline_hardware_01')).status,503);assert.equal((await list()).length,0);
 await capability('led');assert.equal((await pulse({durationMs:100,target:'active_buzzer'},'wrong_target_0001')).status,400);assert.equal((await list()).length,0);
 const first=await (await pulse({durationMs:100,target:'led'},'correct_target_01')).json();const duplicate=await (await pulse({durationMs:100,target:'led'},'correct_target_01')).json();assert.equal(first.id,duplicate.id);assert.equal((await list()).length,1);
 const legacy=await (await pulse({durationMs:100},'legacy_led_retry_01')).json();const retry=await pulse({durationMs:100},'legacy_led_retry_01');assert.equal(retry.status,200);assert.equal((await retry.json()).id,legacy.id);assert.equal(legacy.params.target,undefined);
 await capability('active_buzzer');assert.equal((await pulse({durationMs:100},'implicit_target_01')).status,400);assert.equal((await list()).length,2);
 const valid=await pulse({durationMs:100,target:'active_buzzer'},'explicit_buzzer_01');assert.equal(valid.status,200);assert.equal((await valid.json()).params.target,'active_buzzer');
 await capability('active_buzzer',false);assert.equal((await pulse({durationMs:100,target:'active_buzzer'},'unavailable_out_01')).status,503);assert.equal((await list()).length,3);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync,readFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('Agent HTTP contract: auth, 202, duplicate, records, device actor isolation',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'campus-agent-api-')),port=19671,base=`http://127.0.0.1:${port}`;
 const child=spawn(process.execPath,['server.mjs'],{cwd:fileURLToPath(new URL('../',import.meta.url)),env:{...process.env,CAMPUS_DATA_DIR:dir,CAMPUS_PORT:String(port),CAMPUS_MQTT_PORT:'19672',CAMPUS_AI_APPROVED:'no',CAMPUS_TLS_CERT:'',CAMPUS_TLS_KEY:'',CAMPUS_DEVICE_ID:'agent-api-fixture'}});
 let errors='';child.stderr.on('data',d=>errors+=d);child.stdout.resume();
 t.after(async()=>{child.kill();await new Promise(r=>child.once('exit',r));rmSync(dir,{recursive:true,force:true});});
 for(let i=0;i<80;i++){try{if((await fetch(base+'/api/health')).ok)break;}catch{}await new Promise(r=>setTimeout(r,50));if(i===79)throw Error(errors);}
 assert.equal((await fetch(base+'/api/agent/runs')).status,401);
 const secrets=JSON.parse(readFileSync(join(dir,'access.json'))),login=await fetch(base+'/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pin:secrets.ownerPin})}),cookie=login.headers.get('set-cookie').split(';')[0];
 const owner={Cookie:cookie,'Content-Type':'application/json'},text='查看设备状态',requestId='api_request_00001';
 const res=await fetch(base+'/api/agent/turn',{method:'POST',headers:owner,body:JSON.stringify({text,requestId})});assert.equal(res.status,202);const run=await res.json();
 const dup=await fetch(base+'/api/agent/turn',{method:'POST',headers:owner,body:JSON.stringify({text,requestId})});assert.equal((await dup.json()).id,run.id);
 const conflict=await fetch(base+'/api/agent/turn',{method:'POST',headers:owner,body:JSON.stringify({text:'不同文本',requestId})});assert.equal(conflict.status,409);
 const list=await (await fetch(base+'/api/agent/runs',{headers:owner})).json();assert.equal(list.runs.length,1);
 const cap=await (await fetch(base+'/api/agent/capabilities',{headers:owner})).json();assert.equal(cap.online,false);assert.equal(cap.actuator.available,false);
 const denied=await fetch(base+'/api/device/agent/runs/'+run.id,{headers:{Authorization:'Bearer '+secrets.deviceToken}});assert.equal(denied.status,403);
 const detail=await (await fetch(base+'/api/agent/runs/'+run.id,{headers:owner})).json();assert.equal(detail.status,'succeeded');assert.match(detail.reply,/离线/);
});

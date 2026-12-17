import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync,readFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('remembered pairing survives service restart; lost request lookup and early cancellation are durable',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'campus-ux-api-')),base='http://127.0.0.1:19681';let child;
 async function start(){child=spawn(process.execPath,['server.mjs'],{cwd:fileURLToPath(new URL('../',import.meta.url)),env:{...process.env,CAMPUS_DATA_DIR:dir,CAMPUS_PORT:'19681',CAMPUS_MQTT_PORT:'19682',CAMPUS_AI_APPROVED:'no',CAMPUS_TLS_CERT:'',CAMPUS_TLS_KEY:'',CAMPUS_DEVICE_ID:'ux-api-fixture'}});let err='';child.stderr.on('data',d=>err+=d);child.stdout.resume();for(let i=0;i<80;i++){try{if((await fetch(base+'/api/health')).ok)return;}catch{}await new Promise(r=>setTimeout(r,50));}throw Error(err);}
 async function stop(){if(child?.exitCode===null){const ended=new Promise(r=>child.once('exit',r));child.kill();await ended;}}
 t.after(async()=>{await stop();rmSync(dir,{recursive:true,force:true});});await start();
 const pin=JSON.parse(readFileSync(join(dir,'access.json'))).ownerPin;
 async function login(){const r=await fetch(base+'/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pin,remember:true})});assert.match(r.headers.get('set-cookie'),/Max-Age=2592000/);return r.headers.get('set-cookie').split(';')[0];}
 const cookie=await login(),otherCookie=await login(),headers={Cookie:cookie,'Content-Type':'application/json'};
 const actor=(await (await fetch(base+'/api/state',{headers})).json()).session.actor;
 await stop();await start();assert.equal((await (await fetch(base+'/api/state',{headers})).json()).session.actor,actor);
 const payload={actor,requestId:'cancel_before_start_001',text:'十分钟后提醒我拿衣服'};
 assert.equal((await fetch(base+'/api/agent/lookup?requestId='+payload.requestId+'&actor='+encodeURIComponent(actor))).status,401);
 const cancelled=await (await fetch(base+'/api/agent/cancel-request',{method:'POST',headers,body:JSON.stringify(payload)})).json();assert.equal(cancelled.run.cancelledBeforeStart,true);
 const late=await (await fetch(base+'/api/agent/turn',{method:'POST',headers,body:JSON.stringify(payload)})).json();assert.equal(late.id,cancelled.run.id);assert.equal(late.status,'cancelled');
 const lookup=await (await fetch(base+'/api/agent/lookup?requestId='+payload.requestId+'&actor='+encodeURIComponent(actor),{headers})).json();assert.equal(lookup.run.id,late.id);
 const state=await (await fetch(base+'/api/state',{headers})).json();assert.equal(state.commands.length,0);
 const logout=await fetch(base+'/api/logout',{method:'POST',headers,body:'{}'});assert.equal(logout.status,200);assert.match(logout.headers.get('set-cookie'),/Max-Age=0/);
 assert.equal((await fetch(base+'/api/state',{headers})).status,401);assert.equal((await fetch(base+'/api/state',{headers:{Cookie:otherCookie}})).status,200);
});

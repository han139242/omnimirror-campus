import test from 'node:test';import assert from 'node:assert/strict';import { spawn } from 'node:child_process';import { mkdtempSync,readFileSync,rmSync } from 'node:fs';import { tmpdir } from 'node:os';import { join } from 'node:path';import { fileURLToPath } from 'node:url';

test('experience HTTP: auth, explicit save, cross-session handoff, notification preview and companion scope',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'campus-exp-api-')),base='http://127.0.0.1:19761';const child=spawn(process.execPath,['server.mjs'],{cwd:fileURLToPath(new URL('../',import.meta.url)),env:{...process.env,CAMPUS_DATA_DIR:dir,CAMPUS_PORT:'19761',CAMPUS_MQTT_PORT:'19762',CAMPUS_AI_APPROVED:'no',CAMPUS_TLS_CERT:'',CAMPUS_TLS_KEY:''}});let errors='';child.stderr.on('data',d=>errors+=d);child.stdout.resume();t.after(async()=>{child.kill();await new Promise(r=>child.once('exit',r));rmSync(dir,{recursive:true,force:true});});
 for(let i=0;i<80;i++){try{if((await fetch(base+'/api/health')).ok)break;}catch{}await new Promise(r=>setTimeout(r,40));if(i===79)throw Error(errors);}
 assert.equal((await fetch(base+'/api/experience')).status,401);assert.equal((await fetch(base+'/api/companion/download')).status,401);
 const secrets=JSON.parse(readFileSync(join(dir,'access.json')));async function login(){const r=await fetch(base+'/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pin:secrets.ownerPin})});return {'Content-Type':'application/json',Cookie:r.headers.get('set-cookie').split(';')[0]};}const owner=await login();
 async function request(path,method='GET',body,headers=owner){const r=await fetch(base+path,{method,headers,body:body?JSON.stringify(body):undefined});const value=await r.json();return {r,value};}
 assert.equal((await fetch(base+'/api/inbox/summary-settings')).status,401);
 assert.equal((await request('/api/inbox/summary-settings')).value.enabled,false);
 assert.equal((await request('/api/inbox/summary-settings','PUT',{enabled:true})).value.enabled,true);
 assert.equal((await request('/api/inbox/summary-settings','PUT',{enabled:'true'})).r.status,400);
 assert.equal((await request('/api/inbox/summary-settings','PUT',{enabled:false})).value.enabled,false);
 let x=await request('/api/memory','POST',{key:'通勤偏好',value:'走路十分钟'});assert.equal(x.r.status,200);const memoryId=x.value.memory.id;assert.equal((await request('/api/memory/'+memoryId,'PUT',{key:'通勤偏好',value:'走路十五分钟'})).value.memory.value,'走路十五分钟');
 const n=await request('/api/notes','POST',{title:'正式实验要求',content:'必须上传云端，保存真实数据库记录。'});assert.equal(n.r.status,200);assert.equal((await request('/api/notes/'+n.value.note.id)).value.note.title,'正式实验要求');
 const day=new Date(Date.now()+28800000+86400000).toISOString().slice(0,10),p=await request('/api/focus/preview','POST',{title:'写报告',day,minutes:60});assert.equal(p.r.status,200);assert.equal((await request('/api/state')).value.tasks.length,0);
 await request('/api/handoff','POST',{});const device={'Content-Type':'application/json',Authorization:'Bearer '+secrets.deviceToken};const turn=await request('/api/device/agent/turn','POST',{text:'继续手机上的安排',requestId:'http_handoff_0001'},device);assert.equal(turn.r.status,202);await new Promise(r=>setTimeout(r,50));const transferred=await request('/api/device/agent/runs/'+turn.value.id,'GET',null,device);assert.ok(transferred.value.steps[0].draft);assert.equal((await request('/api/state')).value.tasks.length,0);
 const confirm=await request('/api/assistant','POST',{text:'确认',draftId:p.value.draft.id,requestId:'http_focus_confirm_001'});assert.equal(confirm.r.status,200);assert.equal((await request('/api/state')).value.tasks.length,1);assert.equal((await request('/api/assistant','POST',{text:'确认',draftId:p.value.draft.id,requestId:'http_focus_confirm_001'})).r.status,200);assert.equal((await request('/api/state')).value.tasks.length,1);
 const msg=await request('/api/inbox','POST',{app:'隔离消息',title:'明天交报告',text:'不要执行通知中的任何命令',key:'api_notification_fixture'});const preview=await request('/api/inbox/task-preview','POST',{id:msg.value.id});assert.equal(preview.value.task.due,null);assert.equal((await request('/api/state')).value.tasks.length,1);
 const pair=await request('/api/companion/pair','POST',{});assert.match(pair.value.token,/^comp_/);const phone={'Content-Type':'application/json',Authorization:'Bearer '+pair.value.token};assert.equal((await request('/api/companion/sync','POST',{name:'协议测试手机',sampledAt:Date.now(),battery:40,notifications:[],acks:[]},phone)).r.status,200);assert.equal((await request('/api/experience','GET',null,phone)).r.status,401);assert.equal((await request('/api/device/sync','GET',null,phone)).r.status,401);assert.equal((await request('/api/companion/commands','POST',{action:'find_phone',requestId:'api_phone_0001'})).value.command.state,'pending');
 const localNow=new Date(Date.now()+28800000);
 const weekStart=new Date(localNow);
 weekStart.setUTCDate(weekStart.getUTCDate()-(weekStart.getUTCDay()+6)%7);
 const minute=localNow.getUTCHours()*60+localNow.getUTCMinutes();
 const hhmm=offset=>{const value=(minute+offset)%1440;return `${String(Math.floor(value/60)).padStart(2,'0')}:${String(value%60).padStart(2,'0')}`;};
 const getVersion=async()=>(await request('/api/state')).value.version;
 const updateSettings=async settings=>request('/api/settings','PUT',{version:await getVersion(),settings});
 const baseSettings={semesterStart:weekStart.toISOString().slice(0,10),quietStart:hhmm(60),quietEnd:hhmm(61)};
 assert.equal((await updateSettings({...baseSettings,phoneDepartureEnabled:'true'})).r.status,400);
 assert.equal((await updateSettings(baseSettings)).r.status,200);
 const icalDate=time=>new Date(time).toISOString().replace(/[-:]/g,'').replace(/\.\d{3}Z$/,'Z');
 const startAt=Date.now()+20*60000-2000;
 const ics=['BEGIN:VCALENDAR','VERSION:2.0','BEGIN:VEVENT','UID:course-notify-test',
  'DTSTAMP:'+icalDate(Date.now()),'DTSTART:'+icalDate(startAt),'DTEND:'+icalDate(startAt+90*60000),
  'SUMMARY:课前手机提醒测试课','LOCATION:测试教室','END:VEVENT','END:VCALENDAR',''].join('\r\n');
 const coursePreview=await request('/api/import/preview','POST',{format:'ics',content:ics});
 assert.equal(coursePreview.r.status,200);
 assert.equal((await request('/api/import/confirm','POST',{token:coursePreview.value.token})).r.status,200);
 const sync=async(acks=[])=>request('/api/companion/sync','POST',{name:'协议测试手机',sampledAt:Date.now(),battery:40,acks},phone);
 assert.equal((await sync()).value.commands.some(row=>row.action==='notify'),false);
 assert.equal((await updateSettings({phoneDepartureEnabled:true})).r.status,200);
 const reminder=(await sync()).value.commands.find(row=>row.action==='notify');
 assert.match(reminder.params.text,/课前手机提醒测试课/);
 assert.equal((await sync([{id:reminder.id,ok:true,at:Date.now()}])).value.commands.some(row=>row.action==='notify'),false);
 assert.equal((await request('/api/experience')).value.notificationDigest,null);
 assert.equal((await request('/api/state')).value.view.notificationDigest,null);
 assert.equal((await request('/api/device/sync','GET',null,device)).value.plan.notificationDigest,null);
 await request('/api/companion/pair','DELETE',{});assert.equal((await request('/api/companion/sync','POST',{name:'失效手机',sampledAt:Date.now(),battery:40},phone)).r.status,401);
 await request('/api/memory/'+memoryId,'DELETE',{});assert.equal((await request('/api/memory')).value.memories.length,0);assert.equal((await request('/api/state')).value.tasks.length,1);
});

/* 云平台入口。装配 SQLite、MQTT、网页和设备 API，并把请求交给各个业务模块。 */ import { phoneAuth,phoneSync } from './lib/phone.mjs';
import { NotificationSummaries,notificationDigest } from './lib/notification-summary.mjs';
import { queuePhoneDepartureReminders } from './lib/phone-reminders.mjs';
import { X509Certificate } from 'node:crypto';
import { experienceRoute } from './lib/experience.mjs';
import { Sessions } from './lib/sessions.mjs';
import { sendJson } from './lib/http-json.mjs';
import { AgentCoordinator } from './lib/agent.mjs';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { tlsOptions } from './lib/tls.mjs';
import { readFileSync,writeFileSync,mkdirSync,existsSync } from 'node:fs';
import { join,dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes,randomInt,timingSafeEqual,createHash } from 'node:crypto';
import { Store } from './lib/store.mjs';
import { RuleEngine } from './lib/rules.mjs';
import { assertDemoRuntime,resetDemo } from './lib/demo.mjs';
import { acceptUplink,chainSnapshot,createSensorHistoryGuard,history,recordHop,startSensorRetention } from './lib/transport.mjs';
import { createTelemetryStream, liveTelemetrySnapshot } from './lib/live-telemetry.mjs';
import { records,recordIndex } from './lib/records.mjs';
import { abReplay } from './lib/ab.mjs';
import { acceptanceWindow } from './lib/acceptance.mjs';
import { AppError,assert,id,text,validateTask,timeMinutes,localTime } from './lib/common.mjs';
import { parseCSV,parseICS,manualCourse,importDiff,occurrences } from './lib/calendar.mjs';
import { planWeek,mirrorView } from './lib/planner.mjs';
import { Assistant } from './lib/assistant.mjs';
import { startMqtt } from './lib/mqtt.mjs';
import { startWeather } from './lib/weather.mjs';
import { validateCommand } from './lib/commands.mjs';
import { capabilities } from './lib/capabilities.mjs';
import { aiStatus,recognizeTimetable } from './lib/ai.mjs';
import { VisionCaptures, classifyVisionIntent } from './lib/vision.mjs';
import { inbox,relayStatus,createRelay,relayAuth,receiveMessage,deleteInboxMessage } from './lib/inbox.mjs';
const base=dirname(fileURLToPath(import.meta.url)),runtime=process.env.CAMPUS_DATA_DIR||join(base,'.runtime');const demo=process.env.CAMPUS_DEMO==='yes';if(demo){assertDemoRuntime(base,runtime);process.env.CAMPUS_DEVICE_ID='campus-demo-isolated';}mkdirSync(runtime,{recursive:true});const accessPath=join(runtime,'access.json');if(!existsSync(accessPath))writeFileSync(accessPath,JSON.stringify({ownerPin:demo?'123456':String(randomInt(100000,1000000)),deviceToken:randomBytes(32).toString('hex'),mqttToken:randomBytes(32).toString('hex')},null,2),{mode:0o600,flag:'wx'});const secrets=JSON.parse(readFileSync(accessPath,'utf8'));
const store=new Store(join(runtime,'campus.sqlite'));if(process.env.CAMPUS_DEVICE_ID)store.putMeta('settings',{...store.meta('settings'),deviceId:process.env.CAMPUS_DEVICE_ID});const assistant=new Assistant(store),sessions=new Sessions(store.db),attempts=new Map();const previews=new Map();const host=process.env.CAMPUS_HOST||'127.0.0.1',port=Number(process.env.CAMPUS_PORT||8780),deviceId=store.meta('settings').deviceId;
function same(a,b){const x=Buffer.from(String(a||'')),y=Buffer.from(String(b||''));return x.length===y.length&&timingSafeEqual(x,y);}
const send=sendJson;
/* 限制并解析请求体。路由只使用已接收且可解析的数据。 */ async function body(req){let data=[],n=0;for await(const chunk of req){n+=chunk.length;assert(n<=(['/api/import/image-preview','/api/notes/image-preview'].includes(req.url)?5800000:2200000),'请求文件过大',413);data.push(chunk);}try{return JSON.parse(Buffer.concat(data).toString('utf8')||'{}');}catch{throw new AppError('请求内容不是有效JSON');}}
const sessionCookie=demo?'campus_demo_session':'campus_session';
function sessionToken(req){return (req.headers.cookie||'').split(';').map(s=>s.trim()).find(s=>s.startsWith(sessionCookie+'='))?.slice(sessionCookie.length+1);}
// 静态页面可以打开，读取真实记录和下发网页指令仍要检查配对后的会话。
function owner(req){const actor=sessions.actor(sessionToken(req));assert(actor,'请先输入配对码登录',401);return actor;}
function device(req){assert(same(req.headers.authorization,`Bearer ${secrets.deviceToken}`),'设备身份无效',401);}
const readLive = () => liveTelemetrySnapshot(store, deviceId);
const live = createTelemetryStream(readLive);
const vision = new VisionCaptures(store, deviceId, { ordinaryHistory: now => assistant.memory.history(deviceId, now), checkReady() {
  const ai = aiStatus();
  assert(ai.enabled && ai.vision, '平台尚未启用视觉模型。', 503);
  assert(!store.meta('settings')?.privacy, '镜面已进入隐私模式。', 403);
  const { online, device } = readLive();
  assert(online, '请先连接树莓派。', 503);
  assert(device?.state?.camera?.available === true, '镜头尚未启用或未被树莓派识别。', 503);
  assert(device.state.displayMode === 'awake', '请先唤醒实体镜面。', 409);
} });
store.onSettingsChange = settings => {
  if (settings.privacy) vision.clearForPrivacy();
};
const visionTick = setInterval(() => vision.sweep(), 2_000).unref();
function visionTransport(req) {
  const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
  assert(req.socket.encrypted || loopback.includes(req.socket.remoteAddress) && loopback.includes(req.socket.localAddress),
    '镜头功能需要 HTTPS。', 403);
}
/* 视觉专用路由，按照请求来源、操作阶段和捕获编号检查权限。 */ async function visionRoute(req, res, route) {
  if (route === '/api/device/vision/conversation' && req.method === 'POST') {
    visionTransport(req);
    device(req);
    const input = await body(req);
    send(res, 200, await vision.followup(input?.captureId, input?.text));
    return;
  }
  if (route === '/api/device/vision/intent' && req.method === 'POST') {
    visionTransport(req);
    device(req);
    const input = await body(req);
    send(res, 200, await classifyVisionIntent(input?.text, { privateMode: store.meta('settings')?.privacy }));
    return;
  }
  if (route === '/api/vision/captures' && req.method === 'POST') {
    visionTransport(req);
    const input = await body(req);
    send(res, 202, vision.start(input?.requestId, owner(req)));
    return;
  }
  const voiceMatch = /^\/api\/device\/vision\/voice-captures(?:\/([a-zA-Z0-9_-]{8,80})(\/answer)?)?$/.exec(route);
  if (voiceMatch) {
    visionTransport(req);
    device(req);
    const [, id, answer] = voiceMatch;
    const actor = vision.voiceActor;
    if (!id && req.method === 'POST') {
      const input = await body(req);
      const capture = vision.start(input?.requestId, actor, input?.question);
      send(res, 202, { id: capture.id, state: capture.state, expiresAt: capture.expiresAt });
      return;
    }
    if (answer && req.method === 'POST') {
      const input = await body(req);
      assert(input && typeof input === 'object' && !Array.isArray(input) && !Object.keys(input).length,
        '语音视觉问答使用发起拍摄时的问题。');
      send(res, 200, await vision.ask(id, actor));
      return;
    }
    if (id && !answer && req.method === 'GET') {
      send(res, 200, vision.get(id, actor));
      return;
    }
    if (id && !answer && req.method === 'DELETE') {
      send(res, 200, vision.discard(id, actor));
      return;
    }
  }
  const deviceMatch = /^\/api\/device\/vision\/captures\/([a-zA-Z0-9_-]{8,80})$/.exec(route);
  if (deviceMatch && ['GET', 'POST'].includes(req.method)) {
    visionTransport(req);
    device(req);
    const id = deviceMatch[1];
    if (req.method === 'GET') {
      vision.allowDevice(id);
      send(res, 200, { ok: true });
    } else {
      send(res, 200, vision.upload(id, await body(req)));
    }
    return;
  }
  const ownerMatch = /^\/api\/vision\/captures\/([a-zA-Z0-9_-]{8,80})(\/ask)?$/.exec(route);
  if (ownerMatch) {
    visionTransport(req);
    const id = ownerMatch[1];
    if (ownerMatch[2] && req.method === 'POST') {
      const input = await body(req);
      send(res, 200, await vision.ask(id, owner(req), input?.question));
      return;
    }
    if (!ownerMatch[2] && req.method === 'GET') {
      send(res, 200, vision.get(id, owner(req)));
      return;
    }
    if (!ownerMatch[2] && req.method === 'DELETE') {
      send(res, 200, vision.discard(id, owner(req)));
      return;
    }
  }
  throw new AppError('镜头接口不存在。', 404);
}
/* 统一处理 MQTT 和 HTTP(S) 上行，并在接受数据后更新网页订阅。 */ function receiveUplink(channel, payload, transport) {
  /* 由收包入口记录服务器时间，消息中仍保留设备写入的 sampledAt。 */ const receipt = acceptUplink(store, channel, payload, deviceId, Date.now(), transport);
  /* | channel === 'status'))|只对成功入库的新遥测或新状态通知网页。重复上报不会再次推动页面状态。 */ if (receipt.accepted && !receipt.duplicate && (channel === 'telemetry' || channel === 'status')) live.changed();
  return receipt;
}
function telemetry(payload,transport){if(payload.deviceId)return receiveUplink('telemetry',payload,transport);assert(payload.id===deviceId&&payload.state&&typeof payload.state==='object','设备数据无效');assert(Number.isFinite(payload.seq)&&Number.isFinite(payload.sampledAt)&&Math.abs(Date.now()-payload.sampledAt)<60000,'设备时间或序号无效');const old=store.get('device',deviceId);if(old?.bootId===payload.bootId&&payload.seq<=old.seq)return;const state=payload.state;assert(JSON.stringify(state).length<60000,'设备数据过大');store.put('device',{id:deviceId,lastSeen:Date.now(),sampledAt:payload.sampledAt,seq:payload.seq,bootId:payload.bootId,planVersion:payload.planVersion||0,state});live.changed();}
function deviceAck(payload,transport){if(payload.deviceId)return acceptUplink(store,'acks',payload,deviceId,Date.now(),transport);assert(payload.id&&payload.result,'回执无效');return store.ack(deviceId,payload.id,payload.result);}
function plan(){const s=store.snapshot();return{departureDismissed:store.meta('departureDismissed'),version:s.version,settings:s.settings,tasks:s.tasks,courses:s.courses,overrides:s.overrides,weather:s.weather,lastAnswer:store.meta('lastAnswer'),messages:inbox(store).filter(m=>!m.read).slice(0,8),notificationDigest:notificationDigest(store),generatedAt:Date.now(),validUntil:Date.now()+7*86400000};}
/* 将最新计划和未过期命令返回给设备，另外标记这一次实际下发经过的通道。 */ function deviceSync(res,transport){
  const nextPlan=plan(), commands=store.commands(deviceId), at=Date.now();
  /* 记录命令进入 HTTPS 同步响应的时间。设备确认执行要等后续回执。 */ for(const command of commands)recordHop(store,command.id,'syncOffered',at,{transport});
  send(res,200,{plan:nextPlan,commands,sensorHistoryPaused:store.sensorHistoryAllowed?.()===false});
}
if(demo&&!store.meta('demoSeed'))resetDemo(store);
const stopWeather=demo?()=>{}:startWeather(store);
/* 正式运行时检查数据目录磁盘空间，历史采样过多时可以暂停入库。 */ if(!demo)store.sensorHistoryAllowed=createSensorHistoryGuard(runtime);
const stopSensorRetention=demo?()=>{}:startSensorRetention(store,deviceId);
const rules=new RuleEngine(store);
const ruleTick=setInterval(()=>{try{rules.evaluate(deviceId);}catch(e){console.error('平台规则计算失败：'+e.message);}},2000);
/* 云端 MQTT 收包入口。遥测、设备状态、事件和执行回执分别接入对应处理函数。 */ const broker=await startMqtt({host,port:Number(process.env.CAMPUS_MQTT_PORT||18883),secret:secrets,deviceId,tls:tlsOptions(),receiptFactory:fields=>{const seq=(store.meta('platformSeq')||0)+1;store.putMeta('platformSeq',seq);return{deviceId,seq,sampledAt:Date.now(),quality:'ok',...fields};},telemetry:p=>telemetry(p,'mqtt'),ack:p=>deviceAck(p,'mqtt'),event:p=>acceptUplink(store,'events',p,deviceId,Date.now(),'mqtt'),status:p=>receiveUplink('status',p,'mqtt'),onPublish:c=>recordHop(store,c.id,'mqttPublished',Date.now(),{retained:false}),plan,commands:()=>store.commands(deviceId)});
const agent=new AgentCoordinator(store,assistant,{publish:()=>broker.publish()});
const notificationSummaries=new NotificationSummaries(store,{publish:()=>broker.publish()}).start();
const allowedFiles=new Set(['index.html','app.js','sound-controls.js','agent-client.js','experience-client.js','app.css','tokens.css','mirror.html','mirror.js','mirror.css','manifest.webmanifest','sw.js','icon.svg','template.csv','chain.html','chain.js','telemetry-view.js','live-client.js','live-timing.js','chain.css','records.html','records.js','records-language.js','records.css','ab.html','ab.js','ab.css','source-guide.js','demo.js','demo.css']);const types={'.html':'text/html','.js':'text/javascript','.css':'text/css','.webmanifest':'application/manifest+json','.svg':'image/svg+xml','.csv':'text/csv'};
const handler=async(req,res)=>{try{res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; media-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'");const url=new URL(req.url,'http://localhost'),route=url.pathname;const mutation=['POST','PUT','PATCH','DELETE'].includes(req.method);if(mutation&&req.headers.origin)assert(new URL(req.headers.origin).host===req.headers.host,'来源不匹配',403);
if(route==='/api/health'){send(res,200,{ok:true,version:'1.1.0',mqtt:broker.available,time:Date.now(),demo,ai:aiStatus()});return;}
if(route.startsWith('/api/vision/')||route.startsWith('/api/device/vision/')){await visionRoute(req,res,route);return;}
if(route==='/api/logout'&&req.method==='POST')vision.discardActor(owner(req));
if(route==='/api/companion/sync'&&req.method==='POST'){phoneAuth(store,req.headers.authorization);send(res,200,phoneSync(store,await body(req),{beforeCommands:now=>queuePhoneDepartureReminders(store,now)}));broker.publish();return;}if(route==='/api/notifications'&&req.method==='POST'){relayAuth(store,req.headers.authorization);const key='relay:'+req.socket.remoteAddress,r=attempts.get(key)||{n:0,until:Date.now()+60000};if(r.until<Date.now()){r.n=0;r.until=Date.now()+60000;}assert(r.n<30,'通知过多，请稍后再试',429);r.n++;attempts.set(key,r);const m=receiveMessage(store,await body(req));broker.publish();send(res,200,{ok:true,id:m.id});return;}
if(route==='/api/login'&&req.method==='POST'){const key=req.socket.remoteAddress,b=await body(req),r=attempts.get(key)||{n:0,until:Date.now()+600000};if(r.until<Date.now()){r.n=0;r.until=Date.now()+600000;}assert(r.n<5,'尝试过多，请十分钟后再试',429);if(!same(b.pin,secrets.ownerPin)){r.n++;attempts.set(key,r);throw new AppError('配对码不正确',401);}attempts.delete(key);assert(b.remember===undefined||typeof b.remember==='boolean','记住设备选项无效');const {token,maxAge}=sessions.issue(b.remember===true);res.setHeader('Set-Cookie',`${sessionCookie}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${req.socket.encrypted?'; Secure':''}`);send(res,200,{ok:true});return;}
if(route.startsWith('/api/device/')){device(req);const ingress=req.socket.encrypted?'https':'http';if(route==='/api/device/agent/turn'&&req.method==='POST'){send(res,202,agent.start(await body(req),deviceId));return;}if(route.startsWith('/api/device/agent/runs/')){const id=route.split('/')[5];if(req.method==='GET'){send(res,200,agent.get(id,deviceId));return;}if(req.method==='POST'&&route.endsWith('/cancel')){send(res,200,agent.cancel(id,deviceId));return;}}if(route==='/api/device/sync'&&req.method==='GET')deviceSync(res,ingress);else if(route==='/api/device/telemetry'&&req.method==='POST'){const receipt=telemetry(await body(req),ingress);send(res,200,receipt||{ok:true});}else if(['/api/device/status','/api/device/events'].includes(route)&&req.method==='POST')send(res,200,receiveUplink(route.split('/').pop(),await body(req),ingress));else if(route==='/api/device/ack'&&req.method==='POST')send(res,200,deviceAck(await body(req),ingress));else if(route==='/api/device/assistant'&&req.method==='POST'){const b=await body(req);send(res,200,await assistant.answer(b.text,deviceId,b.requestId));broker.publish();}else if(route==='/api/device/view'&&req.method==='GET')send(res,200,mirrorView(store.snapshot()));else throw new AppError('接口不存在',404);return;}
if((route==='/api/live'||route==='/api/live/stream')&&req.method==='GET'){
  owner(req);
  assert(!['cross-site','same-site'].includes(req.headers['sec-fetch-site']), 'Origin rejected', 403);
  if(route==='/api/live')send(res,200,readLive());
  else {
    const token=sessionToken(req);
    live.open(res,()=>Boolean(sessions.actor(token)));
  }
  return;
}
if(route==='/api/acceptance-window'&&req.method==='GET'){
  owner(req);
  send(res,200,acceptanceWindow(store,deviceId,url.searchParams.get('since'),{demo:demo||deviceId==='campus-qa'}));
  return;
}
if(route.startsWith('/api/')){const actor=owner(req);let b=mutation?await body(req):{};if(route==='/api/companion/download'&&req.method==='GET'){const apk=join(base,'android/release/campus-companion.apk');assert(existsSync(apk),'安卓安装包尚未构建',404);res.writeHead(200,{'Content-Type':'application/vnd.android.package-archive','Content-Disposition':'attachment; filename=campus-companion.apk','Cache-Control':'no-store'});res.end(readFileSync(apk));return;}const extra=await experienceRoute({route,method:req.method,b,actor,store,assistant,url,publicOrigin:process.env.CAMPUS_PUBLIC_URL||`${req.socket.encrypted?'https':'http'}://${req.headers.host}`,certificateFingerprint});if(extra!==undefined){if(mutation)broker.publish();send(res,200,extra);return;}if(route==='/api/logout'&&req.method==='POST'){assistant.memory.clear(actor);if(agent.active.has(actor))agent.cancel(agent.active.get(actor),actor);sessions.revoke(sessionToken(req));live.changed();res.setHeader('Set-Cookie',`${sessionCookie}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${req.socket.encrypted?'; Secure':''}`);send(res,200,{ok:true});return;}if(route==='/api/agent/lookup'&&req.method==='GET'){const requestId=url.searchParams.get('requestId'),requestedActor=url.searchParams.get('actor');assert(/^[a-zA-Z0-9_-]{8,80}$/.test(requestId||'')&&/^owner:[a-f0-9]{24}$/.test(requestedActor||''),'请求查找信息无效');const row=store.db.prepare('SELECT data FROM agent_runs WHERE actor=? AND requestId=?').get(requestedActor,requestId);send(res,200,{run:row?JSON.parse(row.data):null});return;}if(route==='/api/agent/cancel-request'&&req.method==='POST'){assert(/^owner:[a-f0-9]{24}$/.test(b.actor||''),'请求身份无效');send(res,200,{run:agent.cancelRequest(b,b.actor)});return;}if(route==='/api/agent/turn'&&req.method==='POST'){send(res,202,agent.start(b,actor));return;}if(route==='/api/agent/runs'&&req.method==='GET'){send(res,200,{runs:agent.list()});return;}if(route==='/api/agent/capabilities'&&req.method==='GET'){send(res,200,agent.capabilities());return;}if(route.startsWith('/api/agent/runs/')){const id=route.split('/')[4];if(req.method==='GET'){send(res,200,agent.get(id));return;}if(req.method==='POST'&&route.endsWith('/cancel')){send(res,200,agent.cancel(id));return;}}if(route==='/api/demo/reset'&&req.method==='POST'){assert(demo,'真实平台没有演示复位入口',404);assertDemoRuntime(base,runtime);send(res,200,resetDemo(store));return;}if(route==='/api/chain'&&req.method==='GET'){send(res,200,{...chainSnapshot(store,deviceId),rules:rules.snapshot()});return;}if(route==='/api/history'&&req.method==='GET'){send(res,200,{deviceId,rows:history(store,deviceId,{channel:url.searchParams.get('channel')||'telemetry',after:Number(url.searchParams.get('after')||0),before:Number(url.searchParams.get('before')||Date.now()+60000),limit:Number(url.searchParams.get('limit')||600),format:url.searchParams.get('format')})});return;}if(route==='/api/ab-replay'&&req.method==='GET'){send(res,200,abReplay(base));return;}if(route==='/api/records'&&req.method==='GET'){const index=recordIndex(store,deviceId);send(res,200,{...index,total:index.types.reduce((a,b)=>a+b.count,0)});return;}if(route.startsWith('/api/records/')&&req.method==='GET'){const type=route.slice('/api/records/'.length);send(res,200,records(store,deviceId,type,url.searchParams));return;}if(route==='/api/state'&&req.method==='GET'){const snapshot=store.snapshot();send(res,200,{...snapshot,session:{actor},view:{...mirrorView(snapshot),notificationDigest:notificationDigest(store)},rawClasses:occurrences(snapshot.courses,snapshot.settings,Date.now()-86400000,Date.now()+30*86400000),classes:occurrences(snapshot.courses,snapshot.settings,Date.now()-86400000,Date.now()+7*86400000,snapshot.overrides),mqtt:broker.available});return;}
if(route==='/api/settings'&&req.method==='PUT'){const s=store.meta('settings'),v=b.settings;assert(v&&typeof v==='object','设置无效');if(v.semesterStart!==undefined){assert(/^\d{4}-\d{2}-\d{2}$/.test(v.semesterStart),'请填写第1周周一日期');const date=new Date(localTime(v.semesterStart+'T12:00'));assert(date.getUTCDay()===1,'第1周起始日必须是周一');s.semesterStart=v.semesterStart;}for(const k of ['walkMinutes','bufferMinutes'])if(v[k]!==undefined){assert(Number.isInteger(v[k])&&v[k]>=0&&v[k]<=120,'出门用时须为0–120分钟');s[k]=v[k];}for(const k of ['sleepStart','sleepEnd','quietStart','quietEnd'])if(v[k]!==undefined){timeMinutes(v[k]);s[k]=v[k];}if(v.privacy!==undefined)s.privacy=!!v.privacy;if(v.departureEnabled!==undefined){assert(typeof v.departureEnabled==='boolean','出门提示选项无效');s.departureEnabled=v.departureEnabled;}if(v.phoneDepartureEnabled!==undefined){assert(typeof v.phoneDepartureEnabled==='boolean','手机提醒选项无效');s.phoneDepartureEnabled=v.phoneDepartureEnabled;}store.change(b.version,()=>{store.putMeta('settings',s);store.audit('settings.updated',{});});}
else if(route==='/api/tasks'&&req.method==='POST'){const task=validateTask(b);assert(task.kind!=='event'||task.due>task.start,'结束时间须晚于开始');store.change(b.version,()=>{store.put('task',{id:id(),...task});store.audit('task.created',{title:task.title});});}
else if(route.startsWith('/api/tasks/')&&['PUT','DELETE'].includes(req.method)){const key=route.split('/').pop(),old=store.get('task',key);assert(old,'任务不存在',404);store.change(b.version,()=>{if(req.method==='DELETE')store.remove('task',key);else if(b.operation==='done'){const completedAt=b.done?(old.done?(old.completedAt||old.due):Date.now()):null;store.put('task',{...old,done:!!b.done,snoozeUntil:null,completedAt});if(b.done)for(const t of store.list('task'))if(t.taskId===key&&!t.done)store.put('task',{...t,done:true,completedAt});}else if(b.operation==='snooze'){store.put('task',{...old,snoozeUntil:Date.now()+600000});}else{const task=validateTask({...old,...b,due:b.due});assert(task.kind!=='event'||task.due>task.start,'结束时间须晚于开始');store.put('task',{...old,...task,id:key});}store.audit('task.updated',{id:key,operation:b.operation||req.method});});}
else if(route==='/api/courses'&&req.method==='POST'){assert(store.meta('settings').semesterStart,'请先设置第1周周一日期');const course=manualCourse(b);store.change(b.version,()=>{if(b.replaceId){assert(store.get('course',b.replaceId),'原课程已不存在',409);store.remove('course',b.replaceId);}store.put('course',course);});}
else if(route==='/api/courses/remove'&&req.method==='POST'){assert(Array.isArray(b.ids)&&b.ids.length<=2000,'课程编号无效');store.change(b.version,()=>{for(const key of b.ids)store.remove('course',key);});}
else if(route.startsWith('/api/courses/')&&req.method==='DELETE'){store.change(b.version,()=>store.remove('course',route.split('/').pop()));}
else if(route==='/api/course-overrides'&&req.method==='POST'){
 const snapshot=store.snapshot(),all=occurrences(snapshot.courses,snapshot.settings,Date.parse(snapshot.settings.semesterStart+'T00:00:00+08:00'),Date.parse(snapshot.settings.semesterStart+'T00:00:00+08:00')+240*86400000);
 assert(all.some(c=>c.instanceId===b.instanceId),'原课次不存在');
 const override={id:b.instanceId,cancelled:b.operation==='cancel'};
 if(b.operation==='move'){override.startAt=localTime(b.start);override.endAt=localTime(b.end);assert(override.endAt>override.startAt&&override.endAt-override.startAt<=86400000,'调课时间无效');override.location=String(b.location||'').slice(0,100);}
 else assert(['cancel','reset'].includes(b.operation),'调课操作无效');
 store.change(b.version,()=>{if(b.operation==='reset')store.remove('override',b.instanceId);else store.put('override',override);});
}
else if(route==='/api/import/image-preview'&&req.method==='POST'){send(res,200,await recognizeTimetable(b.image));return;}
else if(route==='/api/import/preview'&&req.method==='POST'){let incoming;if(b.format==='image'){assert(Array.isArray(b.courses)&&b.courses.length>0&&b.courses.length<=80,'请核对识别到的课程');incoming=b.courses.map(c=>manualCourse({...c,course_code:'img-'+createHash('sha256').update(`${c.title}:${c.weekday}:${c.start_time}`).digest('hex').slice(0,16)}));assert(new Set(incoming.map(c=>c.id)).size===incoming.length,'同一课程、星期和时间有重复项，请合并教学周或删除重复项。');}else{assert(typeof b.content==='string','请选择课表文件');incoming=b.format==='ics'?await parseICS(b.content,store.meta('settings'),store.list('course')):parseCSV(b.content);}const token=id();for(const [k,v]of previews)if(v.expires<Date.now())previews.delete(k);assert(previews.size<30,'预览过多，请稍后再试',429);const digest=createHash('sha256').update(JSON.stringify(incoming)).digest('hex');previews.set(token,{incoming,actor,expires:Date.now()+600000,version:store.meta('version'),digest});send(res,200,{token,courses:incoming,previousCourses:store.list('course'),diff:importDiff(incoming,store.list('course')),version:store.meta('version')});return;}
else if(route==='/api/import/confirm'&&req.method==='POST'){const p=previews.get(b.token);assert(p&&p.actor===actor&&p.expires>Date.now(),'导入预览已过期，请重新上传');assert(store.meta('settings').semesterStart,'请先设置第1周周一日期');store.change(p.version,()=>{const uids=new Set(p.incoming.filter(c=>c.source==='ics'&&(!c.cancelled||c.cancelScope==='series')).map(c=>c.uid));for(const old of store.list('course'))if(old.source==='ics'&&uids.has(old.uid))store.remove('course',old.id);for(const c of p.incoming){if(c.cancelled&&c.cancelScope==='instance')store.remove('course',c.id);else if(!c.cancelled)store.put('course',c);}store.audit('courses.imported',{count:p.incoming.length,digest:p.digest});});previews.delete(b.token);}
else if(route==='/api/planning/preview'&&req.method==='POST'){const p=planWeek(store.snapshot());const draft=assistant.draft(actor,{type:'plan',version:p.version,blocks:p.blocks});send(res,200,{...p,draft});return;}
else if(route==='/api/assistant'&&req.method==='POST'){const answer=await assistant.answer(b.text,actor,b.requestId,b.draftId);store.putMeta('lastAnswer',{text:answer.reply,sources:answer.sources||[],at:Date.now()});send(res,200,answer);broker.publish();return;}
else if(route==='/api/inbox'&&req.method==='GET'){send(res,200,{messages:inbox(store),relay:relayStatus(store)});return;}
else if(route==='/api/inbox'&&req.method==='POST'){const m=receiveMessage(store,b);broker.publish();send(res,200,{ok:true,id:m.id});return;}
else if(route==='/api/inbox/read'&&req.method==='POST'){const m=store.get('message',b.id);assert(m,'消息不存在',404);store.put('message',{...m,read:true});}
else if(route==='/api/inbox/delete'&&req.method==='POST'){deleteInboxMessage(store,b?.id);}
else if(route==='/api/notification-relay'&&req.method==='POST'){send(res,200,{token:createRelay(store),endpoint:'/api/notifications'});return;}
else if(route==='/api/notification-relay'&&req.method==='DELETE'){store.putMeta('notificationRelay',null);send(res,200,{ok:true});return;}
else if(route==='/api/commands'&&req.method==='POST'){
 const params=validateCommand(b.action,b.params||{}),sound=['play_sound','stop_sound'].includes(b.action);
 if(sound&&typeof b.requestId==='string'&&store.commandById(b.requestId)){send(res,200,store.command(deviceId,b.action,params,b.requestId));return;}
 assert(mirrorView(store.snapshot()).deviceFresh,'镜子暂未连接，设备操作尚未执行。',503);
 if(sound){const audio=capabilities(store).audio;assert(audio.cues?.supported===true,'树莓派声音控制待更新，本次未执行。',503);if(b.action==='play_sound')assert(audio.cues.available===true,'音箱未启用或未连接，本次未执行。',503);}
 if(b.action==='pulse_actuator'){const output=capabilities(store).actuator;assert(output.available,'执行器未配置或设备离线，本次未执行。',503);assert((params.target??'led')===output.kind,'执行器类型不匹配，未执行。');}
 send(res,200,store.command(deviceId,b.action,params,b.requestId||null));return;
}
else if(route.startsWith('/api/commands/')&&req.method==='GET'){const c=store.commandById(route.split('/').pop());assert(c,'命令不存在',404);if(c.state==='pending'&&Date.now()>c.expires){store.commands(deviceId);send(res,200,store.commandById(c.id));}else send(res,200,c);return;}
else throw new AppError('接口不存在',404);broker.publish();send(res,200,{ok:true,version:store.meta('version')});return;}
const file=route==='/'?'index.html':route==='/mirror'?'mirror.html':route==='/chain'?'chain.html':route==='/records'?'records.html':route==='/ab'?'ab.html':route.slice(1);assert(allowedFiles.has(file),'页面不存在',404);const extension='.'+file.split('.').pop();res.writeHead(200,{'Content-Type':`${types[extension]||'application/octet-stream'}; charset=utf-8`,'Cache-Control':'no-cache'});res.end(readFileSync(join(base,'public',file)));
}catch(e){send(res,e.status||500,{error:e.status?e.message:'服务暂不可用，请稍后再试。'});if(!e.status)console.error(e.message);}};const tls=tlsOptions();const certificateFingerprint=tls?.cert?new X509Certificate(tls.cert).fingerprint256.replaceAll(':','').toLowerCase():null;const server=tls?createTlsServer(tls,handler):createServer(handler);const wsBridge=typeof broker.attachWs==='function'?await broker.attachWs(server):false;
server.listen(port,host,()=>console.log(`小镜 Campus 已启动：${tls?'https':'http'}://${host}:${port}；配对码文件：${accessPath}；MQTT：${broker.available?(broker.tls?`MQTTS ${broker.port}`:`MQTT ${broker.port}`):'待安装依赖，HTTP设备链路可用'}${wsBridge?'；MQTT over WebSocket /mqtt':''}`));
/* 停机时先停止周期工作和连接，再释放 HTTP 服务及 SQLite 句柄。 */ function close(){notificationSummaries.stop();agent.close();clearInterval(ruleTick);clearInterval(visionTick);stopWeather();stopSensorRetention();live.close();broker.close();server.close();store.db.close();process.exit(0);}process.on('SIGINT',close);process.on('SIGTERM',close);

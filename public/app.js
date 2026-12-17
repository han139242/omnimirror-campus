/* 校园计划主界面。登录后把云端计划和在线设备状态渲染到课表、待办、助手、遥控、消息和设置页。 */ import { setupExperience } from './experience-client.js';
import { AgentClient,bindAssistantShortcuts } from './agent-client.js';
import { SoundControls } from './sound-controls.js';
import { watchTelemetry, liveModeLabels, sincePersisted, recentCapture, telemetryPresence } from './live-client.js';
const $=id=>document.getElementById(id);
let soundControls;
let platformOnline=false,lastRefreshAt=0,agentWait='',observingAgent=null,stopDictation=()=>{},viewGeneration=0,logoutInProgress=false;
let liveSnapshot = null, liveSeenAt = 0, liveMode = 'connecting', stopWatching = null, initialTabApplied = false;
let state=null,editorKind=null,editing=null,editVersion=null,previewData=null,settingsDirty=false,settingsEditVersion=null,lastDraftId=null,assistantPending=false,assistantError='',lastAnswerAt=0;
const dateFormat=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'numeric',day:'numeric',weekday:'short'});
const timeFormat=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',hour12:false});
const stamp=t=>`${dateFormat.format(t)} ${timeFormat.format(t)}`;
const local=t=>new Date(t+28800000).toISOString().slice(0,16);
function node(tag,content,cls){const e=document.createElement(tag);if(content!==undefined)e.textContent=content;if(cls)e.className=cls;return e;}
let noticeTimer=null;
function notice(message){clearTimeout(noticeTimer);$('notice').textContent=message;if(document.body.classList.contains('touch-mode'))remoteResult(message);if(!/失败|中断|未执行|未连接|超时|检查/.test(message))noticeTimer=setTimeout(()=>{$('notice').textContent='';},5000);}
/* 统一发送同源 API 请求并解析结果。会话失效时切回配对状态，其余错误由对应操作显示。 */ async function api(path,method='GET',body,{signal,timeout=['/api/assistant','/api/import/image-preview','/api/notes/image-preview'].includes(path)?90000:10000}={}){const generation=viewGeneration,limit=AbortSignal.timeout(timeout);let res;try{res=await fetch(path,{method,headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify(body):undefined,signal:signal?AbortSignal.any([signal,limit]):limit});}catch{if(signal?.aborted)throw signal.reason;throw new Error('连接中断，暂未收到结果。请刷新检查安排后再重试。');}const data=await res.json();if(!res.ok){if(res.status===401&&generation===viewGeneration&&!logoutInProgress){platformOnline=false;closeVision();leaveTouch();$('startup-state').hidden=true;if(document.fullscreenElement)document.exitFullscreen().catch(()=>{});$('login').hidden=false;$('workspace').hidden=true;}const e=new Error(data.error||'操作失败');e.status=res.status;throw e;}return data;}
function busy(button,work){button.disabled=true;return Promise.resolve().then(work).catch(e=>{notice(e.message);throw e;}).finally(()=>button.disabled=false);}
function button(label,fn,cls){const e=node('button',label,cls);e.type='button';e.addEventListener('click',()=>busy(e,fn).catch(()=>{}));return e;}
function empty(parent,message){parent.replaceChildren(node('div',message,'empty'));}
/* 加载一份完整平台状态，更新页面并启动后续实时订阅。刷新过程使用会话代次避免旧结果覆盖登出状态。 */ async function refresh(silent=false){const generation=viewGeneration;if(logoutInProgress)return;try{const next=await api('/api/state');if(generation!==viewGeneration||logoutInProgress)return;state=next;platformOnline=true;lastRefreshAt=Date.now();$('startup-state').hidden=true;$('offline-notice').hidden=true;$('login').hidden=true;$('workspace').hidden=false;render();startLiveDevice();resumeAgent();soundControls?.syncReceipt();
if (!initialTabApplied) {
  initialTabApplied = true;
  const tab = location.hash.slice(1);
  if (['remote','messages','settings'].includes(tab)) document.querySelector(`.tabs [data-tab="${tab}"]`).click();
}
if(!silent)notice('已刷新。');}catch(e){if(generation!==viewGeneration||logoutInProgress)return;platformOnline=false;$('connection').textContent=e.status===401?'尚未配对':'正在重新连接';$('connection').dataset.state='offline';if(e.status===401){stopLiveDevice();$('startup-state').hidden=true;}else if(state){$('offline-notice').hidden=false;$('offline-notice').textContent='连接中断，正在重连。下方保留上次数据，设备操作待恢复后可用。';renderRemote();$('pulse-actuator').disabled=true;soundControls?.render();}else{$('startup-state').hidden=false;$('startup-message').textContent='暂时连不上平台，页面会自动重连。请保持网络连接。';}if(!silent)notice(e.message);}}
function liveDevice() { /* 比较完整快照与实时推送，以较新的采样时间、序号和心跳作为当前设备状态。 */
  const planned = state?.devices?.find(d => d.id === state.settings.deviceId);
  const pushed = liveSnapshot?.device;
  if (planned && (!pushed || planned.sampledAt > pushed.sampledAt ||
      (planned.sampledAt === pushed.sampledAt && (planned.seq > pushed.seq || planned.lastSeen > pushed.lastSeen)))) return planned;
  return pushed;
}
function liveDeviceOnline() {
  if (!navigator.onLine || liveMode === 'offline' || liveMode === 'unauthorized') return false;
  const device = liveDevice();
  return device && device === liveSnapshot?.device
    ? telemetryPresence(liveSnapshot, liveSeenAt, liveMode) === 'online'
    : Boolean(state?.view?.deviceFresh && Date.now() - lastRefreshAt < 30_000);
}
function renderConnection() {
  renderVisionActions();
  if (!platformOnline) return;
  const online = liveDeviceOnline();
  if (!navigator.onLine || liveMode === 'offline') {
    $('connection').textContent = '设备状态待确认';
    $('connection').dataset.state = 'offline';
    return;
  }
  $('connection').textContent = online ? (liveDevice()?.planVersion === state.version ? '镜子已同步' : '镜子同步中') : '镜子未连接';
  $('connection').dataset.state = online ? 'online' : 'offline';
}
function liveAge() {
  const presence = telemetryPresence(liveSnapshot, liveSeenAt, liveMode);
  const suffix = presence !== 'online' ? ' · 上次记录'
    : liveSnapshot.device?.state?.clockValid === false ? ' · 设备时间待校验'
    : !recentCapture(liveSnapshot, liveSeenAt) ? ' · 等待读数更新' : '';
  $('live-persisted').textContent = liveSnapshot?.uplink
    ? '#' + liveSnapshot.uplink.seq + ' · ' + sincePersisted(liveSnapshot, liveSeenAt) + suffix
    : '等待设备上报';
}
function stopLiveDevice() {
  stopWatching?.();
  stopWatching = null;
  liveSnapshot = null;
  liveMode = 'connecting';
}
/* 订阅设备状态变化，将轻量读数更新和完整业务刷新分开。 */ function startLiveDevice() {
  if (stopWatching) return;
  stopWatching = watchTelemetry({
    onMode(mode) {
      liveMode = mode;
      const badge = $('live-mode');
      badge.textContent = liveModeLabels[mode];
      badge.dataset.mode = mode;
      if (state && !logoutInProgress) {
        liveAge();
        renderConnection();
        renderDeviceReadings();
        renderRemote();
      }
    },
    onSnapshot(snapshot) {
      if (!state || logoutInProgress) return;
      liveSnapshot = snapshot;
      liveSeenAt = performance.now();
      liveAge();
      renderConnection();
      renderDeviceReadings();
      renderRemote();
    },
    onUnauthorized() {
      stopLiveDevice();
      refresh(true);
    },
  });
}
function render(){if(state.settings.deviceId==='campus-qa')document.querySelector('.masthead h1').textContent='软件联调（未连接硬件）';renderConnection();$('today-date').textContent=dateFormat.format(state.view.now);const c=state.view.next,hero=$('next-course');hero.replaceChildren(node('small',c?'下一节课':'课表'));if(c){hero.append(node('h3',c.title),node('p',`${stamp(c.startAt)} · ${c.location||'教室待填写'}`),node('small',`建议 ${timeFormat.format(c.departure)} 出发`));}else hero.append(node('h3',state.settings.semesterStart?'近期没有课程':'先导入你的课表'),node('p',state.settings.semesterStart?'留出一点时间，处理手头的安排。':'设置第 1 教学周，再上传课表或手动添加。'));
 renderTodayCourses();const agenda=state.view.todayAgenda||[],pending=agenda.filter(t=>!t.done),done=state.view.completedToday||agenda.filter(t=>t.done),todayTimers=state.view.deviceFresh?(state.view.todayTimers||[]):[],closedTimers=state.view.deviceFresh?(state.view.timerHistory||[]):[];
 renderTasks($('today-tasks'),pending.map(t=>state.tasks.find(x=>x.id===t.id)||t),false);
 if(!pending.length)empty($('today-tasks'),agenda.length?'今天的安排都已完成。':'今天暂无安排。');
 if(todayTimers.length&&!pending.length)$('today-tasks').replaceChildren();renderTimerRows($('today-tasks'),todayTimers);
 renderTasks($('completed-list'),done.map(t=>state.tasks.find(x=>x.id===t.id)||t),false);if(!done.length)$('completed-list').replaceChildren();const closedToday=closedTimers.filter(t=>t.status==='completed'&&local(t.closedAt||t.due).slice(0,10)===local(state.view.now).slice(0,10));renderTimerRows($('completed-list'),closedToday,true);$('today-completed').hidden=!(done.length+closedToday.length);$('completed-count').textContent=`今日已完成 · ${done.length+closedToday.length}项`;
 const earlier=state.view.earlierAgenda||[],earlierTimers=state.view.deviceFresh?(state.view.earlierTimers||[]):[];$('earlier-section').hidden=!(earlier.length+earlierTimers.length);renderTasks($('earlier-list'),earlier.map(t=>state.tasks.find(x=>x.id===t.id)||t),true);if(!earlier.length)$('earlier-list').replaceChildren();renderTimerRows($('earlier-list'),earlierTimers);
 const future=state.view.deviceFresh?(state.view.futureTimers||[]):[];$('future-timer-section').hidden=!future.length;$('future-timer-list').replaceChildren();renderTimerRows($('future-timer-list'),future);
 $('timer-history-list').replaceChildren();renderTimerRows($('timer-history-list'),closedTimers,true);if(!closedTimers.length)empty($('timer-history-list'),'暂无已结束的提醒。');
 const filter=$('task-filter').value;renderTasks($('task-list'),state.tasks.filter(t=>filter==='all'||(filter==='done'?t.done:!t.done)).sort((a,b)=>a.due-b.due),true);
 renderCourses();renderDevices();renderAssistantFeedback();refreshAgentHistory();renderRemote();window.dispatchEvent(new Event('campus:refresh'));if(!settingsDirty)fillSettings();$('semester-note').textContent=state.settings.semesterStart?`第 1 周从 ${state.settings.semesterStart} 开始。`:'请先到“设置”填写第 1 教学周的周一。';}
function renderTimerRows(parent,timers,history=false){for(const t of timers){const row=node('article',undefined,'row'+(history?' done':'')),main=node('div',undefined,'row-main');main.append(node('h3',t.title),node('p',`${stamp(t.due)} · ${history?(t.status==='completed'?'已完成':'已取消'):t.clockUnrecoverable?'请重设计时':t.clockPending?'等待设备校时':t.status==='active'?'提醒时间':'已到期'}`));row.append(main);if(!history){const actions=node('div',undefined,'row-actions');actions.append(button('完成',async()=>{await sendCommand('complete_timer',{timerId:t.id});await refresh(true);}));actions.append(button('取消',async()=>{await sendCommand('cancel_timer',{timerId:t.id});await refresh(true);}));row.append(actions);}parent.append(row);}}
function renderTasks(parent,tasks,full){parent.replaceChildren();if(!tasks.length)return empty(parent,'这里还没有安排。添加一项截止任务或日程。');for(const t of tasks){const row=node('article',undefined,'row'+(t.done?' done':'')),main=node('div',undefined,'row-main');main.append(node('h3',t.title),node('p',`${t.kind==='event'?'日程 · '+stamp(t.start)+' → ':''}${stamp(t.due)}${t.kind==='event'?' 结束':' 截止'}`));if(t.snoozeUntil>Date.now())main.append(node('span','稍后提醒','badge'));else if(!t.done&&t.due<Date.now())main.append(node('span','已过截止时间','badge warn'));if(full&&t.minutes)main.append(node('p',`预计需要 ${t.minutes} 分钟`));const actions=node('div',undefined,'row-actions');actions.append(button(t.done?'撤销':'完成',async()=>{await api(`/api/tasks/${t.id}`,'PUT',{version:state.version,operation:'done',done:!t.done});await refresh(true);notice(t.done?'已恢复为待办。':'已完成，相关提醒已更新。');}));if(full){actions.append(button('编辑',()=>openEditor('task',t)));if(!t.done)actions.append(button('稍后',async()=>{await api(`/api/tasks/${t.id}`,'PUT',{version:state.version,operation:'snooze'});await refresh(true);notice('十分钟后再提醒。');}));actions.append(button('删除',async()=>{if(!confirm(`删除“${t.title}”？`))return;await api(`/api/tasks/${t.id}`,'DELETE',{version:state.version});await refresh(true);},'danger'));}row.append(main,actions);parent.append(row);}}
/* 把平台展开的当天课次渲染到首页，用户可以同时查看教室和上课时间。 */ function renderTodayCourses(){const parent=$('today-courses');parent.replaceChildren();const courses=state.view.todayCourses||[];if(!courses.length)return empty(parent,'今天没有已导入的课程。');for(const c of courses){const row=node('article',undefined,'row'),main=node('div',undefined,'row-main');main.append(node('h3',c.title),node('p',`${timeFormat.format(c.startAt)}–${timeFormat.format(c.endAt)} · ${c.location||'教室待填写'}`));row.append(main,node('span',({ended:'已结束',ongoing:'进行中',upcoming:'待上课'}[c.status]),'badge'));parent.append(row);}}
function renderCourses(){const parent=$('course-list');parent.replaceChildren();if(!state.courses.length)return empty(parent,'暂无课程。选择课表文件，或手动添加一门课。');const grouped=new Map();for(const c of state.courses){const key=c.source==='ics'?c.uid:c.id;if(!grouped.has(key))grouped.set(key,{...c,instances:[]});grouped.get(key).instances.push(c.id);}for(const c of grouped.values()){const row=node('article',undefined,'row'),main=node('div',undefined,'row-main');main.append(node('h3',c.title),node('p',c.source==='ics'?`${c.instances.length} 次课 · ${c.location||'教室待填写'}`:`周${'一二三四五六日'[c.weekday-1]} · ${String(Math.floor(c.start/60)).padStart(2,'0')}:${String(c.start%60).padStart(2,'0')}–${String(Math.floor(c.end/60)).padStart(2,'0')}:${String(c.end%60).padStart(2,'0')} · ${c.location||'教室待填写'}`));if(c.weeks)main.append(node('p',`教学周 ${c.weeks.join('、')}`));const actions=node('div',undefined,'row-actions');if(state.rawClasses.some(x=>x.id===c.id||c.uid&&x.uid===c.uid))actions.append(button('调课 / 停课',()=>openEditor('override',c)));if(c.source!=='ics')actions.append(button('修改',()=>openEditor('course',c)));actions.append(button('移除',async()=>{if(!confirm(`移除“${c.title}”${c.source==='ics'?'全部课次':''}？`))return;await api('/api/courses/remove','POST',{ids:c.instances,version:state.version});await refresh(true);},'danger'));row.append(main,actions);parent.append(row);}}
let actuatorBusy=false;
function renderActuatorButton(){const a=liveDevice()?.state?.actuator,b=$('pulse-actuator'),ready=platformOnline&&liveDeviceOnline()&&a?.available===true&&['led','active_buzzer'].includes(a.kind);b.disabled=actuatorBusy||!ready;b.textContent=actuatorBusy?'等待设备回执…':a?.kind==='active_buzzer'?(ready?'蜂鸣器短响':'蜂鸣器待核对'):(ready?'LED闪一下':'执行器未就绪');b.title=ready?'短动作，等待设备回执':a?.error||'设备未连接或接线尚未核对';}
async function pulseActuator(){renderActuatorButton();if($('pulse-actuator').disabled)return;const target=liveDevice()?.state?.actuator?.kind;actuatorBusy=true;renderActuatorButton();try{return await sendCommand('pulse_actuator',{durationMs:200,target});}catch(e){notice(e.message);throw e;}finally{actuatorBusy=false;renderActuatorButton();}}
function renderDeviceReadings(){soundControls?.render();renderActuatorButton();const d=liveDevice(),fresh=liveDeviceOnline();$('device-state').textContent=d?`${fresh?'镜子在线':'镜子离线'} · 最后通信 ${stamp(d.lastSeen)} · ${fresh&&d.state?.network?.mqtt?'MQTT 云端已连接':'HTTP 同步 / MQTT 未连接'} · 计划 v${d.planVersion} / v${state.version}`:'镜子还没有上报数据。手机保存的计划会保留，设备连接后再同步。';const list=$('sensor-list');list.replaceChildren();for(const [key,label]of [['pir','人体移动'],['card','校园卡托盘'],['climate','室内温湿度'],['light','环境光照']]){const s=d?.state?.sensors?.[key],e=node('div',undefined,'sensor-item');e.append(node('strong',label));const value=!fresh?'设备离线':!s?'尚未配置':s.quality!=='ok'?(s.message||'数据暂不可用'):key==='pir'?(s.value?'PIR 高电平':'PIR 低电平'):key==='card'?({present:'校园卡在托盘',removed:'已从托盘取走',empty:'空托盘'}[s.value]||'未校准'):key==='climate'?`${s.value.temperature}°C / ${s.value.humidity}%`:`${s.value} lx`;e.append(node('span',value));if(s?.at)e.append(node('small','采样 '+new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}).format(s.at)));list.append(e);}}
function renderDevices(){renderDeviceReadings();const receipts=$('receipt-list');receipts.replaceChildren();if(!state.commands.length)return empty(receipts,'暂无操作记录。');for(const c of state.commands){const r=node('div',undefined,'row'),m=node('div',undefined,'row-main');m.append(node('h3',({complete_timer:'完成提醒',cancel_timer:'取消提醒',create_timer:'创建计时',play_sound:'音箱声音',stop_sound:'停止声音',set_display_mode:'镜面状态',calibrate_card:'托盘校准',pulse_actuator:(c.params?.target==='active_buzzer'?'蜂鸣器动作':'LED动作')}[c.action]||'设备设置')),node('p',c.state==='pending'?'等待执行':c.state==='executed'?(c.result?.reply||'设备已执行'):c.state==='expired'?(c.deliveryStatus==='timeout'?'回执超时，执行情况未确认':'已过期，设备未执行'):(c.result?.reply||'未执行')));r.append(m);receipts.append(r);}}
function fillSettings(){const f=$('settings-form');const settings={departureEnabled:true,phoneDepartureEnabled:false,...state.settings};for(const [key,value]of Object.entries(settings)){const e=f.elements.namedItem(key);if(!e)continue;if(e.type==='checkbox')e.checked=!!value;else e.value=value??'';}}
function field(parent,name,label,type='text',value='',options={}){const wrap=node('label',label),input=document.createElement(type==='textarea'?'textarea':type==='select'?'select':'input');input.name=name;if(!['textarea','select'].includes(type))input.type=type;for(const [k,v]of Object.entries(options)){if(k==='choices'){for(const [val,title]of v){const o=node('option',title);o.value=val;input.append(o);}}else input[k]=v;}if(type==='checkbox')input.checked=!!value;else input.value=value??'';wrap.append(input);parent.append(wrap);return input;}
/* 用同一对话框编辑待办、课程或调课信息，提交时保留对应实体与计划版本。 */ function openEditor(kind,item=null){editorKind=kind;editing=item;editVersion=state.version;$('editor-error').textContent='';$('editor-title').textContent=kind==='task'?(item?'修改安排':'添加安排'):(kind==='override'?'调整一节课':item?'修改课程':'添加课程');const f=$('editor-fields');f.replaceChildren();if(kind==='task'){field(f,'title','事项','text',item?.title,{required:true,maxLength:60});field(f,'kind','类型','select',item?.kind||'task',{choices:[['task','截止任务'],['event','固定日程']]});field(f,'start','日程开始','datetime-local',item?.start?local(item.start):local(Date.now()+3600000));field(f,'due','截止 / 日程结束','datetime-local',item?.due?local(item.due):local(Date.now()+86400000),{required:true});field(f,'minutes','预计用时 / 分钟，可留空','number',item?.minutes,{min:5,max:480});field(f,'priority','优先级','select',item?.priority||2,{choices:[[1,'普通'],[2,'较重要'],[3,'重要']]});field(f,'reminderMinutes','提前提醒 / 分钟','number',item?.reminderMinutes??30,{required:true,min:0,max:10080});field(f,'notes','备注','textarea',item?.notes,{maxLength:500});field(f,'private','镜面隐藏名称','checkbox',item?.private);const sync=()=>{const e=$('editor-form').elements.namedItem('start');e.closest('label').hidden=$('editor-form').elements.namedItem('kind').value!=='event';};$('editor-form').elements.namedItem('kind').onchange=sync;sync();}else if(kind==='override'){const classes=state.rawClasses.filter(c=>c.id===item.id||item.uid&&c.uid===item.uid);field(f,'instanceId','选择课次','select',classes[0]?.instanceId,{choices:classes.map(c=>[c.instanceId,stamp(c.startAt)])});field(f,'operation','操作','select','move',{choices:[['move','调课'],['cancel','本次停课'],['reset','恢复原安排']]});field(f,'start','调整后的开始时间','datetime-local',local(classes[0].startAt),{required:true});field(f,'end','调整后的结束时间','datetime-local',local(classes[0].endAt),{required:true});field(f,'location','调整后的教室','text',item.location,{maxLength:100});const form=$('editor-form');form.elements.instanceId.onchange=()=>{const c=classes.find(c=>c.instanceId===form.elements.instanceId.value);form.elements.start.value=local(c.startAt);form.elements.end.value=local(c.endAt);};}else{field(f,'course_code','课程代码（修改时保持不变）','text',item?.course_code,{required:true,maxLength:60,readOnly:!!item});field(f,'title','课程名称','text',item?.title,{required:true,maxLength:100});field(f,'weekday','星期','select',item?.weekday||1,{choices:Array.from({length:7},(_,i)=>[i+1,'周'+'一二三四五六日'[i]])});const hh=n=>`${String(Math.floor(n/60)).padStart(2,'0')}:${String(n%60).padStart(2,'0')}`;field(f,'start_time','开始时间','time',item?hh(item.start):'08:00',{required:true});field(f,'end_time','结束时间','time',item?hh(item.end):'09:40',{required:true});field(f,'location','教室','text',item?.location,{maxLength:100});field(f,'weeks','教学周，如 1-16 或 1,3,5','text',item?.weeks?.join(',')||'1-16',{required:true});field(f,'teacher','老师，可留空','text',item?.teacher,{maxLength:60});field(f,'reminder_minutes','提前提醒 / 分钟','number',item?.reminderMinutes??15,{min:0,max:1440});} $('editor').showModal();}
function formData(form){return Object.fromEntries(new FormData(form));}
$('login-form').onsubmit=async e=>{e.preventDefault();$('login-error').textContent='';await busy(e.submitter,async()=>{await api('/api/login','POST',{pin:e.target.elements.pin.value.trim(),remember:e.target.elements.remember.checked});await refresh(true);notice('已连接平台。');}).catch(error=>$('login-error').textContent=error.message);};
$('settings-form').oninput=()=>{if(!settingsDirty)settingsEditVersion=state.version;settingsDirty=true;};
$('settings-form').onsubmit=async e=>{e.preventDefault();await busy(e.submitter,async()=>{const s=formData(e.target);s.walkMinutes=Number(s.walkMinutes);s.bufferMinutes=Number(s.bufferMinutes);s.privacy=e.target.elements.privacy.checked;s.departureEnabled=e.target.elements.departureEnabled.checked;s.phoneDepartureEnabled=e.target.elements.phoneDepartureEnabled.checked;await api('/api/settings','PUT',{version:settingsEditVersion??state.version,settings:s});settingsDirty=false;settingsEditVersion=null;await refresh(true);notice('设置已保存，等待镜子同步。');}).catch(()=>{});};
$('editor-form').onsubmit=async e=>{e.preventDefault();$('editor-error').textContent='';await busy(e.submitter,async()=>{const b=formData(e.target);b.version=editVersion;if(editorKind==='task'){b.private=e.target.elements.private.checked;for(const k of ['priority','reminderMinutes'])b[k]=Number(b[k]);b.minutes=b.minutes?Number(b.minutes):null;await api(editing?`/api/tasks/${editing.id}`:'/api/tasks',editing?'PUT':'POST',b);}else if(editorKind==='override'){await api('/api/course-overrides','POST',b);}else{b.weekday=Number(b.weekday);b.reminder_minutes=Number(b.reminder_minutes);b.replaceId=editing?.id;await api('/api/courses','POST',b);} $('editor').close();await refresh(true);notice('已保存，等待镜子同步。');}).catch(e=>$('editor-error').textContent=e.message);};
function importPreviewDate(value){return Number.isFinite(value)?new Date(value+28800000).toISOString().slice(0,19).replace('T',' ').replace(/:00$/,''):'时间未提供';}
function importPreviewSchedule(course){
  if(course.source==='ics')return `${importPreviewDate(course.startAt)} – ${importPreviewDate(course.endAt)}`;
  const hh=n=>Number.isInteger(n)?`${String(Math.floor(n/60)).padStart(2,'0')}:${String(n%60).padStart(2,'0')}`:'时间未提供';
  return `周${'一二三四五六日'[course.weekday-1]||'期未提供'} ${hh(course.start)}–${hh(course.end)} · 教学周 ${(course.weeks||[]).join('、')||'未提供'}`;
}
function importPreviewRow(course,status,previous=null){
  const row=node('div',undefined,'row'),main=node('div',undefined,'row-main');main.append(node('h3',course.title||previous?.title||'课程名称未提供'),node('span',status,'badge'+(course.cancelled||status==='将移除'?' warn':'')));
  if(course.cancelled){
    if(course.cancelScope==='series')main.append(node('p','整个课程系列停课；确认后移除该系列已保存的全部课次。'));
    else{const original=Number.isFinite(course.originalAt)?course.originalAt:previous?.originalAt??previous?.startAt;main.append(node('p',`本次停课 · 原课次 ${importPreviewDate(original)}`));if(previous)main.append(node('p',`已保存时间：${importPreviewSchedule(previous)}`));}
  }else main.append(node('p',importPreviewSchedule(course)));
  const location=course.cancelled?course.location||previous?.location:course.location,teacher=course.cancelled?course.teacher||previous?.teacher:course.teacher;
  main.append(node('p',`教室：${location||'未提供'}${teacher?' · 教师：'+teacher:''}`));
  if(course.course_code)main.append(node('p',`课程代码：${course.course_code}`));
  if(Number.isInteger(course.reminderMinutes))main.append(node('p',`提前 ${course.reminderMinutes} 分钟提醒`));
  if(previous&&!course.cancelled&&status==='更新')main.append(node('p',`原记录：${previous.title} · ${importPreviewSchedule(previous)} · 教室：${previous.location||'未提供'}${previous.teacher?' · 教师：'+previous.teacher:''}`));
  row.append(main);return row;
}
/* 在正式写入前列出识别结果与变动，让用户核对课表。 */ function renderImportPreviewCourses(courses){
  const list=$('preview-list'),previous=previewData.previousCourses||state?.courses||[],old=new Map(previous.map(c=>[c.id,c]));list.replaceChildren();
  list.append(node('p',`完整预览：${courses.length} 条导入记录；请核对时间、教学周与停课范围。`));
  const rows=document.createDocumentFragment();
  for(const course of courses){const before=old.get(course.id),status=course.cancelled?(course.cancelScope==='series'?'系列停课':'本次停课'):!before?'新增':JSON.stringify(before)===JSON.stringify(course)?'保持不变':'更新';rows.append(importPreviewRow(course,status,before));}
  list.append(rows);
  const ids=new Set(courses.filter(c=>!c.cancelled).map(c=>c.id)),uids=new Set(courses.filter(c=>c.source==='ics'&&(!c.cancelled||c.cancelScope==='series')).map(c=>c.uid)),cancelled=new Set(courses.filter(c=>c.cancelled&&c.cancelScope==='instance').map(c=>c.id));
  const removed=previous.filter(c=>c.source==='ics'&&((uids.has(c.uid)&&!ids.has(c.id))||cancelled.has(c.id))).sort((a,b)=>a.startAt-b.startAt);
  if(removed.length){list.append(node('h3',`将移除的已保存课次（${removed.length} 次）`));const rows=document.createDocumentFragment();for(const course of removed)rows.append(importPreviewRow(course,'将移除'));list.append(rows);}
}
$('course-file').onchange=async e=>{const file=e.target.files[0];if(!file)return;if(file.size>2097152){notice('课表文件不能超过 2MB。');e.target.value='';return;}try{const format=file.name.toLowerCase().endsWith('.ics')?'ics':'csv';previewData=await api('/api/import/preview','POST',{content:await file.text(),format});previewData.kind='import';$('preview-title').textContent='课表导入预览';$('preview-summary').textContent=`新增 ${previewData.diff.added} · 更新 ${previewData.diff.updated} · 重复 ${previewData.diff.unchanged} · 移除 ${previewData.diff.removed}。ICS 会替换同一课程系列的课次；手动调课保留。`;renderImportPreviewCourses(previewData.courses);$('preview-error').textContent='';$('preview').showModal();}catch(err){notice(err.message);}finally{e.target.value='';}};
const campusPeriodStarts={1:'08:00',3:'09:55',6:'14:00',8:'15:55',10:'19:00'};
const campusPeriodEnds={2:'09:35',4:'11:30',5:'12:20',7:'15:35',9:'17:30',11:'20:30',12:'21:25'};

function normalizeImageCourseClock(value){
  const clock=/^(\d{1,2}):([0-5]\d)$/.exec(String(value??'').normalize('NFKC').trim());
  return clock&&Number(clock[1])<24?`${clock[1].padStart(2,'0')}:${clock[2]}`:'';
}

function imageCourseClocks(course){
  const explicitStart=normalizeImageCourseClock(course.start_time);
  const explicitEnd=normalizeImageCourseClock(course.end_time);
  const periods=String(course.periods??'').normalize('NFKC').trim();
  const span=/^(?:第\s*)?(\d{1,2})\s*节?(?:\s*[-‐‑–—−~至到]\s*(?:第\s*)?(\d{1,2})\s*节?)?$/.exec(periods);
  const first=Number(span?.[1]);
  const last=Number(span?.[2]??span?.[1]);
  if(!(first>=1&&last>=first&&last<=12))return {start:explicitStart,end:explicitEnd,filled:false};
  const start=explicitStart||campusPeriodStarts[first]||'';
  const end=explicitEnd||campusPeriodEnds[last]||'';
  if(start&&end&&start>=end)return {start:explicitStart,end:explicitEnd,filled:false};
  return {start,end,filled:start!==explicitStart||end!==explicitEnd};
}

$('course-image').onchange=async e=>{
  const file=e.target.files[0];
  if(!file)return;
  e.target.disabled=true;
  try{
    if(file.size>4194304)throw new Error('课表图片不能超过 4MB。');
    notice('正在识别课表，请稍等…');
    const image=await new Promise((resolve,reject)=>{
      const reader=new FileReader();
      reader.onload=()=>resolve(reader.result);
      reader.onerror=()=>reject(new Error('图片读取失败'));
      reader.readAsDataURL(file);
    });
    const result=await api('/api/import/image-preview','POST',{image});
    const list=$('image-course-list');
    list.replaceChildren();
    let filledCount=0;
    let missingTimeCount=0;
    for(const [i,c] of result.courses.entries()){
      const {start,end,filled}=imageCourseClocks(c);
      if(filled)filledCount++;
      if(!start||!end)missingTimeCount++;
      const section=node('section',undefined,'image-course'),head=node('div',undefined,'section-head');
      head.append(node('h3',`课程 ${i+1}${c.periods?' · '+c.periods:''}`),button('删除此项',()=>section.remove(),'danger'));
      section.append(head);
      field(section,'title','课程名称','text',c.title,{required:true,maxLength:100});
      field(section,'weekday','星期','select',c.weekday,{required:true,choices:[['','请选择星期'],...Array.from({length:7},(_,j)=>[j+1,'周'+'一二三四五六日'[j]])]});
      field(section,'start_time','开始时间','time',start,{required:true});
      field(section,'end_time','结束时间','time',end,{required:true});
      field(section,'weeks','教学周，例如 1-16 或 1,3,5','text',c.weeks,{required:true,maxLength:120});
      field(section,'location','教室，可留空','text',c.location,{maxLength:100});
      field(section,'teacher','老师，可留空','text',c.teacher,{maxLength:60});
      list.append(section);
    }
    const notes=[];
    if(filledCount)notes.push(`已按学校作息为 ${filledCount} 条课程填写时间。`);
    if(missingTimeCount)notes.push(`还有 ${missingTimeCount} 条课程需要核对时间。`);
    notes.push(...result.notes);
    $('image-notes').textContent=notes.join(' ')||'识别完成，请核对后保存。';
    $('image-review-error').textContent='';
    $('image-review').showModal();
    notice('课表已识别，核对后才能导入。');
  }catch(err){
    notice(err.message);
  }finally{
    e.target.disabled=false;
    e.target.value='';
  }
};
$('close-image-review').onclick=()=>$('image-review').close();
$('image-review-form').onsubmit=async e=>{e.preventDefault();await busy(e.submitter,async()=>{const courses=[...$('image-course-list').children].map(section=>{const row={};for(const input of section.querySelectorAll('input,select'))row[input.name]=input.value;row.weekday=Number(row.weekday);return row;});previewData=await api('/api/import/preview','POST',{format:'image',courses});previewData.kind='import';$('preview-title').textContent='课表导入预览';$('preview-summary').textContent=`新增 ${previewData.diff.added} · 更新 ${previewData.diff.updated} · 重复 ${previewData.diff.unchanged}。确认后同步到镜面。`;renderImportPreviewCourses(previewData.courses);$('preview-error').textContent='';$('image-review').close();$('preview').showModal();}).catch(err=>$('image-review-error').textContent=err.message);};
$('plan-week').onclick=()=>busy($('plan-week'),async()=>{previewData=await api('/api/planning/preview','POST',{});previewData.kind='plan';$('preview-title').textContent='学习时间预览';$('preview-summary').textContent=`拟安排 ${previewData.blocks.length} 个时间块。${previewData.unplaced.length?'部分任务剩余时间不足，见下方。':'会避开已有课程、日程和睡眠时段。'}`;$('preview-list').replaceChildren();for(const b of previewData.blocks){const row=node('div',undefined,'row'),m=node('div',undefined,'row-main');m.append(node('h3',b.title),node('p',`${stamp(b.start)} – ${timeFormat.format(b.end)}`));row.append(m);$('preview-list').append(row);}for(const b of previewData.unplaced)$('preview-list').append(node('p',`${b.title}：仍需 ${b.missingMinutes} 分钟`,'error'));$('preview-error').textContent='';$('preview').showModal();}).catch(()=>{});
$('save-preview').onclick=()=>busy($('save-preview'),async()=>{if(previewData.kind==='import')await api('/api/import/confirm','POST',{token:previewData.token});else await api('/api/assistant','POST',{text:'确认',draftId:previewData.draft.id});$('preview').close();await refresh(true);notice('已保存安排，等待镜子同步。');}).catch(e=>$('preview-error').textContent=e.message);
let mirrorCommandRequest=0;
function reserveRemoteTrace(){  // 旧操作的回执不能覆盖最近一次操作。
  const request=++mirrorCommandRequest,generation=viewGeneration;
  $('remote-command-trace').hidden=true;
  $('remote-command-state').textContent='';
  $('remote-command-link').removeAttribute('href');
  const feedback=$('remote-sound-result');
  if(feedback)feedback.textContent='';
  return ()=>request===mirrorCommandRequest&&generation===viewGeneration&&!logoutInProgress;
}
async function sendCommand(action,params){
  if(!platformOnline)throw new Error('连接恢复后再操作镜面，当前输入会保留。');
  const generation=viewGeneration,current=action==='set_display_mode'?reserveRemoteTrace():()=>false;
  const requestId=crypto.randomUUID?.()||Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');
  try{  // 同一个请求编号用于下发、设备执行和回执查询。
    const c=await api('/api/commands','POST',{action,params,requestId});
    if(generation!==viewGeneration||logoutInProgress)return;
    if(c.id!==requestId)throw Error('服务器返回的操作编号不匹配，请到记录页复查。');
    if(current()){  // 平台接受命令后，界面先显示等待设备执行。
      $('remote-command-link').href='/records?'+new URLSearchParams({type:'receipts',commandId:c.id});
      $('remote-command-state').textContent='已下发，等待设备回执';
      $('remote-command-trace').hidden=false;
    }
    notice('正在等待镜子执行。');
    const receipt=await waitReceipt(c.id,generation);
    if(current())$('remote-command-state').textContent=receipt;
  }catch(e){
    if(generation!==viewGeneration||logoutInProgress)return;
    if(current()&&!$('remote-command-trace').hidden)$('remote-command-state').textContent='暂时无法读取回执，请到记录页复查';
    throw e;
  }
}
async function waitReceipt(id,generation){  // 按原编号查执行结果，超时后仍可到记录页复查。
  for(let n=0;n<17;n++){
    await new Promise(r=>setTimeout(r,1800));
    if(generation!==viewGeneration||logoutInProgress)return;
    const c=await api(`/api/commands/${id}`);
    if(generation!==viewGeneration||logoutInProgress)return;
    if(c.state==='pending')continue;
    const message=c.result?.reply||(c.state==='executed'?'镜子已执行。':c.state==='expired'?(c.deliveryStatus==='timeout'?'回执超时，执行情况未确认。':'指令已过期，设备未执行。'):'镜子未执行。');
    $('answer').textContent=message;
    notice(message);
    await refresh(true);
    return message;
  }
  const pending='暂未收到设备回执，执行情况未确认';
  notice(pending);
  return pending;
}
function renderAssistantFeedback(){
 const voice=state?.view?.deviceFresh?state.view.device?.voice:null,heard=voice?.transcript&&Date.now()-(voice.at||0)<60000;
 $('voice-transcript').hidden=!heard||!!state?.settings?.privacy;$('voice-transcript').textContent=heard&&!state?.settings?.privacy?`镜子听到：${voice.transcript}`:'';
 const message=assistantPending?(agentWait||'正在处理你的请求…'):assistantError||({listening:'镜子正在听你说话…',recognizing:'正在识别这句话…',thinking:'小镜正在思考…',speaking:'镜子正在回答…'}[voice?.status])||'';$('assistant-status').textContent=message;$('open-assistant').textContent=assistantPending?'查看小镜':'问小镜';
 const a=(state?.view?.answer?.at||0)>(state?.view?.device?.lastAnswer?.at||0)?state.view.answer:state?.view?.device?.lastAnswer;
 if(!assistantPending&&a&&a.at>lastAnswerAt&&Date.now()-a.at<600000){$('answer').textContent=a.text;renderSources(a.sources);lastAnswerAt=a.at;}
}
let currentAgentRun=null,lastAgentRefresh=0,lastAgentHistoryKey='';
const agentLabels={queued:'等待处理',running:'正在处理',waiting_receipt:'等待镜子执行',succeeded:'已完成',partial:'部分完成',failed:'未完成',cancelled:'已停止',interrupted:'重启后待核对'};
function drawAgent(run,parent=$('agent-progress')){
 parent.replaceChildren();if(!run)return;parent.dataset.status=run.status;
 const heading=node('div',undefined,'agent-overview'),badge=node('span',agentLabels[run.status]||run.status,'agent-badge');badge.dataset.status=run.status;heading.append(badge,node('small',`${run.steps.length}步${run.finishedAt?' · '+Math.max(0,(run.finishedAt-run.createdAt)/1000).toFixed(1)+'秒':''}`));parent.append(heading);
 for(const step of run.steps){
  const row=node('article',undefined,'agent-step');row.dataset.status=step.status;
  const top=node('div',undefined,'agent-step-heading'),number=node('span',String(step.index+1),'agent-step-number'),title=node('strong',step.clause),status=node('small',agentLabels[step.status]||step.status,'agent-step-status');top.append(number,title,status);row.append(top);
  if(step.reply)row.append(node('p',step.reply,'agent-step-reply'));
  if(step.commandId||step.tools?.length){const detail=node('details',undefined,'agent-proof'),summary=node('summary','查看执行记录');detail.append(summary);
   if(step.commandId){detail.append(node('small','命令编号'),node('code',step.commandId));if(step.receipt)detail.append(node('p',`设备回执：${step.receipt.state} · ${step.receipt.result?.at?new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}).format(step.receipt.result.at):'尚未确认'}`));}
   if(step.tools?.length)detail.append(node('p','工具：'+step.tools.map(t=>t.action||t.name).join(' → ')));row.append(detail);
  }
  parent.append(row);
 }
}
async function refreshAgentHistory(){const generation=viewGeneration;if(logoutInProgress)return;if(Date.now()-lastAgentRefresh<10000)return;lastAgentRefresh=Date.now();try{const data=await api('/api/agent/runs');if(generation!==viewGeneration||logoutInProgress)return;const list=$('agent-run-list'),key=JSON.stringify(data.runs.map(r=>[r.id,r.updatedAt]));if(key===lastAgentHistoryKey)return;lastAgentHistoryKey=key;const open=new Set([...list.querySelectorAll(':scope > details[open]')].map(d=>d.dataset.runId));list.replaceChildren();if(!data.runs.length)return empty(list,'还没有处理记录。');for(const r of data.runs.slice(0,8)){const d=node('details',undefined,'agent-run'),summary=node('summary',undefined,'agent-run-summary'),content=node('div');summary.append(node('small',stamp(r.createdAt)),node('strong',r.text.length>65?r.text.slice(0,65)+'…':r.text),node('span',agentLabels[r.status]||r.status,'agent-badge'));summary.lastChild.dataset.status=r.status;d.dataset.runId=r.id;d.open=open.has(r.id);drawAgent(r,content);d.append(summary,content);list.append(d);}}catch{lastAgentRefresh=0;}}
const textDraftKey='campus.unsent-question.v1';
const browserStorage=(()=>{try{return sessionStorage;}catch{return null;}})();
const agentClient=new AgentClient({api,storage:browserStorage,onPending(value){assistantPending=value;$('assistant-form').setAttribute('aria-busy',String(value));$('agent-stop').hidden=!agentClient.record;renderAssistantFeedback();},onWait(message){agentWait=message;renderAssistantFeedback();},onRun(run){if(logoutInProgress)return;currentAgentRun=run.id;drawAgent(run);$('agent-stop').hidden=!agentClient.record;}});
function trackAgent(promise){
 const generation=viewGeneration;if(observingAgent)return observingAgent;
 observingAgent=promise.then(async run=>{if(!run||generation!==viewGeneration||logoutInProgress)return;lastDraftId=run.steps.find(step=>step.draft)?.draft?.id||null;$('answer').textContent=run.reply;renderSources(run.sources);lastAnswerAt=Date.now();$('confirm-draft').hidden=!lastDraftId;lastAgentRefresh=0;await refreshAgentHistory();await refresh(true);return run;}).catch(error=>{if(generation===viewGeneration)assistantError=error.message;throw error;}).finally(()=>{if(generation!==viewGeneration)return;observingAgent=null;currentAgentRun=agentClient.record?.id||null;$('agent-stop').hidden=!agentClient.record;renderAssistantFeedback();});return observingAgent;
}
function resumeAgent(){if(agentClient.record&&!observingAgent&&state?.session?.actor){assistantError='';trackAgent(agentClient.resume(state.session.actor)).catch(()=>{});}}
/* 整理助手输入并交给 Agent 客户端，执行过程和结果由相应视图呈现。 */ async function ask(text){
 if(!state?.session?.actor)throw new Error('请等待连接恢复后再发送。');assistantError='';agentWait='';return trackAgent(agentClient.submit(text.trim(),state.session.actor,text==='确认'?lastDraftId:null));
}
const visionDialog=$('vision-dialog'), visionQuestion=$('vision-question'), visionStatus=$('vision-status');
const visionPath='/api/vision/captures';
let visionCapture=null,visionIssue='';
/* 当前登录、设备、摄像头和隐私状态决定能否开启镜前视觉。 */ function visionBlockReason(){
 if(state?.settings?.privacy)return '镜面正在隐藏内容，请关闭隐私模式后拍摄。';
 if(!platformOnline||!liveDeviceOnline())return '镜子暂未连接，连接恢复后可以拍摄。';
 const device=liveDevice()?.state;
 if(device?.displayMode==='sleep')return '镜面正在待机，请唤醒后拍摄。';
 return device?.camera?.available===true?'':'镜前摄像头暂不可用，请检查镜子的设备连接。';
}
function renderVisionActions(){
 if(!visionDialog.open)return;
 const privacy=state?.settings?.privacy===true;
 if(privacy){
  if(visionCapture)discardVisionCapture();
  visionQuestion.value='';
  visionIssue='';
 }
 const phase=visionCapture?.phase, canAsk=phase==='ready';
 const captureButton=$('vision-capture');
 const blocked=visionBlockReason();
 captureButton.disabled=Boolean(blocked)||phase==='pending'||phase==='answering';
 captureButton.textContent=phase==='pending'?'正在拍摄…':phase==='answering'?'等待回答…':phase||visionIssue?'重拍':'在镜前拍一张';
 captureButton.classList.toggle('primary',!canAsk);
 $('vision-question-label').hidden=!canAsk;
 visionQuestion.disabled=!canAsk;
 $('vision-send').hidden=!canAsk;
 $('vision-send').disabled=privacy||!canAsk||!platformOnline||!visionQuestion.value.trim();
 if(!phase&&visionStatus.textContent!==(visionIssue||blocked))visionStatus.textContent=visionIssue||blocked;
}
function clearVisionFrame(){
 $('vision-frame').querySelector('img')?.remove();
 $('vision-frame').hidden=true;
 $('vision-captured-at').textContent='';
}
function deleteVisionCapture(id){
 if(!id)return Promise.resolve();
 return fetch(`${visionPath}/${encodeURIComponent(id)}`,{method:'DELETE',keepalive:true,signal:AbortSignal.timeout(3000)}).catch(()=>{});
}
/* 取消本地显示和远端临时捕获，释放上一张预览，避免被下一轮使用。 */ function discardVisionCapture(){
 const current=visionCapture;
 visionCapture=null;
 current?.controller.abort();
 clearTimeout(current?.expiryTimer);
 clearVisionFrame();
 $('vision-answer').hidden=true;
 $('vision-reply').textContent='';
 return deleteVisionCapture(current?.id);
}
function closeVision(){
 if(visionDialog.open)visionDialog.close();
 discardVisionCapture();
 visionIssue='';
 visionQuestion.value='';
 visionStatus.textContent='';
}
const currentVision=capture=>visionDialog.open&&visionCapture===capture;
const visionWait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const visionClock=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
function visionFailure(capture,message){
 if(!currentVision(capture))return;
 discardVisionCapture();
 visionIssue=message;
 renderVisionActions();
 $('vision-capture').focus();
}
$('open-vision').onclick=()=>{
 if(visionDialog.open)return;
 visionDialog.showModal();
 renderVisionActions();
};
$('vision-close').onclick=closeVision;
visionDialog.addEventListener('cancel',event=>{event.preventDefault();closeVision();});
visionDialog.addEventListener('close',()=>{if(!visionDialog.open)closeVision();});
window.addEventListener('pagehide',closeVision);
visionQuestion.addEventListener('input',renderVisionActions);
$('vision-capture').onclick=async()=>{
 if(visionBlockReason()||['pending','answering'].includes(visionCapture?.phase))return;
 const discarded=discardVisionCapture();
 const capture={phase:'pending',controller:new AbortController()};
 visionCapture=capture;
 visionIssue='';
 visionStatus.textContent='正在等镜面显示拍摄提示，请把要问的物品放到镜前。';
 renderVisionActions();
 try{
  await discarded;
  if(!currentVision(capture))return;
  // The request ID is also the capture ID, even if the creation response is dropped.
  capture.id=crypto.randomUUID?.()||Array.from(crypto.getRandomValues(new Uint8Array(16)),byte=>byte.toString(16).padStart(2,'0')).join('');
  capture.path=`${visionPath}/${encodeURIComponent(capture.id)}`;
  const started=await api(visionPath,'POST',{requestId:capture.id});
  capture.id=started.id;
  capture.path=`${visionPath}/${encodeURIComponent(capture.id)}`;
  if(!currentVision(capture)){deleteVisionCapture(capture.id);return;}
  const deadline=performance.now()+25_000;
  while(currentVision(capture)&&performance.now()<deadline){
   const result=await api(capture.path,'GET',undefined,{signal:capture.controller.signal});
   if(!currentVision(capture))return;
   if(result.state==='ready'&&result.image?.startsWith('data:image/jpeg;base64,')){
    const photo=node('img');photo.alt='镜前摄像头刚拍下的照片';photo.src=result.image;
    await photo.decode();
    if(!currentVision(capture))return;
    const untilExpiry=result.expiresAt-Date.now();
    if(Number.isFinite(untilExpiry)&&untilExpiry<=0){visionFailure(capture,'照片预览已过期，请重拍。');return;}
    capture.phase='ready';
    if(Number.isFinite(untilExpiry))capture.expiryTimer=setTimeout(()=>visionFailure(capture,'照片预览已过期，请重拍。'),untilExpiry);
    $('vision-frame').prepend(photo);
    $('vision-frame').hidden=false;
    $('vision-captured-at').textContent=Number.isFinite(result.capturedAt)?`镜前摄像头 · ${visionClock.format(result.capturedAt)}`:'镜前摄像头';
    visionStatus.textContent='确认画面合适后再发送，可以先重拍。';
    renderVisionActions();
    visionQuestion.focus();
    return;
   }
   if(result.state!=='pending'){visionFailure(capture,result.error||'本次拍摄未完成，请重拍。');return;}
   await visionWait(600);
  }
  visionFailure(capture,'镜面没有按时返回照片，请重拍。');
 }catch(error){
  if(!currentVision(capture)){deleteVisionCapture(capture.id);return;}
  visionFailure(capture,error.status?error.message:'没有收到可预览的照片，请检查镜子连接后重拍。');
 }
};
$('vision-form').onsubmit=async event=>{
 event.preventDefault();
 if(state?.settings?.privacy){renderVisionActions();return;}
 const capture=visionCapture,question=visionQuestion.value.trim();
 if(capture?.phase!=='ready'||!question||!platformOnline)return;
 capture.phase='answering';
 clearTimeout(capture.expiryTimer);
 clearVisionFrame();
 visionStatus.textContent='正在请 DeepSeek 查看这张照片…';
 renderVisionActions();
 const signal=capture.controller.signal;
 const deadline=performance.now()+45_000;
 try{
  let result;
  try{result=await api(`${capture.path}/ask`,'POST',{question},{signal,timeout:40_000});}
  catch(error){
   if(error.status||!currentVision(capture))throw error;
   // A dropped response may have arrived at the model. Read its result without submitting again.
   for(let retry=0;retry<3&&currentVision(capture);retry++){
    await visionWait(700);
    const remaining=Math.floor(deadline-performance.now());
    if(remaining<=0)break;
    const saved=await api(capture.path,'GET',undefined,{signal,timeout:Math.min(remaining,3500)});
    if(saved.state==='answered'){result=saved;break;}
    if(saved.state!=='answering')break;
   }
   if(!result)throw error;
  }
  if(!currentVision(capture))return;
  capture.phase='answered';
  visionStatus.textContent=Number.isFinite(result.capturedAt)?`根据 ${visionClock.format(result.capturedAt)} 拍下的照片回答。`:'根据本次拍下的照片回答。';
  $('vision-reply').textContent=result.reply;
  $('vision-answer').hidden=false;
  renderVisionActions();
  $('vision-answer-title').focus();
 }catch(error){visionFailure(capture,error.status?error.message:'这次未收到模型回答，可以重拍后再问。');}
};
$('agent-stop').onclick=()=>busy($('agent-stop'),async()=>{const run=await agentClient.cancel();notice(run&&['succeeded','failed','interrupted'].includes(run.status)?'这次处理已经结束，请查看结果。':'已请求停止后续步骤；已发出的动作仍以设备回执为准。');}).catch(()=>{});
try{$('utterance').value=browserStorage?.getItem(textDraftKey)||'';}catch{}
$('utterance').addEventListener('input',()=>{try{browserStorage?.setItem(textDraftKey,$('utterance').value.slice(0,300));}catch{}});
$('startup-retry').onclick=()=>refresh(true);
$('open-assistant').onclick=()=>{document.querySelector('[data-tab="today"]').click();document.querySelector('.assistant').scrollIntoView({block:'start',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});$('utterance').focus({preventScroll:true});};
$('logout-device').onclick=()=>busy($('logout-device'),async()=>{
 logoutInProgress=true;viewGeneration++;soundControls?.reset();closeVision();observingAgent=null;try{if(agentClient.record)await agentClient.cancel();await api('/api/logout','POST',{});stopLiveDevice();liveAge();agentClient.forget();stopDictation();observingAgent=null;currentAgentRun=null;assistantError='';agentWait='';state=null;platformOnline=false;settingsDirty=false;previewData=null;lastDraftId=null;lastAnswerAt=0;lastAgentHistoryKey='';
 try{browserStorage?.removeItem(textDraftKey);}catch{}window.dispatchEvent(new Event('campus:logout'));$('utterance').value='';$('answer').textContent='';$('voice-transcript').textContent='';$('agent-progress').replaceChildren();$('agent-run-list').replaceChildren();$('remote-frame').src='about:blank';remoteLoaded=false;
 for(const dialog of document.querySelectorAll('dialog[open]'))dialog.close();$('workspace').hidden=true;$('login').hidden=false;$('connection').textContent='尚未配对';$('connection').dataset.state='offline';$('login-form').elements.pin.value='';notice('已退出此设备。');}finally{logoutInProgress=false;resumeAgent();}
}).catch(()=>{});
const Recognition=window.SpeechRecognition||window.webkitSpeechRecognition;
if(Recognition&&window.isSecureContext){const mic=$('phone-mic'),recognition=new Recognition();let dictating=false,finalText='';recognition.lang='zh-CN';recognition.interimResults=true;recognition.continuous=false;stopDictation=()=>{try{recognition.abort();}catch{}};mic.hidden=false;mic.onclick=()=>{if(dictating){recognition.stop();return;}if(assistantPending)return notice('上一句话仍在处理。');finalText='';recognition.start();};recognition.onstart=()=>{dictating=true;mic.textContent='说完了';mic.setAttribute('aria-pressed','true');$('phone-mic-status').textContent='正在听，请说话…';};recognition.onresult=e=>{let partial='';for(let i=e.resultIndex;i<e.results.length;i++){const words=e.results[i][0].transcript;if(e.results[i].isFinal)finalText+=words;else partial+=words;}$('utterance').value=(finalText+partial).slice(0,300);$('utterance').dispatchEvent(new Event('input'));};recognition.onerror=e=>{$('phone-mic-status').textContent=e.error==='not-allowed'?'请允许浏览器使用麦克风，或直接输入。':'语音识别未完成，可以直接输入。';};recognition.onend=()=>{dictating=false;mic.textContent='语音';mic.setAttribute('aria-pressed','false');if(finalText.trim()){$('phone-mic-status').textContent='已转成文字，确认后点发送。';}else if($('phone-mic-status').textContent==='正在听，请说话…')$('phone-mic-status').textContent='没有听清，请靠近一些重试。';};}
bindAssistantShortcuts($('assistant-shortcuts'),$('utterance'));
$('assistant-form').onsubmit=async e=>{e.preventDefault();await busy(e.submitter,async()=>{await ask(e.target.elements.text.value);}).catch(()=>{});};$('confirm-draft').onclick=()=>busy($('confirm-draft'),()=>ask('确认')).catch(()=>{});
$('calibrate-empty').onclick=()=>busy($('calibrate-empty'),async()=>{if(confirm('请移走托盘上的所有东西，并保持托盘稳定。现在校准空托盘？'))await sendCommand('calibrate_card',{step:'empty'});}).catch(()=>{});
$('calibrate-card').onclick=()=>busy($('calibrate-card'),async()=>{if(confirm('请只放上校园卡，并保持托盘稳定。现在记录校园卡读数？'))await sendCommand('calibrate_card',{step:'card'});}).catch(()=>{});
for(const b of document.querySelectorAll('[data-command]'))b.onclick=()=>busy(b,()=>sendCommand('set_display_mode',{mode:b.dataset.command})).catch(()=>{});
for(const b of document.querySelectorAll('[data-tab]'))b.onclick=()=>{const selected=b.dataset.tab;for(const e of document.querySelectorAll('.tabs [data-tab]')){if(e.dataset.tab===selected)e.setAttribute('aria-current','page');else e.removeAttribute('aria-current');}for(const page of document.querySelectorAll('.page'))page.hidden=page.id!==selected;window.scrollTo({top:0,behavior:'instant'});if(selected==='remote')startRemote();if(selected==='messages')refreshInbox().catch(e=>notice(e.message));};
for(const b of document.querySelectorAll('[data-open]'))b.onclick=()=>openEditor(b.dataset.open);
$('close-editor').onclick=()=>$('editor').close();$('close-preview').onclick=()=>$('preview').close();$('refresh').onclick=()=>refresh();$('task-filter').onchange=()=>render();
function renderSources(sources){const el=$('answer-sources');el.replaceChildren();for(const [i,s] of (sources||[]).entries()){try{const u=new URL(s.url,location.origin);if(!['https:','http:'].includes(u.protocol))continue;const a=node('a',`[${i+1}] ${s.title||u.hostname}`);a.href=u.href;a.target='_blank';a.rel='noopener noreferrer';el.append(a);}catch{}}}
let remoteLoaded=false,remoteBusy=false,lastRemoteResult=null;
function remoteResult(text){lastRemoteResult={text,at:Date.now()};$('remote-result').textContent=text;$('touch-result').textContent=text;}
/* 按设备在线和操作状态控制遥控按钮，镜面画面通过独立预览呈现。 */ function renderRemote(){const online=platformOnline&&liveDeviceOnline(),display=liveDevice()?.state?.display;for(const b of document.querySelectorAll('[data-interaction],[data-command]'))b.disabled=remoteBusy||!online;if(!remoteBusy)$('remote-result').textContent=online&&lastRemoteResult&&Date.now()-lastRemoteResult.at<15000?lastRemoteResult.text:online?(Date.now()-(display?.seenAt||0)<15000?'镜面已连接，可以操作。':'设备在线，等待镜面显示服务。'):'镜子离线，请先连接树莓派。';if(!remoteBusy)$('touch-result').textContent=$('remote-result').textContent;if(remoteLoaded)scaleRemote();}
function startRemote(){if(!remoteLoaded){$('remote-frame').src='/mirror?remotePreview=1';remoteLoaded=true;}scaleRemote();}
function scaleRemote(){const box=$('remote-screen'),frame=$('remote-frame'),stage=$('remote-stage'),d=state?.view?.device?.display;const w=d?.width||1280,h=d?.height||720;box.style.aspectRatio=`${w} / ${h}`;box.style.width=document.body.classList.contains('touch-mode')?Math.max(120,Math.min(stage.clientWidth-32,(stage.clientHeight-96)*w/h))+'px':'';frame.style.width=w+'px';frame.style.height=h+'px';frame.style.transform=`scale(${box.clientWidth/w})`;}
let touchScroll=0,nativeTouch=false;
function leaveTouch(){if(!document.body.classList.contains('touch-mode'))return;document.body.classList.remove('touch-mode');nativeTouch=false;try{screen.orientation?.unlock?.();}catch{}scaleRemote();window.scrollTo(0,touchScroll);$('enter-touch').focus();}
$('enter-touch').onclick=()=>{startRemote();touchScroll=scrollY;document.body.classList.add('touch-mode');$('touch-result').textContent=state?.view?.deviceFresh?'点按操作镜面 · 滑动滚动列表':'镜子离线，请先连接树莓派。';scaleRemote();$('exit-touch').focus();const stage=$('remote-stage');if(stage.requestFullscreen)stage.requestFullscreen().then(()=>{scaleRemote();try{screen.orientation?.lock?.('landscape').catch(()=>{});}catch{}}).catch(()=>{scaleRemote();});};
$('exit-touch').onclick=()=>{leaveTouch();if(document.fullscreenElement)document.exitFullscreen().catch(()=>{});};
document.addEventListener('fullscreenchange',()=>{if(document.fullscreenElement){nativeTouch=true;scaleRemote();}else if(nativeTouch)leaveTouch();});
document.addEventListener('keydown',e=>{if(e.key==='Escape')leaveTouch();});
window.addEventListener('resize',scaleRemote);

new ResizeObserver(()=>{if(remoteLoaded)scaleRemote();}).observe($('remote-screen'));
/* 将触控预览区域上的操作映射到实体镜面，并等待实际设备结果。 */ async function remoteInput(params){if(remoteBusy)return;remoteBusy=true;renderRemote();$('remote-result').textContent='正在等待镜面执行…';$('touch-result').textContent='正在等待镜面执行…';pad.classList.add('touch-busy');try{const requestId=crypto.randomUUID?.()||Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');const c=await api('/api/commands','POST',{action:'mirror_interaction',params,requestId});for(let n=0;n<40;n++){await new Promise(r=>setTimeout(r,500));const receipt=await api(`/api/commands/${c.id}`);if(receipt.state==='pending')continue;remoteResult(receipt.result?.reply||'镜面操作未完成。');return;}remoteResult('镜面尚未确认，请检查显示服务。');}catch(e){remoteResult(e.message);}finally{remoteBusy=false;pad.classList.remove('touch-busy');for(const b of document.querySelectorAll('[data-interaction]'))b.disabled=!state?.view?.deviceFresh;}}
for(const b of document.querySelectorAll('[data-interaction]'))b.onclick=()=>remoteInput({operation:b.dataset.interaction});
let pointerStart=null;const pad=$('remote-pad');pad.onpointerdown=e=>{if(remoteBusy)return;const r=pad.getBoundingClientRect();pad.style.setProperty('--tap-x',((e.clientX-r.left)/r.width*100)+'%');pad.style.setProperty('--tap-y',((e.clientY-r.top)/r.height*100)+'%');pad.classList.remove('tap-feedback');void pad.offsetWidth;pad.classList.add('tap-feedback');pointerStart={id:e.pointerId,x:(e.clientX-r.left)/r.width,y:(e.clientY-r.top)/r.height,clientY:e.clientY};pad.setPointerCapture(e.pointerId);};pad.onpointerup=e=>{if(!pointerStart||pointerStart.id!==e.pointerId)return;const s=pointerStart;pointerStart=null;const d=s.clientY-e.clientY;if(Math.abs(d)>20)remoteInput({operation:'scroll',x:s.x,y:s.y,delta:Math.max(-1,Math.min(1,d/pad.clientHeight))});else remoteInput({operation:'click',x:s.x,y:s.y});};pad.onpointercancel=()=>pointerStart=null;
let inboxRows=[],inboxRevision=0;
const deletingInboxRows=new Set();
/* 先让用户确认，再按消息编号单条删除。用代次与版本保护前端列表不被旧请求还原。 */
async function deleteInboxMessage(message){
  if(deletingInboxRows.has(message.id)||!confirm('删除小镜里的这条消息？同步后会从镜面消失。'))return;
  const generation=viewGeneration;
  deletingInboxRows.add(message.id);
  try{
    await api('/api/inbox/delete','POST',{id:message.id});
    if(generation!==viewGeneration||logoutInProgress)return;
    inboxRevision++;
    renderInbox(inboxRows.filter(row=>row.id!==message.id));
    notice('已删除消息。');
    await Promise.allSettled([refreshInbox(),refresh(true)]);
  }finally{
    deletingInboxRows.delete(message.id);
    const current=[...$('inbox-list').querySelectorAll('[data-message-id]')].find(row=>row.dataset.messageId===message.id);
    const remove=current?.querySelector('.inbox-delete');
    if(remove)remove.disabled=false;
  }
}
/* 渲染消息摘要、原文、已读和删除入口，当前清单为空时显示相应提示。 */
function renderInbox(messages){
  inboxRows=messages;
  const list=$('inbox-list');
  const opened=new Set([...list.querySelectorAll('[data-message-id]')].filter(row=>row.querySelector('.message-original')?.open).map(row=>row.dataset.messageId));
  list.replaceChildren();
  if(!messages.length)empty(list,'还没有新消息。配对「安卓手机伴侣」并开启通知使用权后，新通知会显示在这里。');
  for(const m of messages){
    const row=node('article',undefined,'row'+(m.read?' done':''));
    const main=node('div',undefined,'row-main');
    row.dataset.messageId=m.id;
    main.append(node('small',`${({'com.tencent.mm':'微信','com.tencent.mobileqq':'QQ'}[m.app]||m.app)} · ${m.title} · ${stamp(m.at)}`),node('h3',m.brief?.text||m.text||'收到一条消息'));
    if(m.brief?.text){
      const original=node('details',undefined,'message-original');
      original.open=opened.has(m.id);
      original.append(node('summary','查看原文'),node('p',m.text,'message-content'));
      main.append(original);
    }
    row.append(main);
    window.dispatchEvent(new CustomEvent('campus:inbox-row',{detail:{row,message:m}}));
    if(!m.read)row.append(button('已读',async()=>{await api('/api/inbox/read','POST',{id:m.id});await refreshInbox();await refresh(true);}));
    const remove=button('删除',()=>deleteInboxMessage(m),'danger inbox-delete');
    remove.setAttribute('aria-label',m.title?`删除消息：${m.title}`:'删除这条消息');
    remove.disabled=deletingInboxRows.has(m.id);
    row.append(remove);
    list.append(row);
  }
  window.dispatchEvent(new CustomEvent('campus:inbox-rendered',{detail:{messages}}));
}

async function refreshInbox(){
  const revision=++inboxRevision,generation=viewGeneration;
  const response=await api('/api/inbox');
  if(revision===inboxRevision&&generation===viewGeneration&&!logoutInProgress)renderInbox(response.messages);
}
window.addEventListener('campus:logout',()=>{inboxRevision++;inboxRows=[];deletingInboxRows.clear();});
$('refresh-inbox').onclick=()=>refreshInbox().catch(e=>notice(e.message));
$('message-form').onsubmit=e=>{e.preventDefault();busy(e.submitter,async()=>{await api('/api/inbox','POST',formData(e.target));e.target.reset();await refreshInbox();await refresh(true);notice('消息已保存并发送到镜面。');}).catch(()=>{});};
setInterval(()=>{if(state&&!document.hidden&&!$('messages').hidden)refreshInbox().catch(()=>{});},5000);

window.addEventListener('online',()=>refresh(true));window.addEventListener('focus',()=>refresh(true));
await refresh(true);setInterval(()=>{if(!document.hidden)refresh(true);},5000);
setInterval(()=>{if(state&&!document.hidden)liveAge();},1000);

$('pulse-actuator').onclick=()=>pulseActuator().catch(()=>{});

setupExperience({api,node,button,notice,ask,refresh,getState:()=>state,openTask:task=>{openEditor('task');const f=$('editor-form');f.elements.title.value=task.title;f.elements.due.value=task.due||'';f.elements.notes&&(f.elements.notes.value=task.notes);}});

soundControls=new SoundControls({api,device:()=>state?.devices?.find(d=>d.id===state.settings.deviceId),online:()=>platformOnline&&!logoutInProgress&&liveDeviceOnline(),refresh:()=>refresh(true),session:()=>viewGeneration,reserveTrace:source=>source==='remote'?reserveRemoteTrace():()=>true});

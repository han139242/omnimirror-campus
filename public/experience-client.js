// Daily controls live beside the existing pages; no second application or router.
/* 把实际配对、在线、通知权限和课前提醒设置转换成页面文案。 */ export function messageStatusLabels(phone,settings,{waiting=false}={}){
 const online=phone?.paired===true&&phone.online===true&&!!phone.state;
 let connection=waiting?'正在确认':'暂无法确认';
 if(online)connection='已连接';
 else if(phone?.paired===false)connection='未配对';
 else if(phone?.paired===true)connection=phone.state?'离线':'等待手机上线';
 const access=online&&typeof phone.state.notificationsEnabled==='boolean'?
  (phone.state.notificationsEnabled?'读取权限已开':'读取权限未开'):phone?.paired===false?'待配对':'暂无法确认';
 let reminder=settings?'未开启':'暂无法确认';
 if(settings?.phoneDepartureEnabled===true){
  if(settings.departureEnabled===false)reminder='暂停 · 出门检查未开启';
  else if(settings.privacy)reminder='暂停 · 隐私模式';
  else if(!phone)reminder='已开启 · 手机状态待确认';
  else if(!phone.paired)reminder='已开启 · 待配对';
  else if(!online)reminder='已开启 · 等待手机上线';
  else reminder='已开启 · 发送权限请在手机确认';
 }
 return {online,connection,access,reminder};
}
/* 为校园计划补充出门简报、手机伴侣、消息摘要和跨端继续对话。 */
export function setupExperience({api:request,node,button,notice,ask,refresh,getState,openTask}){
 let epoch=0,loading=false,revision='',data=null,noteId=null;
 let phoneStatusAt=null,phoneStatusFailed=false;
 async function api(...args){const generation=epoch;if(document.getElementById('workspace').hidden)throw Error('请先配对。');const result=await request(...args);if(generation!==epoch||document.getElementById('workspace').hidden)throw Error('已退出，旧结果已收起。');return result;}
 const el=id=>document.getElementById(id),make=(tag,value,cls)=>node(tag,value,cls);
 const section=(title,parent)=>{const d=make('details',undefined,'experience-section');d.append(make('summary',title));parent.append(d);return d;};
 const preferences=section('生活记忆与个人资料',el('settings-tools')??el('settings'));
 preferences.append(make('p','只保存你明确填写的偏好。可以修改或删除；通知正文不会自动加入记忆。','muted'));
 const memoryList=make('div');memoryList.id='experience-memory-list';preferences.append(memoryList);
 const mf=make('form',undefined,'form-grid');mf.innerHTML='<label>记忆名称<input name="key" maxlength="40" required placeholder="例如：常用教学楼"></label><label>内容<input name="value" maxlength="240" required placeholder="例如：南教楼"></label><button type="submit">保存生活记忆</button>';preferences.append(mf);
 mf.onsubmit=async e=>{e.preventDefault();const submit=e.submitter;submit.disabled=true;try{await api('/api/memory','POST',Object.fromEntries(new FormData(mf)));mf.reset();await load(true);notice('生活记忆已保存。');}catch(e){notice(e.message);}finally{submit.disabled=false;}};
 preferences.append(make('h3','我的资料'),make('p','保存实验要求、课程通知等文字。支持TXT、Markdown；图片先提取文字，核对后保存。只有你主动问资料时才检索。','muted'));
 const nf=make('form',undefined,'form-grid');nf.innerHTML='<label>资料名称<input name="title" maxlength="80" required></label><label>导入文字文件<input name="file" type="file" accept=".txt,.md,text/plain,text/markdown"></label><label>内容<textarea name="content" rows="6" maxlength="18000" required></textarea></label><button type="submit">保存资料</button>';preferences.append(nf);
 nf.elements.file.onchange=async()=>{try{const f=nf.elements.file.files[0];if(!f)return;if(f.size>100000)throw Error('请选择100KB以内的文字文件。');nf.elements.content.value=(await f.text()).slice(0,18000);nf.elements.title.value||=f.name.slice(0,80);}catch(e){notice(e.message);}};
 const imageLabel=make('label','从通知截图提取文字'),imageInput=make('input');imageInput.type='file';imageInput.accept='image/png,image/jpeg,image/webp';imageLabel.append(imageInput);nf.before(imageLabel);
 imageInput.onchange=async()=>{const f=imageInput.files[0];if(!f)return;const generation=epoch;imageInput.disabled=true;try{if(f.size>4*1024*1024)throw Error('图片应小于4MB。');notice('正在提取文字，完成后请核对再保存。');const image=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=reject;reader.readAsDataURL(f);});if(generation!==epoch)return;const out=await api('/api/notes/image-preview','POST',{image});noteId=null;nf.elements.title.value=out.title;nf.elements.content.value=out.content;notice('文字已提取，尚未保存。'+(out.uncertain.length?'请核对：'+out.uncertain.join('；'):'请核对日期和原文后保存。'));}catch(e){notice(e.message);}finally{imageInput.disabled=false;imageInput.value='';}};
 nf.onsubmit=async e=>{e.preventDefault();e.submitter.disabled=true;try{await api('/api/notes'+(noteId?'/'+encodeURIComponent(noteId):''),noteId?'PUT':'POST',{title:nf.elements.title.value,content:nf.elements.content.value});nf.reset();noteId=null;await load(true);notice('资料已保存。可以问“查我的资料，实验报告有什么要求”。');}catch(e){notice(e.message);}finally{e.submitter.disabled=false;}};
 const notesList=make('div');notesList.id='experience-note-list';preferences.append(notesList);
 preferences.append(button('清空当前对话',async()=>{if(!confirm('清空此设备的对话上下文？生活记忆、课表和任务会保留。'))return;await api('/api/conversation/clear','POST',{});notice('当前对话已清空。');}));
 const focus=section('找一段不冲突的学习时间',el('today'));
 const ff=make('form',undefined,'form-grid');ff.innerHTML='<label>学习事项<input name="title" maxlength="60" required placeholder="例如：写实验报告"></label><label>日期<input name="day" type="date" required></label><label>需要多久 / 分钟<input name="minutes" type="number" min="10" max="180" value="60" required></label><button type="submit">查找空档</button>';focus.append(ff);const result=make('div');focus.append(result);
 ff.onsubmit=async e=>{e.preventDefault();e.submitter.disabled=true;try{const v=Object.fromEntries(new FormData(ff));v.minutes=Number(v.minutes);const p=await api('/api/focus/preview','POST',v);result.replaceChildren(make('p',p.reply),button('确认保存',async()=>{await api('/api/assistant','POST',{text:'确认',draftId:p.draft.id,requestId:crypto.randomUUID()});result.replaceChildren(make('p','已保存，今日安排会同步显示。'));await refresh(true);}),button('接着在镜子上说',handoff));}catch(e){result.replaceChildren(make('p',e.message,'error'));}finally{e.submitter.disabled=false;}};
 const transfer=button('接着在镜子上说',handoff);transfer.id='experience-handoff';el('assistant-form').after(transfer);
 /* 把当前交互交给实体镜面继续，用户可以在镜前开口接着说。 */ async function handoff(){const d=await api('/api/handoff','POST',{});notice(d.reply);}
 const departure=make('article',undefined,'departure-brief');departure.id='departure-brief';departure.hidden=true;el('today').prepend(departure);
 const inbox=el('inbox-list'),digestPanel=make('section',undefined,'inbox-digest');
 digestPanel.hidden=true;
 digestPanel.setAttribute('aria-labelledby','inbox-digest-heading');
 inbox.before(digestPanel);
 const openOriginals=new Set();
 let inboxMessages=new Map(),digestKey='';
 const appLabel=app=>({'com.tencent.mm':'微信','com.tencent.mobileqq':'QQ'}[app]||'手机通知');
 const priorMessageUpdates=message=>Array.isArray(message.recentUpdates)?message.recentUpdates.filter(update=>update?.text||update?.title):[];
 const messageTime=new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false,timeZone:'Asia/Shanghai'});
 function showOriginal(id){
  const row=[...inbox.querySelectorAll('[data-message-id]')].find(row=>row.dataset.messageId===id);
  if(!row)return;
  const original=row.querySelector('.message-original');
  if(original){original.open=true;openOriginals.add(id);}
  row.tabIndex=-1;
  row.focus({preventScroll:true});
  row.scrollIntoView({block:'nearest'});
 }
 /* 根据当前收件箱来源显示合并摘要，并允许定位原来的通知。 */ function renderDigest(){
  const digest=data?.notificationDigest,source=digest?.events;
  const hidden=getState()?.settings?.privacy||data?.notificationSummary?.enabled===false;
  const events=(!hidden&&Array.isArray(source)?source:[]).filter(event=>
   event?.text&&Array.isArray(event.sourceIds)&&event.sourceIds.length&&
   event.sourceIds.every(id=>{const message=inboxMessages.get(id);return message&&!message.read&&message.expires>Date.now()&&message.at<=digest.at;}));
  const key=JSON.stringify(events);
  if(key===digestKey)return;
  digestKey=key;
  digestPanel.hidden=!events.length;
  if(!events.length){digestPanel.replaceChildren();return;}
  const heading=make('h3','最近消息概述');
  heading.id='inbox-digest-heading';
  digestPanel.replaceChildren(heading);
  for(const event of events){
   const card=make('article',undefined,'inbox-digest-event');
   card.append(make('h4',event.text));
   if(event.action)card.append(make('p',event.action,'inbox-digest-action'));
   const originals=make('details',undefined,'inbox-digest-sources'),ids=[...new Set(event.sourceIds)];
   const fragments=ids.reduce((count,id)=>count+1+priorMessageUpdates(inboxMessages.get(id)).length,0);
   originals.append(make('summary',fragments>ids.length?`查看 ${fragments} 个原文片段`:`查看 ${ids.length} 条来源通知`));
   const sources=make('ul');
   for(const id of ids){
    const message=inboxMessages.get(id),li=make('li');
    const label=[appLabel(message.app),message.title,Number.isFinite(message.at)?messageTime.format(message.at):''].filter(Boolean).join(' · ');
    const control=make('button',label);
    control.type='button';
    control.onclick=()=>showOriginal(id);
    li.append(control);
    sources.append(li);
   }
   originals.append(sources);
   card.append(originals);
   digestPanel.append(card);
  }
 }
 function addMessageOriginals(row,message){
  const prior=priorMessageUpdates(message);
  const grouped=/^\s*\[\s*\d+\s*条(?:消息)?\s*\]/.test(String(message.text||'').normalize('NFKC'));
  if(!prior.length&&!grouped)return;
  let original=row.querySelector('.message-original');
  if(!original){
   original=make('details',undefined,'message-original');
   original.append(make('summary','查看原文'),make('p',message.text||'通知没有提供正文。','message-content'));
   row.querySelector('.row-main')?.append(original);
  }
  original.open=original.open||openOriginals.has(message.id);
  if(prior.length)original.querySelector('summary').textContent=`查看原文 · 已收录 ${prior.length+1} 个片段`;
  original.addEventListener('toggle',()=>{if(original.open)openOriginals.add(message.id);else openOriginals.delete(message.id);});
  if(grouped)original.append(make('small','合并通知只展示手机实际提供的片段。','inbox-original-note'));
  if(prior.length){
   const history=make('section',undefined,'inbox-original-history');
   history.append(make('h4','此前收到的通知片段'));
   for(const update of prior){
    const entry=make('div');
    const label=[update.title,Number.isFinite(update.at)?messageTime.format(update.at):''].filter(Boolean).join(' · ');
    if(label)entry.append(make('small',label,'muted'));
    if(update.text)entry.append(make('p',update.text,'message-content'));
    history.append(entry);
   }
   original.append(history);
  }
 }
 async function render(){if(!data)return;memoryList.replaceChildren();for(const m of data.memories){const r=make('div',undefined,'row'),main=make('div');main.append(make('strong',m.key),make('p',m.value));r.append(main,button('修改',async()=>{const value=prompt('修改“'+m.key+'”',m.value);if(value===null)return;await api('/api/memory/'+encodeURIComponent(m.id),'PUT',{key:m.key,value});await load(true);}),button('删除',async()=>{if(!confirm('删除这条生活记忆？'))return;await api('/api/memory/'+encodeURIComponent(m.id),'DELETE',{});await load(true);}));memoryList.append(r);}if(!data.memories.length)memoryList.append(make('p','还没有保存生活偏好。','muted'));
 notesList.replaceChildren();for(const n of data.notes){const row=make('div',undefined,'row');row.append(make('span',`${n.title} · ${n.characters}字`),button('查看 / 修改',async()=>{const d=await api('/api/notes/'+encodeURIComponent(n.id));noteId=n.id;nf.elements.title.value=d.note.title;nf.elements.content.value=d.note.content;nf.elements.content.focus();}),button('删除',async()=>{if(!confirm('删除这份资料？'))return;await api('/api/notes/'+encodeURIComponent(n.id),'DELETE',{});if(noteId===n.id){noteId=null;nf.reset();}await load(true);}));notesList.append(row);}
 const brief=data.departure;departure.hidden=!brief;if(brief){departure.replaceChildren(make('strong','出门前看一眼'),make('p',brief.text),button('知道了',async()=>{await api('/api/departure/dismiss','POST',{id:brief.id});await load(true);}));}}
 /* 加载云端扩展状态，并复用尚未过期的结果，减少频繁翻页时的重复请求。 */ async function load(force=false){
  if(loading||el('workspace').hidden)return;
  loading=true;
  const token=epoch;
  try{
   const next=await api('/api/experience');
   if(token!==epoch||el('workspace').hidden)return;
   phoneStatusAt=Date.now();
   phoneStatusFailed=false;
   const key=JSON.stringify(next);
   data=next;
   renderPhoneStatus();
   renderDigest();
   if(force||key!==revision){revision=key;await render();}
  }catch{
   if(token===epoch){phoneStatusFailed=true;renderPhoneStatus();}
  }finally{loading=false;}
 }
 // Added when an inbox row is built; never parse a notification into an automatic action.
 window.addEventListener('campus:inbox-row',e=>{const {row,message}=e.detail;addMessageOriginals(row,message);row.append(button('转成待办',async()=>{const d=await api('/api/inbox/task-preview','POST',{id:message.id});openTask(d.task);notice('请核对事项并填写截止时间，保存前不会创建待办。');}),button('留给镜子',async()=>{await api('/api/handoff/message','POST',{id:message.id});notice('已把这条通知放回镜面的未读列表。');}));});
 window.addEventListener('campus:inbox-rendered',e=>{
  inboxMessages=new Map(e.detail.messages.map(message=>[message.id,message]));
  for(const id of openOriginals)if(!inboxMessages.has(id))openOriginals.delete(id);
  renderDigest();
  if(!el('messages').hidden)load();
 });
 window.addEventListener('campus:refresh',()=>{renderDigest();renderPhoneStatus();load();});window.addEventListener('campus:logout',()=>{epoch++;data=null;revision='';inboxMessages.clear();openOriginals.clear();renderDigest();memoryList.replaceChildren();notesList.replaceChildren();departure.replaceChildren();departure.hidden=true;nf.reset();mf.reset();ff.reset();result.replaceChildren();});
 const messageTools=el('messages-tools')??el('messages');
 const phone=section('安卓手机伴侣',messageTools),phoneState=make('p','尚未连接','muted'),pairConfig=make('textarea');messageTools.prepend(phone);pairConfig.readOnly=true;pairConfig.hidden=true;pairConfig.rows=5;pairConfig.setAttribute('aria-label','手机伴侣连接配置');phone.append(make('p','用小镜手机伴侣配对一次即可。开启通知使用权后可同步所选应用的新通知，找手机和打开微信也在这里操作。','muted'),phoneState);
 const summaryPanel=make('div',undefined,'notification-summary'),summaryBox=make('label',undefined,'check'),summaryToggle=make('input');summaryToggle.type='checkbox';summaryBox.append(summaryToggle,make('span','自动概括手机通知'));summaryPanel.append(summaryBox,make('p','把相关通知归纳成一件事，说明发生了什么、需要做什么，可点回原文。按现有 AI 用量计费。','muted'));phone.after(summaryPanel);
 summaryToggle.onchange=async()=>{const enabled=summaryToggle.checked;summaryToggle.disabled=true;try{await api('/api/inbox/summary-settings','PUT',{enabled});await load(true);notice(enabled?'已开启通知摘要。':'已关闭自动摘要，消息原文照常同步。');}catch(e){summaryToggle.checked=!enabled;notice(e.message);}finally{summaryToggle.disabled=false;}};
 window.addEventListener('campus:refresh',()=>{if(data?.notificationSummary)summaryToggle.checked=data.notificationSummary.enabled;});
 const download=make('a','下载安卓伴侣');download.href='/api/companion/download';download.download='小镜手机伴侣.apk';
 const setupActions=make('div',undefined,'actions companion-setup');
 setupActions.append(download,button('生成伴侣连接',async()=>{if(!confirm('生成新的伴侣连接？已有手机需要用新配置重新配对。'))return;const pair=await api('/api/companion/pair','POST',{});pairConfig.value=JSON.stringify(pair);pairConfig.hidden=false;await load(true);notice('请复制配置到安卓伴侣。连接配置包含专用凭据，只给自己的手机使用。');}),button('复制连接配置',async()=>{if(!pairConfig.value)throw Error('请先生成伴侣连接。');if(navigator.clipboard?.writeText){await navigator.clipboard.writeText(pairConfig.value);notice('已复制，打开手机伴侣后粘贴。');}else{pairConfig.focus();pairConfig.select();notice('已选中连接配置，请长按复制。');}}),button('断开手机伴侣',async()=>{if(!confirm('断开当前手机伴侣？'))return;await api('/api/companion/pair','DELETE',{});pairConfig.value='';pairConfig.hidden=true;await load(true);}));
 phone.append(setupActions,pairConfig);
 const actions=make('div',undefined,'actions');phone.append(actions);
 /* 提交指定手机动作，界面需等真实回执才能显示实际执行结果。 */ async function phoneAction(action,extra={}){const out=await api('/api/companion/commands','POST',{action,...extra,requestId:crypto.randomUUID()});notice('指令已提交，等待手机回执。');for(let i=0;i<17;i++){await new Promise(r=>setTimeout(r,1800));const {command:c}=await api('/api/companion/commands/'+out.command.id);if(c.result){notice(c.result.reply||(c.result.ok?'手机已执行。':'手机未执行。'));return;}if(c.state==='expired')break;}notice('未收到手机回执。请打开手机上的小镜手机伴侣，确认已连接后重试。');}
 actions.append(button('找手机 · 振动提示',()=>phoneAction('find_phone')),button('手机打开微信',()=>phoneAction('open_app',{packageName:'com.tencent.mm'})));
 const phoneIndicators={
  connection:el('message-phone-status'),
  access:el('message-notification-status'),
  reminder:el('message-reminder-status'),
 };
 function renderPhoneStatus({reset=false}={}){
  const signedIn=!reset&&!el('workspace').hidden;
  const canCheck=signedIn&&navigator.onLine!==false&&!phoneStatusFailed;
  const current=canCheck&&phoneStatusAt!==null&&Date.now()-phoneStatusAt<45000?data?.phone:null;
  const labels=messageStatusLabels(current,signedIn?getState()?.settings:null,{waiting:reset||canCheck&&phoneStatusAt===null});
  for(const [name,indicator] of Object.entries(phoneIndicators)){
   if(indicator&&indicator.textContent!==labels[name])indicator.textContent=labels[name];
  }
  const status=labels.online?
   `${current.state.name}在线 · ${current.state.battery===null?'电量未知':'电量'+current.state.battery+'%'} · ${labels.access}${current.state.queueDropped?' · 缓冲溢出'+current.state.queueDropped+'条，请检查连接':''}`:
   labels.connection;
  if(phoneState.textContent!==status)phoneState.textContent=status;
 }
 window.addEventListener('campus:refresh',()=>{
  for(const btn of actions.querySelectorAll('button'))btn.disabled=data?.phone?.online!==true;
 });
 window.addEventListener('campus:logout',()=>{
  noteId=null;pairConfig.value='';pairConfig.hidden=true;
  phoneStatusAt=null;phoneStatusFailed=false;
  renderPhoneStatus({reset:true});
 });
 window.addEventListener('offline',()=>{phoneStatusFailed=true;renderPhoneStatus();});
 window.addEventListener('online',()=>load());
 document.addEventListener('visibilitychange',()=>{if(!document.hidden){renderPhoneStatus();load();}});
 preferences.addEventListener('toggle',()=>{if(preferences.open)load(true);});focus.addEventListener('toggle',()=>{ff.elements.day.value||=new Date(Date.now()+28800000).toISOString().slice(0,10);});setInterval(()=>{if(!document.hidden){renderPhoneStatus();load();}},15000);return {load};
}

/* 镜面的显示逻辑。用设备计划数据渲染时间、课表、安排、提醒和回复，待机时保持镜面观感。 */ (function(){
 const fmt=(t,opts)=>new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',...opts}).format(t);
 const clock=t=>fmt(t,{hour:'2-digit',minute:'2-digit',hour12:false}),date=t=>fmt(t,{month:'numeric',day:'numeric',weekday:'long'});
 const dayKey=t=>new Date(t+28800000).toISOString().slice(0,10);
 const node=(tag,text,cls)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e;};
 const appName=value=>({'com.tencent.mm':'微信','com.tencent.mobileqq':'QQ'}[value]||(/^[a-z0-9_]+(?:\.[a-z0-9_]+){2,}$/i.test(value||'')?'手机消息':value||'手机消息'));
 const priorMessageUpdates=message=>Array.isArray(message.recentUpdates)?message.recentUpdates.filter(update=>update?.text||update?.title):[];
 /* 镜面视图对象管理四角信息区、回复翻页、设备提示和触控反馈。 */ class CampusMirror {
  constructor(root){
   this.interactionResults=new Map();this.interactionIds=new Set();this.heartbeatAt=0;this.root=root;this.view=null;this.lastKey='';this.scrollTick=0;this.answerKey='';this.answerPages=[];this.answerIndex=0;this.answerAdvanceAt=0;this.speechEnabled=false;this.lastSpokenKey='';this.pcSpeechStatus='idle';
   this.clock=node('div','--:--','clock');this.date=node('div','','date');this.topRight=node('section',undefined,'corner top-right');this.bottomLeft=node('section',undefined,'corner bottom-left');this.bottomRight=node('section',undefined,'corner bottom-right');
   const info=node('div',undefined,'information'),tl=node('section',undefined,'corner top-left');this.messageCorner=node('div',undefined,'message-corner');tl.append(this.date,this.clock,this.messageCorner);info.append(tl,this.topRight,this.bottomLeft,this.bottomRight);root.replaceChildren(info);this.tick();this.interval=setInterval(()=>this.tick(),1000);
   this.onResize=()=>{if(this.answerBody?.isConnected){this.paginateAnswer();this.paintAnswer();this.interactions([]);}};window.addEventListener('resize',this.onResize);
   this.onVisibility=()=>this.syncCameraNotice();document.addEventListener?.('visibilitychange',this.onVisibility);
  }
  visibleCameraNotice(now=Date.now()){
   const device=this.view?.device,notice=device?.camera?.notice;
   if(!this.feedback||document.visibilityState!=='visible'||!this.view?.deviceFresh||this.view.settings?.privacy||device?.displayMode!=='awake'||device.camera?.available!==true)return null;
   return typeof notice?.id==='string'&&notice.id&&notice.until>now?notice:null;
  }
  clearCameraNotice(){
   if(this.cameraNoticeFrame)window.cancelAnimationFrame(this.cameraNoticeFrame);
   if(this.cameraNoticeTimer)clearTimeout(this.cameraNoticeTimer);
   this.cameraNoticeFrame=this.cameraNoticeTimer=null;
   this.cameraNotice?.remove();
   this.cameraNotice=null;
  }
  syncCameraNotice(now=Date.now()){
   const notice=this.visibleCameraNotice(now);
   if(!notice){this.clearCameraNotice();return;}
   if(this.cameraNotice?.dataset.noticeId!==notice.id){
    this.clearCameraNotice();
    const banner=node('section',undefined,'camera-notice');
    banner.dataset.noticeId=notice.id;
    banner.setAttribute('role','status');
    banner.append(node('strong','镜前摄像头即将拍摄'),node('p','请确认镜前人员同意入镜'));
    this.root.append(banner);
    this.cameraNotice=banner;
   }
   if(this.cameraNoticeAck===notice.id||this.cameraNoticeFrame||this.cameraNoticeTimer)return;
   const banner=this.cameraNotice;
   const visible=()=>banner.isConnected&&this.visibleCameraNotice()?.id===notice.id&&banner.getClientRects().length>0&&getComputedStyle(banner).visibility==='visible';
   // Wait for a rendered frame, then keep the notice visible before acknowledging it to the edge service.
   this.cameraNoticeFrame=window.requestAnimationFrame(()=>{
    this.cameraNoticeFrame=window.requestAnimationFrame(()=>{
     this.cameraNoticeFrame=null;
     if(!visible())return;
     this.cameraNoticeTimer=setTimeout(()=>{
      this.cameraNoticeTimer=null;
      if(!visible())return;
      this.cameraNoticeAck=notice.id;
      this.feedback({cameraNoticeId:notice.id});
     },1500);
    });
   });
  }
  answerLifetime(text){return Math.min(600000,Math.max(120000,Array.from(String(text||'')).length*1000));}
  latestAnswer(){const v=this.view||{};return (v.answer?.at||0)>(v.device?.lastAnswer?.at||0)?v.answer:v.device?.lastAnswer;}
  repaint(){if(this.view){this.lastKey='';this.update(this.view);}}
  stopSpeech(){this.speechUtterance=null;if('speechSynthesis' in window)window.speechSynthesis.cancel();this.pcSpeechStatus='idle';this.root.dataset.speechStatus='idle';}
  speakAnswer(force=false){
   const a=this.latestAnswer();if(!this.speechEnabled||this.view?.settings?.privacy||!a||a.at<=(this.conversationEndedAt||0)||Date.now()-a.at>=this.answerLifetime(a.text)||!('speechSynthesis' in window))return;
   if(['listening','recognizing','thinking'].includes(this.view?.device?.voice?.status))return;
   const key=JSON.stringify([a.at,a.text]);if(!force&&key===this.lastSpokenKey)return;this.lastSpokenKey=key;this.stopSpeech();
   // A spoken example of the wake phrase must not wake the nearby Pi again.
   const text=String(a.text||'').replace(/[小晓][镜静京][，,\s]*[小晓][镜静京]/g,'唤醒词');const utterance=new SpeechSynthesisUtterance(text);utterance.lang='zh-CN';utterance.rate=1;utterance.volume=.25;
   const voice=window.speechSynthesis.getVoices().find(v=>/^zh[-_]CN$/i.test(v.lang))||window.speechSynthesis.getVoices().find(v=>/^zh/i.test(v.lang));if(voice)utterance.voice=voice;
   this.speechUtterance=utterance;this.pcSpeechStatus='pending';this.root.dataset.speechStatus='pending';utterance.onstart=()=>{if(this.speechUtterance!==utterance)return;if(!this.speechEnabled||this.view?.settings?.privacy||['listening','recognizing','thinking'].includes(this.view?.device?.voice?.status)){this.stopSpeech();this.repaint();return;}this.pcSpeechStatus='speaking';this.root.dataset.speechStatus='speaking';this.repaint();};
   utterance.onend=()=>{if(this.speechUtterance!==utterance)return;this.pcSpeechStatus='idle';this.root.dataset.speechStatus='idle';this.repaint();};
   utterance.onerror=e=>{if(this.speechUtterance!==utterance||['canceled','interrupted'].includes(e.error))return;this.pcSpeechStatus='blocked';this.root.dataset.speechStatus='blocked';this.repaint();};
   try{window.speechSynthesis.speak(utterance);}catch{this.pcSpeechStatus='blocked';this.root.dataset.speechStatus='blocked';}
  }
  speechControl(){
   if(!('speechSynthesis' in window))return null;const button=node('button',this.speechEnabled?'关闭朗读':'开启朗读','speech-button');button.type='button';button.setAttribute('aria-label',this.speechEnabled?'关闭本机语音朗读':'开启本机语音朗读');button.setAttribute('aria-pressed',String(this.speechEnabled));
   button.addEventListener('click',()=>{this.speechEnabled=!this.speechEnabled;this.pcSpeechStatus='idle';if(this.speechEnabled)this.speakAnswer(true);else this.stopSpeech();this.repaint();});return button;
  }
  /* 按照镜面当前尺寸分页，避免长回复盖住课表和提醒。 */ paginateAnswer(){
   const chars=Array.from(this.answerText||''),pages=[];let start=0;const available=this.answerBody.clientHeight;
   while(start<chars.length){let low=1,high=chars.length-start,best=1;
    while(low<=high){const middle=Math.floor((low+high)/2);this.answerParagraph.textContent=chars.slice(start,start+middle).join('');if(this.answerParagraph.getBoundingClientRect().height<=available+.5){best=middle;low=middle+1;}else high=middle-1;}
    if(start+best<chars.length){for(let i=best-1;i>=Math.floor(best*.65);i--)if(/[。！？；，\n]/.test(chars[start+i])){best=i+1;break;}}
    pages.push(chars.slice(start,start+best).join(''));start+=best;
   }
   this.answerPages=pages;this.answerIndex=Math.min(this.answerIndex,Math.max(0,pages.length-1));
  }
  paintAnswer(){
   if(!this.answerParagraph?.isConnected)return;const page=this.answerPages[this.answerIndex]||'';this.answerParagraph.textContent=page;
   this.answerParagraph.style.fontSize='';if(this.authorityPages){let size=parseFloat(getComputedStyle(this.answerParagraph).fontSize);while(size>10&&this.answerParagraph.getBoundingClientRect().height>this.answerBody.clientHeight+.5){size-=.5;this.answerParagraph.style.fontSize=size+'px';}}
   this.answerCount.textContent=`${this.answerIndex+1} / ${this.answerPages.length}`;this.answerPager.hidden=this.answerPages.length<2;
   this.heartbeatAt=0;
   this.answerAdvanceAt=Date.now()+Math.max(10000,Array.from(page).length*200);
  }
  renderAnswer(a,privacy){
   const key=JSON.stringify([a.at,a.text,!!privacy]);if(key!==this.answerKey){this.answerKey=key;this.answerIndex=0;this.answerAdvanceAt=0;}
   this.answerText=privacy?'回答已更新，请在手机查看。':String(a.text||'');
   this.answerBody=node('div',undefined,'answer-body');this.answerParagraph=node('p',undefined,'answer');this.answerBody.append(this.answerParagraph);
   this.answerPager=node('div',undefined,'answer-pager');this.answerCount=node('span','','answer-page-count');
   const previous=node('button','‹','answer-page-button'),next=node('button','›','answer-page-button');previous.type=next.type='button';previous.setAttribute('aria-label','上一页回答');next.setAttribute('aria-label','下一页回答');
   previous.addEventListener('click',()=>{this.answerIndex=(this.answerIndex-1+this.answerPages.length)%this.answerPages.length;this.paintAnswer();});next.addEventListener('click',()=>{this.answerIndex=(this.answerIndex+1)%this.answerPages.length;this.paintAnswer();});
   this.answerPager.append(previous,this.answerCount,next);this.bottomRight.append(this.answerBody,this.answerPager);
   if(!privacy&&Array.isArray(a.sources)&&a.sources.length){const refs=node('div',undefined,'answer-sources');for(const [i,s] of a.sources.slice(0,4).entries()){try{const u=new URL(s.url);if(!['http:','https:'].includes(u.protocol))continue;const link=node('a',`[${i+1}] ${s.title||u.hostname}`);link.href=u.href;link.target='_blank';link.rel='noopener noreferrer';refs.append(link);}catch{}}this.bottomRight.append(refs);}
   const deadline=this.answerAdvanceAt;this.paginateAnswer();this.paintAnswer();if(deadline)this.answerAdvanceAt=deadline;
  }
  tick(){
   const now=Date.now();this.clock.textContent=clock(now);this.date.textContent=date(now);const timers=(this.view?.deviceFresh?this.view?.device?.timers:[])||[];
   for(const el of this.bottomLeft.querySelectorAll('[data-timer]')){const t=timers.find(t=>t.id===el.dataset.timer);if(t){const n=Math.max(0,Math.ceil((t.due-now)/1000));el.textContent=t.clockUnrecoverable?'请重设计时':t.clockPending?'等待校时':t.status==='active'?`${String(Math.floor(n/60)).padStart(2,'0')}:${String(n%60).padStart(2,'0')}`:'时间到了';}}
   this.root.classList.toggle('sleep',this.view?.deviceFresh&&this.view?.device?.displayMode==='sleep');
   this.syncMessageDetail(now);
   this.syncCameraNotice(now);
   if((this.feedback||Date.now()-(this.view?.device?.display?.seenAt||0)>15000)&&!this.root.classList.contains('sleep')&&this.answerBody?.isConnected&&this.answerPages.length>1&&now>=this.answerAdvanceAt){this.answerIndex=(this.answerIndex+1)%this.answerPages.length;this.paintAnswer();}
   // All rows are rendered. Long days gently scroll instead of silently dropping items.
   this.scrollTick++;if(this.scrollTick%12===0&&now>(this.manualScrollUntil||0))for(const list of this.root.querySelectorAll('.day-list'))if(list.scrollHeight>list.clientHeight+5){const end=list.scrollHeight-list.clientHeight;list.scrollTo({top:list.scrollTop>=end-2?0:Math.min(end,list.scrollTop+list.clientHeight*.65),behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});}
  }
  messageOverlayAllowed(){
   return !this.view?.settings?.privacy&&!(this.view?.deviceFresh&&this.view?.device?.displayMode==='sleep');
  }

  notificationEvents(now=Date.now()){
   const digest=this.view?.notificationDigest;
   if(!this.messageOverlayAllowed()||!Array.isArray(digest?.events))return [];
   const messages=new Map((this.view.messages||[]).filter(m=>!m.read&&m.expires>now).map(m=>[m.id,m]));
   return digest.events.flatMap(event=>{
    if(!event?.text||!Array.isArray(event.sourceIds)||!event.sourceIds.length)return [];
    const originals=[...new Set(event.sourceIds)].map(id=>messages.get(id));
    if(originals.some(message=>!message||message.at>digest.at))return [];
    // The same event keeps its display feedback ID when other events disappear.
    let stamp=0;
    for(const char of JSON.stringify([event.text,event.action,event.sourceIds]))stamp=Math.imul(stamp,31)+char.codePointAt(0)|0;
    return [{id:`digest-${digest.at}-${stamp>>>0}`,text:event.text,action:event.action,originals}];
   });
  }

  openMessageDialog(id,label,trigger){
   if(this.messageDialog?.isConnected&&this.openMessageId===id)return;
   this.closeMessage();
   const dialog=node('section',undefined,'message-dialog');
   dialog.setAttribute('role','dialog');
   dialog.setAttribute('aria-label',label);
   const header=node('div',undefined,'message-dialog-heading');
   this.messageApp=node('strong',label);
   const close=node('button','关闭','message-close');
   close.type='button';
   close.onclick=()=>this.closeMessage(true);
   dialog.addEventListener('keydown',e=>{if(e.key==='Escape'){e.preventDefault();this.closeMessage(true);}});
   header.append(this.messageApp,close);
   this.messageBody=node('div',undefined,'message-detail');
   dialog.append(header,this.messageBody);
   this.root.append(dialog);
   this.messageDialog=dialog;
   this.openMessageId=id;
   this.messageReturnFocus=trigger;
   this.heartbeatAt=0;
   if(trigger)close.focus?.();
  }

  appendMessageHistory(message,container){
   const updates=priorMessageUpdates(message);
   const grouped=/^\s*\[\s*\d+\s*条(?:消息)?\s*\]/.test(String(message.text||'').normalize('NFKC'));
   if(grouped)container.append(node('p','合并通知只展示手机实际提供的片段。','message-source-note'));
   if(!updates.length)return;
   const history=node('section',undefined,'message-history');
   history.append(node('h3','此前收到的通知片段'));
   for(const update of updates){
    const row=node('div',undefined,'message-history-row');
    const label=[update.title,Number.isFinite(update.at)?clock(update.at):''].filter(Boolean).join(' · ');
    if(label)row.append(node('p',label,'message-sender'));
    if(update.text)row.append(node('p',update.text,'message-original'));
    history.append(row);
   }
   container.append(history);
  }

  showMessage(message,trigger){
   if(!this.messageOverlayAllowed()||!message||message.expires<=Date.now())return;
   this.openMessageDialog(message.id,appName(message.app),trigger);
   const key=JSON.stringify([message.app,message.title,message.text,message.brief?.text,message.recentUpdates]);
   if(key===this.messageKey)return;
   this.messageApp.textContent=appName(message.app);
   this.messageTitle=node('h2',message.title,'message-sender');
   this.messageSummary=node('p',message.brief?.text||'','message-summary');
   this.messageSummary.hidden=!message.brief?.text;
   this.messageText=node('p',(message.brief?.text?'原文\n':'')+(message.text||'通知没有提供正文。'),'message-original');
   this.messageBody.replaceChildren(this.messageTitle,this.messageSummary,this.messageText);
   this.appendMessageHistory(message,this.messageBody);
   this.messageKey=key;
  }

  showMessageEvent(event,trigger){
   if(!this.messageOverlayAllowed())return;
   this.openMessageDialog(event.id,'消息概述与原文',trigger);
   const key=JSON.stringify(event);
   if(key===this.messageKey)return;
   this.messageBody.replaceChildren(node('h2',event.text,'message-summary'));
   if(event.action)this.messageBody.append(node('p',event.action,'message-action'));
   const sources=node('section',undefined,'message-sources');
   sources.append(node('h3','原始通知'));
   for(const message of event.originals){
    const source=node('article',undefined,'message-source');
    source.append(node('p',`${appName(message.app)} · ${message.title||'新消息'} · ${clock(message.at)}`,'message-sender'),
      node('p',message.text||'通知没有提供正文。','message-original'));
    this.appendMessageHistory(message,source);
    sources.append(source);
   }
   this.messageBody.append(sources);
   this.messageKey=key;
  }

  closeMessage(restoreFocus=false){
   const trigger=this.messageReturnFocus;
   if(this.openMessageId)this.heartbeatAt=0;
   this.messageDialog?.remove();
   this.openMessageId='';
   this.messageKey='';
   this.messageDialog=this.messageBody=this.messageApp=this.messageTitle=this.messageSummary=this.messageText=this.messageReturnFocus=null;
   if(restoreFocus&&trigger?.isConnected)trigger.focus?.();
  }

  showMessageById(id,now=Date.now()){
   if(!id||!this.messageOverlayAllowed()){this.closeMessage();return;}
   const event=this.notificationEvents(now).find(event=>event.id===id);
   if(event){this.showMessageEvent(event);return;}
   const message=this.view?.messages?.find(m=>m.id===id&&m.expires>now);
   if(message)this.showMessage(message);else this.closeMessage();
  }

  syncMessageDetail(now=Date.now()){
   if(this.openMessageId)this.showMessageById(this.openMessageId,now);
  }
  /* 用当前计划中的消息和事件刷新镜面角落的通知提示。 */
  renderMessages(view,events){
   this.messageCorner.replaceChildren();
   if(view.deviceFresh&&view.device?.displayMode==='sleep')return;
   const covered=new Set(events.flatMap(event=>event.originals.map(message=>message.id)));
   if(events.length){
    this.messageCorner.append(node('div','消息概述','label message-heading'));
    for(const event of events){
     const button=node('button',undefined,'message-preview message-event-preview');
     button.type='button';
     button.append(node('span',event.text,'message-main'));
     if(event.action)button.append(node('span',event.action,'message-event-action'));
     const fragments=event.originals.reduce((count,message)=>count+1+priorMessageUpdates(message).length,0);
     const originalsLabel=fragments>event.originals.length?`查看 ${fragments} 个原文片段`:`查看 ${event.originals.length} 条来源通知`;
     button.append(node('span',originalsLabel,'message-context'));
     button.onclick=()=>{
      const current=this.notificationEvents().find(item=>item.id===event.id);
      if(current)this.showMessageEvent(current,button);
     };
     this.messageCorner.append(button);
    }
   }
   const inbox=view.messages.filter(m=>!covered.has(m.id));
   if(!inbox.length)return;
   this.messageCorner.append(node('div',`${events.length?'其他通知':'手机消息'} · ${inbox.length}条`,'label message-heading'));
   for(const m of inbox.slice(0,2)){
    const button=node('button',undefined,'message-preview');
    button.type='button';
    const hidden=view.settings?.privacy,content=hidden?'你有一条新消息':m.brief?.text||m.text||'收到一条消息，点开查看。';
    button.append(node('span',content,'message-main'));
    if(!hidden){
     const updates=priorMessageUpdates(m).length;
     const status=updates?` · 已收录 ${updates+1} 个片段`:m.brief?.text?' · 已概括':'';
     button.append(node('span',`${appName(m.app)} · ${m.title||'新消息'}${status}`,'message-context'));
    }
    button.onclick=()=>this.showMessage(m,button);
    this.messageCorner.append(button);
   }
  }
  /* 按编号消费镜面交互事件，记录已经处理过的编号，防止重复触发。 */ interactions(events){
   if(!this.feedback){const d=this.view?.device?.display,a=this.latestAnswer();this.authorityPages=false;if(d?.seenAt&&Date.now()-d.seenAt<15000){const chars=Array.from(this.answerText||''),ends=d.answerEnds;const valid=a?.at===d.answerAt&&Array.isArray(ends)&&ends.length>0&&ends.length<=128&&ends.every((n,i)=>Number.isInteger(n)&&n>(i?ends[i-1]:0))&&ends.at(-1)===chars.length;if(valid&&this.answerParagraph?.isConnected){this.authorityPages=true;this.answerPages=ends.map((end,i)=>chars.slice(i?ends[i-1]:0,end).join(''));this.answerIndex=Math.max(0,Math.min(ends.length-1,d.answerIndex||0));this.paintAnswer();}else if(a?.at===d.answerAt&&Number.isInteger(d.answerIndex)&&d.answerIndex<this.answerPages.length&&d.answerIndex!==this.answerIndex){this.answerIndex=d.answerIndex;this.paintAnswer();}if(typeof d.messageId==='string'&&d.messageId!==this.openMessageId)this.showMessageById(d.messageId);}return;}
   if(Date.now()-this.heartbeatAt>5000){this.heartbeatAt=Date.now();let end=0;const answerEnds=this.answerParagraph?.isConnected?this.answerPages.map(p=>(end+=Array.from(p).length)):[];this.feedback({heartbeat:true,width:innerWidth,height:innerHeight,answerAt:this.latestAnswer()?.at||0,answerIndex:this.answerIndex,answerEnds,messageId:this.openMessageId||''});}
   for(const e of events||[]){if(this.interactionIds.has(e.id)){const result=this.interactionResults.get(e.id);if(result)this.feedback(result);continue;}this.interactionIds.add(e.id);while(this.interactionIds.size>100)this.interactionIds.delete(this.interactionIds.values().next().value);let ok=false,reply='这个位置没有可操作的内容。';const p=e.params||{},op=p.operation;
    if(e.expires<Date.now()){this.feedback({id:e.id,ok:false,reply:'操作已经过期。'});continue;}
    if(op==='answer_next'||op==='answer_previous'){if(this.answerPages.length&&this.answerParagraph?.isConnected){this.answerIndex=(this.answerIndex+(op==='answer_next'?1:-1)+this.answerPages.length)%this.answerPages.length;this.paintAnswer();this.answerAdvanceAt=Date.now()+30000;ok=true;reply=`回答第${this.answerIndex+1}页。`;}else reply='当前没有可翻页的回答。';}
    else if(op==='stop_speech'){this.stopSpeech();this.speechEnabled=false;this.repaint();ok=true;reply='镜面本机朗读已停止。';}
    else if(/^(courses|agenda)_(down|up)$/.test(op)){const list=(op.startsWith('courses')?this.topRight:this.bottomLeft).querySelector('.day-list');if(list){list.scrollBy({top:list.clientHeight*.65*(op.endsWith('down')?1:-1),behavior:'instant'});this.manualScrollUntil=Date.now()+30000;ok=true;reply='镜面已滚动。';}}
    else if(['click','scroll'].includes(op)){const target=document.elementFromPoint(p.x*innerWidth,p.y*innerHeight);if(target&&this.root.contains(target)){if(op==='click'){const b=target.closest('button');if(b&&this.root.contains(b)&&!b.classList.contains('speech-button')){b.click();ok=true;reply='镜面已点按。';}}else{const list=target.closest('.day-list,.message-detail,.message-corner');if(list){list.scrollBy({top:list.clientHeight*Math.max(-1,Math.min(1,p.delta)),behavior:'instant'});this.manualScrollUntil=Date.now()+30000;ok=true;reply='镜面已滚动。';}}}}
    this.heartbeatAt=0;const result={id:e.id,ok,reply};this.interactionResults.set(e.id,result);while(this.interactionResults.size>100)this.interactionResults.delete(this.interactionResults.keys().next().value);this.feedback(result);
   }
  }
  /* 应用最新设备视图，刷新课表、天气、提醒和显示模式。 */ update(view){
   const ended=view.deviceFresh&&view.device?.voice?.conversation===false&&view.device?.voice?.message==='对话已结束';
   if(ended){this.conversationEndedAt=Math.max(this.conversationEndedAt||0,view.device.voice.at||0);if(this.speechUtterance)this.stopSpeech();}
   const stopAt=view.device?.speechStopAt||0;if(stopAt>(this.speechStopAt||0)){this.speechStopAt=stopAt;this.stopSpeech();this.speechEnabled=false;}
   view={...view,messages:(view.messages||[]).filter(m=>m.expires>Date.now())};this.view=view;this.syncCameraNotice();this.syncMessageDetail();this.root.style.setProperty('--text-strength',view.device?.textStrength||1);
   const events=this.notificationEvents(),sleeping=view.deviceFresh&&view.device?.displayMode==='sleep';
   const a=(view.answer?.at||0)>(view.device?.lastAnswer?.at||0)?view.answer:view.device?.lastAnswer;
   const courses=view.todayCourses||[],agenda=(view.todayAgenda||[]).filter(t=>!t.done),timers=view.deviceFresh?(view.todayTimers||[]):[],climate=view.device?.sensors?.climate;
   const answerFresh=!!a&&a.at>(this.conversationEndedAt||0)&&Date.now()-a.at<this.answerLifetime(a.text),voice=view.deviceFresh?view.device?.voice:null,transcriptFresh=!ended&&!!voice?.transcript&&Date.now()-(voice.at||0)<60000;
   if(view.settings?.privacy||['listening','recognizing','thinking'].includes(voice?.status)){if(this.speechUtterance)this.stopSpeech();}
   const key=JSON.stringify({courses,agenda,earlierCount:(view.earlierAgenda||[]).length+(view.deviceFresh?(view.earlierTimers||[]).length:0),completedCount:(view.completedToday||[]).length+(view.timerHistory||[]).filter(t=>t.status==='completed'&&dayKey(t.closedAt||t.due)===dayKey(view.now)).length,messages:view.messages,events,sleeping,timers:timers.map(t=>({id:t.id,title:t.title,status:t.status,due:t.due,clockPending:t.clockPending,clockUnrecoverable:t.clockUnrecoverable})),climate:climate?{value:climate.value,quality:climate.quality}:null,weather:view.weather,next:view.next,voice,transcriptFresh,answer:a,answerFresh,reminders:view.reminders,privacy:view.settings?.privacy,fresh:view.deviceFresh,pcSpeechStatus:this.pcSpeechStatus,speechEnabled:this.speechEnabled});
   const cardSource=view.deviceFresh?view.device?.sensors?.card:null,d=cardSource?.decision,cardStamp=JSON.stringify([cardSource?.quality,cardSource?.value,cardSource?.message,d?.baseline,d&&Math.round(d.lowRaw),d&&Math.round(d.highRaw),d&&Math.min(d.confirmationCount,d.requiredSamples),d&&Math.min(d.confirmationMs,d.requiredMs)]);
   if(key===this.lastKey&&cardStamp===this.lastCardStamp){this.interactions(view.device?.interactions);return;}this.lastKey=key;this.lastCardStamp=cardStamp;const scrollPositions=[this.bottomLeft.querySelector('.day-list')?.scrollTop||0,this.topRight.querySelector('.day-list')?.scrollTop||0];
   const right=this.topRight;right.replaceChildren(node('div',`今日课表${courses.length?' · '+courses.length+'节':''}`,'label'));
   const courseList=node('div',undefined,'day-list');
   for(const c of courses){const row=node('article',undefined,'day-row '+c.status);row.append(node('div',`${clock(c.startAt)}–${clock(c.endAt)}`,'row-time'),node('h2',c.title),node('p',`${c.location||'教室待填写'}${c.status==='ongoing'?' · 正在上课':c.status==='ended'?' · 已结束':''}`,'secondary'));courseList.append(row);}
   if(!courses.length)courseList.append(node('p',view.settings?.semesterStart?'今天没有已导入的课程':'课表尚未添加'));
   right.append(courseList);
   if(view.next)right.append(node('p',`下次出发 ${date(view.next.departure)} ${clock(view.next.departure)}`,'secondary departure'));
   if(view.weather)right.append(node('p',`${view.weather.location} ${view.weather.temperature}°C · 降雨${view.weather.rainProbability??'—'}%`,'secondary'));
   if(view.deviceFresh&&climate?.quality==='ok')right.append(node('p',`室内 ${climate.value.temperature}°C · ${climate.value.humidity}%`,'secondary'));
   const left=this.bottomLeft;left.replaceChildren(node('div',`今日安排${agenda.length?' · '+agenda.length+'项':''}`,'label'));const agendaList=node('div',undefined,'day-list');
   for(const t of agenda){const row=node('article',undefined,'day-row '+t.status);row.append(node('div',t.kind==='event'?`${clock(t.start)}–${clock(t.due)}`:`${date(t.due)} ${clock(t.due)}截止`,'row-time'),node('h2',t.title));if(t.status==='done')row.append(node('p','已完成','secondary'));else if(t.status==='overdue')row.append(node('p','已过截止时间','secondary'));agendaList.append(row);}
   for(const t of timers.filter(t=>['active','due','overdue'].includes(t.status))){const row=node('article',undefined,'day-row timer-row'),count=node('div','','row-time');count.dataset.timer=t.id;row.append(count,node('h2',t.title));agendaList.append(row);}
   if(!agenda.length&&!timers.length)agendaList.append(node('p',(view.todayAgenda||[]).some(t=>t.done)?'今天的安排都已完成':'今天没有已保存的安排'));left.append(agendaList);const earlierCount=(view.earlierAgenda||[]).length+(view.deviceFresh?(view.earlierTimers||[]).length:0);if(earlierCount)left.append(node('p',`之前有${earlierCount}项待处理 · 在手机完成或取消`,'secondary'));const completedCount=(view.completedToday||[]).length+(view.timerHistory||[]).filter(t=>t.status==='completed'&&dayKey(t.closedAt||t.due)===dayKey(view.now)).length;if(completedCount)left.append(node('p',`今日已完成 ${completedCount}项`,'secondary'));
   const assistant=this.bottomRight,heading=node('div',undefined,'assistant-heading');heading.append(node('div','小镜','label'));const speechButton=this.speechControl();if(speechButton)heading.append(speechButton);assistant.replaceChildren(heading);const status=voice?.status;
   const statusText=this.pcSpeechStatus==='speaking'?'正在朗读…':this.pcSpeechStatus==='pending'?'正在准备朗读…':this.pcSpeechStatus==='blocked'?'朗读未启动，关闭后再开启。':({listening:voice?.conversation?'我在听，接着说就行。':'我在听，说吧。',recognizing:'正在识别这句话…',loading:'语音正在准备…',thinking:'正在想…',speaking:'正在回答。',ready:'说“小镜小镜”开始对话',unavailable:'麦克风暂不可用'}[status])||'设备暂未连接';
   assistant.append(node('p',ended?'对话已结束 · 说“小镜小镜”重新唤醒':statusText,'voice-status'+(status==='listening'?' voice-active':'')));
   if(transcriptFresh&&!view.settings?.privacy)assistant.append(node('p',`你说：${voice.transcript}`,'utterance'));
   if(answerFresh)this.renderAnswer(a,view.settings?.privacy);
   else for(const n of view.reminders||[])assistant.append(node('p',n.text,'reminder'));
   for(const t of timers.filter(t=>['due','overdue'].includes(t.status)).slice(0,2))assistant.append(node('p',`时间到了 · ${t.title}`,'reminder'));
   if(!view.deviceFresh)assistant.append(node('p','设备暂未连接','edge-status'));[agendaList,courseList].forEach((list,i)=>list.scrollTop=scrollPositions[i]);
   const card=view.deviceFresh?view.device?.sensors?.card:null;
   if(card&&!view.settings?.privacy){const b=node('button',`校园卡 · ${{present:'已放好',removed:'已取走',empty:'空盘'}[card.value]||({uncalibrated:'未校准',error:'暂不可用',warming:'等待稳定',unstable:'托盘晃动'}[card.quality]||'等待读数')}`,'card-decision-toggle');b.type='button';b.setAttribute('aria-expanded',String(!!this.showCardDecision));b.onclick=()=>{this.showCardDecision=!this.showCardDecision;this.repaint();};left.append(b);
    if(this.showCardDecision){const d=card.decision;left.append(node('p',d?`基线 ${d.baseline} · 阈值 ${Math.round(d.lowRaw)} / ${Math.round(d.highRaw)}`:card.message||'尚无有效校准','secondary sensor-decision'));if(d)left.append(node('p',`确认 ${Math.min(d.confirmationCount,d.requiredSamples)}/${d.requiredSamples} 点 · ${Math.min(d.confirmationMs,d.requiredMs)}/${d.requiredMs} 毫秒`,'secondary sensor-decision'));}}
   if(this.answerBody?.isConnected){const deadline=this.answerAdvanceAt;this.paginateAnswer();this.paintAnswer();this.answerAdvanceAt=deadline;}
   const scroll=this.messageCorner.scrollTop;
   this.renderMessages(view,events);
   this.messageCorner.scrollTop=scroll;
   this.tick();if(answerFresh)this.speakAnswer();this.interactions(view.device?.interactions);
  }
  error(message){this.clearCameraNotice();this.closeMessage();this.messageCorner.replaceChildren();this.stopSpeech();this.view=null;this.lastKey='';this.root.classList.remove('sleep');this.topRight.replaceChildren(node('p','课程与环境数据暂不可用','edge-status'));this.bottomLeft.replaceChildren(node('p','提醒数据暂不可用','edge-status'));this.bottomRight.replaceChildren(node('p',message,'edge-status'));}
  destroy(){this.clearCameraNotice();this.closeMessage();clearInterval(this.interval);window.removeEventListener('resize',this.onResize);document.removeEventListener?.('visibilitychange',this.onVisibility);if(this.speechEnabled)this.stopSpeech();}
 }
 window.CampusMirror=CampusMirror;
 const root=document.getElementById('mirror-root');if(root){const renderer=new CampusMirror(root);if(new URLSearchParams(location.search).has('remotePreview')){root.classList.add('remote-preview');}async function refresh(){try{const r=await fetch('/api/state',{signal:AbortSignal.timeout(7000)});if(!r.ok)throw new Error(r.status===401?'请先在计划页配对，再打开镜面。':'暂时联系不到平台。');renderer.update((await r.json()).view);}catch(e){renderer.error(e.message);}}refresh();setInterval(refresh,2000);}
})();

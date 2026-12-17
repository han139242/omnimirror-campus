const names={notification:'提示音',reminder:'提醒音',alert:'告警音'};
const requestId=()=>globalThis.crypto.randomUUID();
const validVolume=value=>Number.isInteger(value)&&value>=0&&value<=100;
/* 镜面音箱的试音、停止与调音量控件。设置和遥控共用同一设备状态与操作回执。 */
/* 综合在线状态和设备能力确认能否试音，终态回执可以覆盖同编号的旧播放状态。 */ export function soundReadiness(device,online,settledSounds){
 const audio=device?.state?.audio,cues=audio?.cues;
 if(!online)return {ready:false,reason:'镜子离线，恢复连接后可操作。'};
 if(!cues?.supported)return {ready:false,reason:'树莓派声音控制待更新。'};
 if(!cues.available)return {ready:false,reason:audio?.reason||'音箱未连接或播报已关闭。'};
 if(cues.blockedReason)return {ready:false,reason:cues.blockedReason};
 if(cues.playing&&!settledSounds?.has(cues.commandId))return {ready:false,reason:'音箱正在播放'+(names[cues.sound]||'提示音')+'。'};
 return {ready:true,reason:'由镜面音箱播放，请以现场听音确认。'};
}

export class SoundControls{
 constructor({api,device,online,refresh,session=()=>0,reserveTrace=()=>()=>true,root=document}){
  Object.assign(this,{api,device,online,refresh,session,reserveTrace});
  this.el=id=>root.getElementById(id);
  this.surfaces={settings:this.surface('sound','sound'),remote:this.surface('remote-sound','remote')};
  Object.assign(this.surfaces.remote,{feedback:this.surfaces.remote.result,
   result:this.el('remote-command-state'),trace:this.el('remote-command-trace'),
   commandId:null,link:this.el('remote-command-link')});
  this.buttons=[...root.querySelectorAll('[data-play-sound]')];
  for(const button of this.buttons){
   const source=button.closest?.('#remote-sound-panel')?'remote':'settings';
   button.onclick=()=>this.play(button.dataset.playSound,source);
  }
  this.generation=0;
  this.reset();
  for(const [source,area] of Object.entries(this.surfaces)){
   if(area.stop)area.stop.onclick=()=>this.stop(source);
   if(area.retry)area.retry.onclick=()=>this.retry(source);
   if(area.input)area.input.oninput=()=>{this.volumeDraft=Number(area.input.value);this.render();};
   if(area.apply)area.apply.onclick=()=>this.volume(source);
  }
 }

 surface(sound,volume){
  return {input:this.el(`${volume}-volume`),output:this.el(`${volume}-volume-value`),
   apply:this.el(`${volume}-volume-apply`),volumeState:this.el(`${volume}-volume-state`),
   state:this.el(`${sound}-state`),stop:this.el(`${sound}-stop`),result:this.el(`${sound}-result`),
   trace:this.el(`${sound}-trace`),commandId:this.el(`${sound}-command-id`),
   link:this.el(`${sound}-receipt-link`),retry:this.el(`${sound}-retry`)};
 }

 reset(){
  this.generation++;
  this.pending=new Set();
  this.activeId=null;
  this.unconfirmed=new Map();
  this.confirmedStops=new Set();
  this.settledSounds=new Set();
  this.volumeDraft=null;
  this.volumeReceipt=null;
  for(const area of Object.values(this.surfaces)){
   area.attempt=null;
   if(area.result)area.result.textContent='';
   if(area.feedback)area.feedback.textContent='';
   this.setTrace(area);
  }
  this.render();
 }

 get volumeEditing(){return this.volumeDraft!==null;}
 get retryAttempt(){return [...this.unconfirmed.values()].at(-1)||null;}
 get retryRequest(){return this.retryAttempt?.request||null;}

 stopTarget(cues){
  const reported=cues?.playing&&!this.settledSounds.has(cues.commandId)?cues.commandId:null;
  return reported||this.activeId||[...this.unconfirmed.values()].find(({request})=>request.action==='play_sound')?.request.requestId;
 }

 volumeState(device,online){
  const audio=device?.state?.audio,reported=validVolume(audio?.volume)?audio.volume:null;
  if(this.volumeReceipt&&(reported===this.volumeReceipt.value||device?.sampledAt>this.volumeReceipt.at))this.volumeReceipt=null;
  const current=online?this.volumeReceipt?.value??reported:null;
  const present=(audio?.present??audio?.available)!==false;
  const reason=!online?'镜子离线，连接后可以调整音量。':!present?'镜面音箱暂不可用。':current===null?'等待镜面音箱上报音量。':`当前音量 ${current}%`;
  return {current,ready:present&&current!==null,reason};
 }
 /* 集中刷新各面板按钮、音量值和提示。输入中的音量暂存为草稿。 */
 render(){
  const device=this.device(),online=this.online(),cues=device?.state?.audio?.cues;
  const readiness=soundReadiness(device,online,this.settledSounds),volume=this.volumeState(device,online);
  const busy=this.pending.size>0,needsRetry=!!this.retryRequest;
  const target=this.stopTarget(cues);
  if(this.volumeDraft===volume.current)this.volumeDraft=null;
  const selected=this.volumeDraft??volume.current;
  for(const button of this.buttons)button.disabled=!readiness.ready||busy||needsRetry;
  for(const area of Object.values(this.surfaces)){
   if(area.state)area.state.textContent=this.pending.has('play_sound')&&readiness.ready?'播放指令已提交，正在查看回执。':readiness.reason;
   if(area.stop)area.stop.disabled=!online||!cues?.supported||!target||this.pending.has('stop_sound');
   if(area.retry){area.retry.hidden=!needsRetry||busy;area.retry.disabled=busy;}
   if(area.input){
    if(selected!==null&&Number(area.input.value)!==selected)area.input.value=String(selected);
    area.input.disabled=!volume.ready||busy||needsRetry;
   }
   if(area.output)area.output.textContent=selected===null?'—':`${selected}%`;
   if(area.apply)area.apply.disabled=!volume.ready||!validVolume(this.volumeDraft)||busy||needsRetry;
   if(area.volumeState)area.volumeState.textContent=this.pending.has('set_volume')?'等待镜面音量回执…':volume.reason;
  }
 }

 setTrace(area,id){
  if(area.commandId)area.commandId.textContent=id||'';
  if(area.link){
   if(id)area.link.href='/records?'+new URLSearchParams({type:'receipts',commandId:id});
   else area.link.removeAttribute('href');
  }
  if(area.trace)area.trace.hidden=!id;
 }

 async poll(request,active,once=false){
  // The platform keeps a command pending for 30 s. Receipt reads need only the
  // platform session, even when the live device status briefly goes stale.
  const deadline=Date.now()+34_000;
  while(active()&&Date.now()<deadline){
   let command;
   try{command=await this.api('/api/commands/'+encodeURIComponent(request.requestId),'GET',undefined,{timeout:Math.min(once?2200:4500,deadline-Date.now())});}
   catch(error){
    if(once||error.status>=400&&error.status<500)throw error;
    await new Promise(resolve=>setTimeout(resolve,750));
    continue;
   }
   if(!active())return null;
   if((command.id&&command.id!==request.requestId)||(command.action&&command.action!==request.action))throw Error('操作与回执不匹配，请重查记录。');
   if(command.result||command.state==='expired')return command;
   if(once)return null;
   await new Promise(resolve=>setTimeout(resolve,450));
  }
  if(active())throw Error('云端暂未收到完成回执。页面会继续查询，也可手动重查。');
  return null;
 }
 /* 区分首次提交和之后只查回执。每次反馈都与自己的操作编号及当前会话绑定。 */
 async run(request,source='settings',previous=null,background=false){
  const {action,requestId,params}=request;
  if(!previous&&!this.online()||this.pending.has(action)||this.pending.size&&action!=='stop_sound')return;
  const area=this.surfaces[source],attempt=background?previous.attempt:{requestId},generation=this.generation,session=this.session();
  const active=()=>generation===this.generation&&session===this.session();
  const traceAvailable=background?previous.traceAvailable:this.reserveTrace(source);
  const current=()=>active()&&area.attempt===attempt&&traceAvailable();
  const show=message=>{
   if(!current())return;
   const output=area.trace?.hidden&&area.feedback?area.feedback:area.result;
   if(output)output.textContent=message;
  };
  this.pending.add(action);
  if(!background){
   area.attempt=attempt;
   this.setTrace(area,previous?requestId:undefined);
   if(area.feedback)area.feedback.textContent='';
   show(previous?'正在按原编号查询回执…':'正在下发，等待树莓派完成…');
   this.render();
  }
  let accepted=false;
  try{
   if(!previous){
    const submitted=await this.api('/api/commands','POST',request,{timeout:5000});
    if(!active())return;
    if(submitted.id!==requestId)throw Error('服务器返回了不匹配的操作编号，请重查记录。');
    accepted=true;
    if(current()){
     this.setTrace(area,requestId);
     if(area.feedback)area.feedback.textContent='';
     show('已下发，等待云端收到设备回执…');
    }
    if(action==='play_sound'&&!this.settledSounds.has(requestId))this.activeId=requestId;
    this.render();
   }
   const command=await this.poll(request,active,background);
   if(!active()||!command)return;
   this.unconfirmed.delete(requestId);
   const result=command.result;
   if(!result){
    show(command.deliveryStatus==='timeout'||!command.deliveryStatus?'回执超时，执行情况未确认。':'指令已过期，设备未执行。');
    return;
   }
   const reply=result.reply||(result.ok?'镜子已执行。':'镜子未执行。');
   show(reply+(action==='play_sound'&&result.ok?' 请以现场听音确认。':''));
   if(action==='play_sound')this.settledSounds.add(requestId);
   if(action==='stop_sound'&&result.ok){
    this.confirmedStops.add(params.targetCommandId);
    this.settledSounds.add(params.targetCommandId);
    this.unconfirmed.delete(params.targetCommandId);
    if(this.activeId===params.targetCommandId)this.activeId=null;
   }
   if(action==='set_volume'&&result.ok){
    this.volumeDraft=null;
    this.volumeReceipt={value:params.value,at:Number.isFinite(result.at)?result.at:Date.now()};
   }
  }catch(error){
   if(!active())return;
   if(previous&&error.status===404){
    this.unconfirmed.delete(requestId);
    show('平台暂未找到这次操作。你可以重新选择要执行的操作。');
    return;
   }
   if(background)return;
   const rejected=!accepted&&(error.status===503||Number.isInteger(error.status)&&error.status>=400&&error.status<500&&error.status!==404);
   if((previous||!rejected)&&!this.confirmedStops.has(requestId)){
    this.unconfirmed.set(requestId,{request,source,attempt,traceAvailable});
    if(current()){
     this.setTrace(area,requestId);
     if(area.feedback)area.feedback.textContent='';
    }
   }else this.unconfirmed.delete(requestId);
   show(!previous&&!accepted&&!rejected?'提交结果暂未确认。页面会按原编号查询，也可手动重查。':error.message);
  }finally{
   if(active()){
    this.pending.delete(action);
    if(action==='play_sound'&&this.activeId===requestId)this.activeId=null;
    this.render();
    if(!previous||!background)this.refresh().catch(()=>{});
   }
  }
 }

 play(sound,source='settings'){
  if(!Object.hasOwn(names,sound)||this.pending.size||this.retryRequest||!soundReadiness(this.device(),this.online(),this.settledSounds).ready)return;
  return this.run({requestId:requestId(),action:'play_sound',params:{sound}},source);
 }

 stop(source='settings'){
  const cues=this.device()?.state?.audio?.cues,target=this.stopTarget(cues);
  if(!cues?.supported||!target||this.pending.has('stop_sound'))return;
  return this.run({requestId:requestId(),action:'stop_sound',params:{targetCommandId:target}},source);
 }

 volume(source='settings'){
  const value=this.volumeDraft,volume=this.volumeState(this.device(),this.online());
  if(!validVolume(value)||!volume.ready||value===volume.current||this.pending.size||this.retryRequest)return;
  return this.run({requestId:requestId(),action:'set_volume',params:{value}},source);
 }

 retry(source='settings'){
  const attempt=this.retryAttempt;
  if(!attempt||this.pending.size)return;
  return this.run(attempt.request,source,attempt);
 }
 /* 在平台状态恢复时按原编号查不确定的回执，避免恢复连接时重新发出声响。 */
 syncReceipt(){
  const attempt=this.retryAttempt;
  if(!attempt||this.pending.size)return;
  return this.run(attempt.request,attempt.source,attempt,true);
 }
}

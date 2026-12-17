const finalStates=new Set(['succeeded','partial','failed','cancelled','interrupted']);
/* 网页端 Agent 的请求与恢复管理。区分新提问、已在执行的请求和仅查看状态。 */
/* 快捷句只写到输入框并聚焦，由用户决定何时提交。 */ export function bindAssistantShortcuts(container,input){
  if(!container||!input)return;
  for(const button of container.querySelectorAll('button[type="button"][data-assistant-prompt]')){
    button.addEventListener('click',()=>{
      const prompt=button.dataset.assistantPrompt;
      if(!prompt?.trim())return;
      input.value=prompt;
      input.dispatchEvent(new Event('input',{bubbles:true}));
      input.focus();
    });
  }
}
/* 跟踪当前运行编号与查询句柄，页面刷新后可恢复仍在进行的请求。 */
export class AgentClient {
  constructor({api,storage,onRun=()=>{},onPending=()=>{},onWait=()=>{},sleep=ms=>new Promise(r=>setTimeout(r,ms)),requestId=()=>crypto.randomUUID()}){
    Object.assign(this,{api,storage,onRun,onPending,onWait,sleep,requestId});this.key='campus.pending-agent.v1';this.inflight=null;this.generation=0;this.record=null;
    try{const v=JSON.parse(storage?.getItem(this.key)||'null');if(v&&/^[a-zA-Z0-9_-]{8,80}$/.test(v.requestId)&&/^owner:[a-f0-9]{24}$/.test(v.actor)&&typeof v.text==='string'&&v.text.length<=300)this.record=v;}catch{}
  }
  save(){try{if(this.record)this.storage?.setItem(this.key,JSON.stringify(this.record));else this.storage?.removeItem(this.key);}catch{}}
  forget(){this.generation++;this.record=null;this.save();this.onPending(false);}
  submit(text,actor,draftId=null){
    if(this.record||this.inflight)throw new Error('上一句话仍在处理，可先停止后续步骤。');
    this.record={text,actor,draftId,requestId:this.requestId(),id:null,startedAt:Date.now(),cancelRequested:false};this.save();return this.follow(actor);
  }
  resume(actor){return this.record?this.follow(actor):Promise.resolve(null);}
  follow(actor){
    if(this.inflight)return this.inflight;const generation=this.generation;this.onPending(true);
    const task=this.loop(actor,generation).finally(()=>{if(this.inflight===task)this.inflight=null;if(generation===this.generation)this.onPending(false);});this.inflight=task;return task;
  }
  async loop(actor,generation){
    while(this.record&&generation===this.generation){
      const record=this.record;
      try{
        let run;
        if(!record.id){
          const found=await this.api(`/api/agent/lookup?requestId=${encodeURIComponent(record.requestId)}&actor=${encodeURIComponent(record.actor)}`);
          if(generation!==this.generation)return null;
          if(found.run)run=found.run;
          else if(record.cancelRequested)run=(await this.cancelRequest(record)).run;
          else{
            if(actor!==record.actor){this.forget();throw new Error('已重新配对，未找到上次处理记录。请核对安排后再发送。');}
            run=await this.api('/api/agent/turn','POST',{text:record.text,requestId:record.requestId,draftId:record.draftId});
          }
          if(generation!==this.generation)return null;
          record.id=run.id;this.save();
        }else run=await this.api(`/api/agent/runs/${record.id}`);
        if(generation!==this.generation)return null;
        if(record.cancelRequested&&!finalStates.has(run.status))run=(await this.cancelRequest(record)).run;
        this.onWait('');this.onRun(run);
        if(finalStates.has(run.status)){this.record=null;this.save();return run;}
        await this.sleep(700);
      }catch(error){
        if(generation!==this.generation)return null;
        if(error.status===401)throw error;
        if(error.status===400||error.status===403||error.status===404||(error.status===409&&!/上一句/.test(error.message))){this.record=null;this.save();throw error;}
        if(!error.status&&this.record===null)throw error;
        this.onWait(error.status===409?'上一条正在结束，这句话已保留。':error.status?'平台暂忙，正在取回同一条请求的结果。':'连接中断，正在重连；不会重复创建这条请求。');
        await this.sleep(1800);
      }
    }
    return null;
  }
  cancelRequest(record){return this.api('/api/agent/cancel-request','POST',{actor:record.actor,requestId:record.requestId,text:record.text,draftId:record.draftId});}
  async cancel(){
    if(!this.record)return null;const record=this.record;record.cancelRequested=true;this.save();
    const result=await this.cancelRequest(record);return result.run;
  }
}

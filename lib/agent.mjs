import { createHash,randomUUID } from 'node:crypto';
import { assert,AppError } from './common.mjs';
import { capabilities } from './capabilities.mjs';
/* 网页和语音共用的 Agent 运行协调器。持久化每次请求及步骤，并提供取消、查询和过程回报。 */
const terminal=new Set(['succeeded','partial','failed','cancelled','interrupted']);
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
/* 把带先后顺序的多动作请求拆成按序执行的短段。 */ export function planClauses(raw) {
  const text=String(raw||'').trim();assert(text&&text.length<=300,'请说一句指令，最多300字');
  // A question about a compound command is still a question, never an execution plan.
  if(/^(?:请问|怎么|如何|能不能|可不可以|是否|会不会)|[？?]$/.test(text))return [text];
  const pieces=text.split(/然后|并且|再帮我|同时/).map(x=>x.replace(/^[，,；;\s]+|[，,；;\s]+$/g,'')).filter(Boolean);
  assert(pieces.length<=4,'一次最多安排四步，请分开说。');return pieces.length?pieces:[text];
}
/* 按调用者与请求编号复用已有运行，避免刷新或重提时重复执行有副作用的操作。 */
export class AgentCoordinator {
  constructor(store,assistant,{publish=()=>{},sleep=wait,receiptTimeout=32000}={}) {
    this.store=store;this.assistant=assistant;this.publish=publish;this.sleep=sleep;this.receiptTimeout=receiptTimeout;this.active=new Map();this.closed=false;
    store.db.exec('CREATE TABLE IF NOT EXISTS agent_runs(id TEXT PRIMARY KEY,actor TEXT NOT NULL,requestId TEXT NOT NULL,created INTEGER NOT NULL,data TEXT NOT NULL,UNIQUE(actor,requestId));');
    // A crash may have happened between a business write and its returned response.
    // Preserve evidence and do not replay an uncertain mutation.
    for(const row of store.db.prepare('SELECT data FROM agent_runs').all()){
      const run=JSON.parse(row.data);if(!terminal.has(run.status)){run.status='interrupted';run.finishedAt=Date.now();run.reply='服务重启，中途操作未自动重放，请查看各步记录。';store.db.exec('BEGIN IMMEDIATE');try{for(const step of run.steps){const commandKey=step.commandId||step.requestId;if(!commandKey)continue;const c=store.commandById(commandKey);if(c&&!c.result&&c.state==='pending'){const expires=Date.now()-1;store.db.prepare("UPDATE commands SET state='expired',expires=? WHERE id=? AND result IS NULL").run(expires,c.id);step.commandId=c.id;step.recoverySuppressedAt=Date.now();store.audit('agent.recovery_suppressed',{runId:run.id,commandId:c.id});}}store.db.exec('COMMIT');}catch(e){store.db.exec('ROLLBACK');throw e;}for(const step of run.steps)if(!terminal.has(step.status))step.status='interrupted';this.save(run);}
    }
  }
  save(run){run.updatedAt=Date.now();this.store.db.prepare('INSERT INTO agent_runs VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(run.id,run.actor,run.requestId,run.createdAt,JSON.stringify(run));return run;}
  get(id,actor=null){const row=this.store.db.prepare('SELECT data FROM agent_runs WHERE id=?').get(id);assert(row,'没有找到这次处理',404);const run=JSON.parse(row.data);assert(!actor||run.actor===actor,'没有权限读取这次处理',403);return run;}
  list(){return this.store.db.prepare('SELECT data FROM agent_runs ORDER BY created DESC LIMIT 12').all().map(r=>JSON.parse(r.data));}
  start(payload,actor){
    const text=String(payload.text||'').trim(),requestId=payload.requestId;assert(typeof requestId==='string'&&/^[a-zA-Z0-9_-]{8,80}$/.test(requestId),'请求编号无效');
    const old=this.store.db.prepare('SELECT data FROM agent_runs WHERE actor=? AND requestId=?').get(actor,requestId);
    if(old){const r=JSON.parse(old.data);assert(r.text===text&&r.draftId===(payload.draftId||null),'请求编号已用于另一句话',409);return r;}
    assert(!this.closed,'服务正在停止，请稍后重试',503);assert(!this.active.has(actor),'上一句话正在处理，可先停止后续步骤。',409);assert(this.active.size<4,'处理人数较多，请稍后再试',429);
    const clauses=planClauses(text),id=randomUUID(),run={id,actor,requestId,text,draftId:payload.draftId||null,status:'queued',createdAt:Date.now(),steps:clauses.map((clause,index)=>({index,clause,status:'queued',requestId:'ag_'+createHash('sha256').update(id+':'+index).digest('hex').slice(0,40)})),sources:[],reply:'已收到，正在处理。'};
    this.save(run);this.active.set(actor,id);queueMicrotask(()=>this.work(id).catch(e=>{const r=this.get(id);r.status='failed';r.reply=e.status?e.message:'处理遇到问题，请查看步骤结果。';r.finishedAt=Date.now();this.save(r);}).finally(()=>{if(this.active.get(actor)===id)this.active.delete(actor);}));return run;
  }
  cancelRequest(payload,actor){
    const requestId=payload.requestId,text=String(payload.text||'').trim();assert(typeof requestId==='string'&&/^[a-zA-Z0-9_-]{8,80}$/.test(requestId),'请求编号无效');assert(text&&text.length<=300,'请求文字无效');
    const old=this.store.db.prepare('SELECT data FROM agent_runs WHERE actor=? AND requestId=?').get(actor,requestId);
    if(old){const run=JSON.parse(old.data);assert(run.text===text,'请求编号已用于另一句话',409);return this.cancel(run.id);}
    const at=Date.now(),run={id:randomUUID(),actor,requestId,text,draftId:payload.draftId||null,status:'cancelled',createdAt:at,finishedAt:at,cancelRequestedAt:at,cancelledBeforeStart:true,steps:[],sources:[],reply:'这次请求已在开始前取消。'};this.save(run);return run;
  }
  cancel(id,actor=null){const run=this.get(id,actor);if(!terminal.has(run.status)){run.cancelRequestedAt=Date.now();run.reply='停止请求已收到；已发出的动作以设备回执为准。';this.save(run);}return run;}
  cancelled(id){return this.closed||!!this.get(id).cancelRequestedAt;}
  async work(id){
    let run=this.get(id);run.status='running';this.save(run);
    for(let index=0;index<run.steps.length;index++){
      run=this.get(id);if(this.cancelled(id))break;
      let step=run.steps[index];step.status='running';step.startedAt=Date.now();this.save(run);
      try{
        const answer=await this.assistant.answer(step.clause,run.actor,step.requestId,run.draftId,{allowExecution:()=>!this.cancelled(id)});
        run=this.get(id);if(answer.discarded){run.cancelRequestedAt=Date.now();run.steps[index].reply='当前对话已结束，旧回答已收起。';run.steps[index].status='cancelled';this.save(run);break;}step=run.steps[index];step.reply=answer.reply;step.sources=answer.sources||[];step.tools=answer.toolTrace||[];step.source=answer.source||'local';step.draft=answer.draft||null;run.sources.push(...step.sources.filter(s=>!run.sources.some(x=>x.url===s.url)));
        if(answer.command||answer.phoneCommand){
          const phone=!!answer.phoneCommand,delivered=answer.phoneCommand||answer.command;const readCommand=key=>phone?this.store.get('phone_command',key):this.store.commandById(key);step.recipient=phone?'phone':'mirror';
          step.commandId=delivered.id;step.status='waiting_receipt';this.save(run);this.publish();
          const until=Date.now()+this.receiptTimeout;
          while(Date.now()<until){const command=readCommand(step.commandId);if(command?.result||command?.state==='expired'){step.receipt=command;break;}if(this.cancelled(id))break;await this.sleep(250);}
          const latest=this.get(id);run=latest;Object.assign(run.steps[index],step);step=run.steps[index];
          const command=readCommand(step.commandId);step.receipt=command;
          step.status=command?.result?.ok===true?'succeeded':'failed';step.reply=command?.result?.reply||'设备回执未确认，后续步骤已停止。';
        }else step.status=answer.toolError?'failed':'succeeded';
        step.finishedAt=Date.now();this.save(run);if(step.status==='failed'||step.draft)break;
      }catch(e){run=this.get(id);step=run.steps[index];step.status='failed';step.finishedAt=Date.now();step.reply=e.status?e.message:'这一步未收到完整结果，请核对后重试。';this.save(run);break;}
    }
    run=this.get(id);const completed=run.steps.filter(s=>s.status==='succeeded').length,cancelled=this.cancelled(id);
    for(const s of run.steps)if(s.status==='queued')s.status='cancelled';
    run.status=cancelled?'cancelled':completed===run.steps.length?'succeeded':completed?'partial':'failed';run.finishedAt=Date.now();
    run.reply=run.steps.filter(s=>s.reply).map(s=>run.steps.length>1?`${s.index+1}. ${s.reply}`:s.reply).join('\n')||'已停止，未执行后续步骤。';
    if(run.steps.some(s=>s.status==='cancelled'))run.reply+='\n后续步骤未执行。';this.save(run);
    if(!cancelled){this.store.putMeta('lastAnswer',{text:run.reply,sources:run.sources,at:Date.now(),agentRunId:id});this.publish();}
    this.store.audit('agent.finished',{id,status:run.status,commandIds:run.steps.map(s=>s.commandId).filter(Boolean)});
  }
  capabilities(){return capabilities(this.store);}
  close(){this.closed=true;}
}

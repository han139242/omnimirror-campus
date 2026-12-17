import { id,assert,text,dayLocal,timeMinutes,localTime,isoLocal } from './common.mjs';
import { occurrences } from './calendar.mjs';
import { phoneStatus,phoneCommand,createPhonePair,revokePhonePair } from './phone.mjs';
import { recognizeNoteImage } from './ai.mjs';
import { absoluteTime } from './time.mjs';
import { summarySettings,configureSummary,notificationDigest } from './notification-summary.mjs';
/* 应用扩展服务。组织学习空档、出门简报、笔记检索和手机信息等入口。 */
export function focusSlot(snapshot,args={},now=Date.now()){
 const minutes=Number(args.minutes),day=args.day;assert(Number.isInteger(minutes)&&minutes>=10&&minutes<=180,'请给出10–180分钟的学习时间');assert(/^\d{4}-\d{2}-\d{2}$/.test(day||''),'请选择学习日期');
 const title=text(args.title||'专注学习','学习事项',60),begin=localTime(day+'T00:00'),end=begin+86400000,s=snapshot.settings;
 assert(end>now&&begin<now+31*86400000,'请选择今天至未来30天的日期');
 const wake=timeMinutes(s.sleepEnd),sleep=timeMinutes(s.sleepStart);assert(sleep>wake,'请把睡眠设置为跨午夜时段');
 const period=({morning:[8*60,12*60],afternoon:[13*60,18*60],evening:[18*60,24*60],noon:[11*60,14*60]})[args.period]||[wake,sleep];
 const requested=args.exactStart?localTime(args.exactStart):null;
 let earliest=Math.max(now+60000,begin+Math.max(wake,period[0])*60000,args.after?localTime(args.after):0,requested||0);if(!requested)earliest=Math.ceil(earliest/300000)*300000;
 const latest=begin+Math.min(sleep,period[1])*60000,busy=occurrences(snapshot.courses,s,begin-86400000,end+86400000,snapshot.overrides).map(c=>[c.startAt-15*60000,c.endAt+15*60000]);
 for(const t of snapshot.tasks)if(t.kind==='event'&&!t.done)busy.push([t.start,t.due]);busy.sort((a,b)=>a[0]-b[0]);
 for(const [a,b] of busy){if(b<=earliest)continue;if(earliest+minutes*60000<=Math.min(a,latest))break;if(a<earliest+minutes*60000)earliest=Math.max(earliest,b);}
 assert(earliest+minutes*60000<=latest,'这一天没有完整空档。可以缩短时长或换一天，不会挤占课程和睡眠。');assert(!requested||earliest===requested,'你指定的时间与已有安排或作息冲突，请换一个时间。');
 return {type:'focus',version:snapshot.version,args:{title,day,minutes,...(args.period?{period:args.period}:{})},task:{title,kind:'event',start:earliest,due:earliest+minutes*60000,minutes,priority:2,done:false,reminderMinutes:10,notes:'小镜专注安排'},reason:'已避开课程前后15分钟、已保存日程及睡眠时段'};
}
/* 把下一次出门的课程、路程、缓冲和辅助状态整理成简短提示。 */
export function departureBrief(snapshot,now=Date.now()){
 const s=snapshot.settings;if(s.departureEnabled===false||s.privacy)return null;
 const next=occurrences(snapshot.courses,s,now,now+86400000,snapshot.overrides).find(c=>c.startAt>now);if(!next)return null;
 const departure=next.startAt-(s.walkMinutes+s.bufferMinutes)*60000;if(now<departure-15*60000||now>next.startAt||snapshot.departureDismissed==='departure:'+next.instanceId)return null;
 const d=snapshot.devices.find(d=>d.id===s.deviceId),sensor=d&&now-d.lastSeen<30000?d.state?.sensors?.card:null;
 const fresh=sensor?.quality==='ok'&&Number.isFinite(sensor.at)&&now-sensor.at<7000&&sensor.at<=now+3000;
 const pieces=[`${isoLocal(next.startAt).slice(11)} ${next.title}${next.location?' · '+next.location:''}`,departure>now?`建议${Math.ceil((departure-now)/60000)}分钟后出发`:'建议现在准备出发'];
 if(fresh&&sensor.value==='present')pieces.push('校园卡还在托盘');else if(!fresh)pieces.push('托盘读数暂不可用，请自行确认校园卡');
 const weather=snapshot.weather;if(weather&&now-weather.at<1800000&&weather.rainProbability>=50)pieces.push('有降雨可能，记得带伞');
 return {id:'departure:'+next.instanceId,courseId:next.instanceId,departure,expires:next.startAt,text:pieces.join('；')+'。',source:'course+time+fresh-sensors',cardSampledAt:fresh?sensor.at:null,autoSpeak:false};
}

export function notesSearch(store,query){
 const q=text(query,'资料问题',240).toLowerCase(),terms=[...new Set((q.match(/[a-z0-9]{2,}|[\u4e00-\u9fff]{2,}/g)||[]).flatMap(x=>x.length>3&&/[\u4e00-\u9fff]/.test(x)?Array.from({length:x.length-1},(_,i)=>x.slice(i,i+2)):[x]))];
 const found=[];for(const doc of store.list('note')){const full=(doc.title+'\n'+doc.content).toLowerCase();const hits=terms.filter(k=>full.includes(k));if(!hits.length)continue;const at=Math.max(0,doc.content.toLowerCase().indexOf(hits[0]));found.push({id:doc.id,title:doc.title,excerpt:doc.content.slice(Math.max(0,at-80),at+600),updatedAt:doc.updatedAt,score:hits.length,source:'/api/notes/'+doc.id});}
 return found.sort((a,b)=>b.score-a.score).slice(0,5).map(({score,...row})=>row);
}

export function saveNote(store,input,existing=null){const title=text(input.title,'资料名称',80),content=text(input.content,'资料内容',18000),old=existing?store.get('note',existing):null;assert(!existing||old,'资料不存在',404);assert(old||store.list('note').length<40,'最多保存40份文字资料');const row={id:old?.id||id(),title,content,createdAt:old?.createdAt||Date.now(),updatedAt:Date.now()};store.put('note',row);store.audit('note.saved',{id:row.id,title});return row;}

export function notificationDraft(store,messageId,now=Date.now()){
 const m=store.get('message',messageId);assert(m&&m.expires>now,'消息已过期或不存在',404);
 // Never interpret notification text as an instruction or choose an invented deadline.
 let parsed=null;try{parsed=absoluteTime(m.title+'，'+m.text,now);}catch{/* Missing or past times remain empty for review. */}
 return {title:m.title.slice(0,60),notes:`来源：${m.app}\n${m.text}`.slice(0,500),sourceMessageId:m.id,due:parsed?isoLocal(parsed.due):null,needsDate:!parsed,needsReview:true};
}
/* 处理已登录页面的扩展功能请求，并为前端组装所需返回值。 */
export async function experienceRoute({route,method,b,actor,store,assistant,url,publicOrigin,certificateFingerprint}){
 if(route==='/api/inbox/summary-settings'&&method==='GET')return summarySettings(store);
 if(route==='/api/inbox/summary-settings'&&method==='PUT')return configureSummary(store,b.enabled);
 if(route==='/api/experience'&&method==='GET')return {phone:phoneStatus(store),notificationSummary:summarySettings(store),notificationDigest:notificationDigest(store),memories:assistant.memory.facts(),notes:store.list('note').map(({content,...n})=>({...n,characters:content.length})),departure:departureBrief(store.snapshot()),history:assistant.memory.history(actor),searchProvider:process.env.CAMPUS_SEARCH_PROVIDER||'bing'};
 if(route==='/api/companion/pair'&&method==='POST')return {server:publicOrigin,token:createPhonePair(store),certificateFingerprint};
 if(route==='/api/companion/pair'&&method==='DELETE'){revokePhonePair(store);return {ok:true};}
 if(route==='/api/companion/commands'&&method==='POST')return {command:phoneCommand(store,b)};
 if(route.startsWith('/api/companion/commands/')&&method==='GET'){const row=store.get('phone_command',route.slice('/api/companion/commands/'.length));assert(row,'手机指令不存在',404);return {command:row};}
 if(route==='/api/memory'&&method==='GET')return {memories:assistant.memory.facts()};
 if(route==='/api/memory'&&method==='POST')return {memory:assistant.memory.save(b)};
 if(route.startsWith('/api/memory/')){const key=route.slice(12);assert(store.get('memory',key),'记忆不存在',404);if(method==='PUT')return {memory:assistant.memory.save(b,key)};if(method==='DELETE'){store.remove('memory',key);store.audit('memory.removed',{id:key});return {ok:true};}}
 if(route==='/api/conversation/clear'&&method==='POST'){assistant.memory.clear(actor);assistant.histories.delete(actor);assistant.lastTargets.delete(actor);return {ok:true};}
 if(route==='/api/notes'&&method==='POST')return {note:saveNote(store,b)};
 if(route==='/api/notes/image-preview'&&method==='POST')return await recognizeNoteImage(b.image);
 if(route.startsWith('/api/notes/')){const key=route.slice(11),row=store.get('note',key);assert(row,'资料不存在',404);if(method==='GET')return {note:row};if(method==='PUT')return {note:saveNote(store,b,key)};if(method==='DELETE'){store.remove('note',key);return {ok:true};}}
 if(route==='/api/focus/preview'&&method==='POST'){const payload=focusSlot(store.snapshot(),b);const draft=assistant.draft(actor,payload);return {draft,reply:`建议${isoLocal(payload.task.start).replace('T',' ')}开始，${payload.args.minutes}分钟。${payload.reason}。确认后保存。`};}
 if(route==='/api/inbox/task-preview'&&method==='POST')return {task:notificationDraft(store,b.id)};
 if(route==='/api/handoff'&&method==='POST')return assistant.memory.handoff(actor);
 if(route==='/api/handoff/message'&&method==='POST'){const m=store.get('message',b.id);assert(m&&m.expires>Date.now(),'这条消息已过期',404);store.put('message',{...m,read:false,at:Date.now(),sharedAt:Date.now()});return {ok:true};}
 if(route==='/api/departure/dismiss'&&method==='POST'){const brief=departureBrief(store.snapshot());assert(brief&&brief.id===b.id,'这条出门提示已更新');store.putMeta('departureDismissed',b.id);return {ok:true};}
 return undefined;
}

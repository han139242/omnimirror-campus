/* 把手动课表、CSV 和 ICS 归一成系统内部课程，再根据学期、教学周和调课展开实际课次。 */ import { createHash } from 'node:crypto';
import { assert,text,timeMinutes,dayLocal,AppError } from './common.mjs';
const hash=s=>createHash('sha256').update(s).digest('hex').slice(0,24);
export function csvRows(raw){assert(typeof raw==='string'&&Buffer.byteLength(raw)<=2097152,'文件超过2MB或内容无效');raw=raw.replace(/^\uFEFF/,'');const rows=[];let row=[],field='',quoted=false;for(let i=0;i<raw.length;i++){const c=raw[i];if(c==='"'){if(quoted&&raw[i+1]==='"'){field+='"';i++;}else if(!quoted&&field)throw new AppError('CSV引号位置错误');else quoted=!quoted;}else if(c===','&&!quoted){row.push(field);field='';}else if((c==='\n'||c==='\r')&&!quoted){if(c==='\r'&&raw[i+1]==='\n')i++;row.push(field);if(row.some(x=>x.trim()))rows.push(row);row=[];field='';}else field+=c;}assert(!quoted,'CSV有未闭合引号');row.push(field);if(row.some(x=>x.trim()))rows.push(row);assert(rows.length<=201,'最多导入200条课程');return rows;}
export function weeks(v){const result=new Set();for(const part of String(v).split(/[，,]/)){const m=part.trim().match(/^(\d{1,2})(?:-(\d{1,2}))?$/);assert(m,'周次请填1-16或1,3,5等');const a=Number(m[1]),b=Number(m[2]||m[1]);assert(a>=1&&b>=a&&b<=30,'周次范围为1–30');for(let n=a;n<=b;n++)result.add(n);}return[...result].sort((a,b)=>a-b);}
export function manualCourse(v){const reminder=Number(v.reminder_minutes??15);assert(Number.isInteger(reminder)&&reminder>=0&&reminder<=1440,'课程提前提醒应为0–1440分钟');const start=timeMinutes(v.start_time),end=timeMinutes(v.end_time),weekday=Number(v.weekday);assert(end>start,'课程结束须晚于开始');assert(weekday>=1&&weekday<=7&&Number.isInteger(weekday),'星期应为1–7');const code=text(v.course_code,'课程代码',60);return{id:hash(`csv:${code}:${weekday}:${v.start_time}`),course_code:code,title:text(v.title,'课程名',100),weekday,start,end,location:String(v.location||'').trim().slice(0,100),weeks:weeks(v.weeks),teacher:String(v.teacher||'').trim().slice(0,60),reminderMinutes:reminder,source:'csv'};}
export function parseCSV(raw){const [head,...rows]=csvRows(raw);assert(head&&rows.length,'文件没有课程');const required=['course_code','title','weekday','start_time','end_time','location','weeks'];assert(required.every(k=>head.includes(k)),'表头不匹配，请使用提供的模板');const parsed=[],errors=[];for(let i=0;i<rows.length;i++){try{assert(rows[i].length===head.length,'列数与表头不一致');parsed.push(manualCourse(Object.fromEntries(head.map((k,n)=>[k.trim(),rows[i][n]]))));}catch(e){errors.push({row:i+2,message:e.message});}}assert(!errors.length,errors.map(e=>`第${e.row}行：${e.message}`).join('；'));assert(new Set(parsed.map(c=>c.id)).size===parsed.length,'文件内有重复课程，请先合并周次');return parsed;}
/* 导入带日历规则的课程，先解析时区和重复事件，再生成预览数据。 */ export async function parseICS(raw,settings,current=[]){
 let ICAL;
 try{ICAL=(await import('ical.js')).default;}catch{throw new AppError('ICS解析依赖尚未安装；现在可使用CSV或手动录入。',503);}
 assert(Buffer.byteLength(raw)<=2097152,'ICS超过2MB');
 assert(settings.semesterStart,'请先设置第1周周一日期');
 let component;
 try{component=new ICAL.Component(ICAL.parse(raw));}catch{throw new AppError('ICS文件无法解析');}
 assert(component.name==='vcalendar','文件缺少VCALENDAR');
 for(const zone of component.getAllSubcomponents('vtimezone'))ICAL.TimezoneService.register(zone.getFirstPropertyValue('tzid'),new ICAL.Timezone(zone));
 const start=Date.parse(settings.semesterStart+'T00:00:00+08:00'),end=start+210*86400000;
 const result=[],base=new Map(),exceptions=[],cancelled=[];
 const time=t=>{
  assert(t,'日历时间缺失');const tz=t.zone?.tzid;
  if(!t.isDate&&tz!=='floating'&&tz!=='UTC'&&tz!=='Asia/Shanghai')assert(ICAL.TimezoneService.has(tz),'不支持的时区：'+tz);
  if(t.isDate||tz==='floating'||tz==='Asia/Shanghai')return Date.parse(`${t.year}-${String(t.month).padStart(2,'0')}-${String(t.day).padStart(2,'0')}T${String(t.hour||0).padStart(2,'0')}:${String(t.minute||0).padStart(2,'0')}:${String(t.second||0).padStart(2,'0')}+08:00`);
  return t.toJSDate().getTime();
 };
 const components=component.getAllSubcomponents('vevent');assert(components.length<=2000,'日历事件超过2000条');
 for(const c of components)for(const p of c.getAllProperties()){
  assert(!(p.name==='recurrence-id'&&p.getParameter('range')),'暂不支持从某课次起调整全部后续课程；请导出完整更新课表。');
  const tz=p.getParameter('tzid');
  if(tz&&!['Asia/Shanghai','UTC'].includes(tz))assert(ICAL.TimezoneService.has(tz),'不支持的时区：'+tz);
 }
 for(const c of components){
  const uid=c.getFirstPropertyValue('uid');assert(uid,'ICS事件缺少UID');
  if(c.getFirstPropertyValue('status')==='CANCELLED'){
   const original=c.getFirstPropertyValue('recurrence-id'),scope=original?'instance':'series';
   const key=original?hash(`ics:${uid}:${time(original)}`):hash(`cancel:${uid}`);
   assert(current.some(x=>x.uid===uid)||components.some(x=>x!==c&&x.getFirstPropertyValue('uid')===uid),'取消通知没有对应的已导入课程');
   cancelled.push({id:key,uid,source:'ics',cancelled:true,cancelScope:scope,originalAt:original?time(original):null,title:c.getFirstPropertyValue('summary')||current.find(x=>x.uid===uid)?.title||'取消课程'});
   continue;
  }
  const e=new ICAL.Event(c);assert(e.startDate&&!e.startDate.isDate,'课程需要开始时间；全天事件不能当课程');
  if(e.isRecurrenceException())exceptions.push(e);else{assert(!base.has(uid),'ICS含重复UID');base.set(uid,e);}
 }
 for(const e of exceptions){assert(base.has(e.uid),'调课缺少原课程系列，请导出完整课表后导入');base.get(e.uid).relateException(e);}
 for(const e of base.values()){
  const rule=e.component.getFirstPropertyValue('rrule');if(rule)assert(['WEEKLY','DAILY'].includes(rule.freq),'第一版仅支持每日/每周重复课程');
  let count=0;const iterator=e.iterator();
  for(let next=iterator.next();next;next=iterator.next()){
   if(++count>2500)throw new AppError('重复规则超过处理上限');
   const original=time(next);if(original>=end)break;if(original<start)continue;
   const occurrence=e.getOccurrenceDetails(next),item=occurrence.item;
   const begins=time(occurrence.startDate),ends=time(occurrence.endDate);
   assert(ends>begins&&ends-begins<=86400000,'ICS课程时长无效');if(begins<start||begins>=end)continue;
   result.push({id:hash(`ics:${e.uid}:${original}`),title:text(item.summary||e.summary,'课程名',100),location:String(item.location||e.location||'').slice(0,100),source:'ics',uid:e.uid,startAt:begins,endAt:ends,date:dayLocal(begins),originalAt:original});
   assert(result.length<=2000,'展开课程超过2000次');if(!e.isRecurring())break;
  }
 }
 const cancelledIds=new Set(cancelled.filter(c=>c.cancelScope==='instance').map(c=>c.id)),cancelledSeries=new Set(cancelled.filter(c=>c.cancelScope==='series').map(c=>c.uid));
 const incoming=result.filter(c=>!cancelledIds.has(c.id)&&!cancelledSeries.has(c.uid));incoming.push(...cancelled);
 assert(incoming.length,'学期范围内没有课程');return incoming;
}
/* 按教学周展开课程，并将停课或改期覆盖到指定的真实课次。 */
export function occurrences(courses,settings,from,to,overrides=[]){
 const out=[],changes=new Map(overrides.map(o=>[o.id,o]));
 for(const c of courses){
  if(c.source==='ics'){out.push({...c,instanceId:c.id});continue;}
  if(!settings.semesterStart)continue;
  const base=Date.parse(settings.semesterStart+'T00:00:00+08:00');
  for(const week of c.weeks){const day=base+((week-1)*7+c.weekday-1)*86400000;out.push({...c,startAt:day+c.start*60000,endAt:day+c.end*60000,week,date:dayLocal(day),instanceId:`${c.id}:${week}`});}
 }
 return out.map(c=>({...c,...changes.get(c.instanceId),id:c.id,instanceId:c.instanceId})).filter(c=>!c.cancelled&&c.startAt>=from&&c.startAt<to).sort((a,b)=>a.startAt-b.startAt);
}
/* 比较新旧课程，生成用于导入预览的区别。 */ export function importDiff(incoming,current){
 const old=new Map(current.map(c=>[c.id,c])),ids=new Set(incoming.filter(c=>!c.cancelled).map(c=>c.id)),uids=new Set(incoming.filter(c=>c.source==='ics'&&(!c.cancelled||c.cancelScope==='series')).map(c=>c.uid));
 let added=0,updated=0,unchanged=0;
 for(const c of incoming.filter(c=>!c.cancelled)){const o=old.get(c.id);if(!o)added++;else if(JSON.stringify(o)===JSON.stringify(c))unchanged++;else updated++;}
 const cancelledIds=new Set(incoming.filter(c=>c.cancelled&&c.cancelScope==='instance').map(c=>c.id));const removed=current.filter(c=>c.source==='ics'&&((uids.has(c.uid)&&!ids.has(c.id))||cancelledIds.has(c.id))).length;
 return{added,updated,unchanged,removed};
}

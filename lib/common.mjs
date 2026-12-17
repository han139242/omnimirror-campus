/* 共享的错误、字段和时间校验。后台各路由统一复用这里的输入规则。 */ import { randomUUID } from 'node:crypto';
export class AppError extends Error { constructor(message,status=400){super(message);this.status=status;} }
export const id=()=>randomUUID();
export const assert=(condition,message,status=400)=>{if(!condition)throw new AppError(message,status);};
/* 验证字符串的类型和长度，防止非法字段一路进入业务存储。 */ export function text(value,label,max=120){assert(typeof value==='string',`${label}应为文字`);value=value.trim();assert(value&&value.length<=max,`${label}不能为空，最多${max}字`);return value;}
export const optionalText=(value,max=500)=>typeof value==='string'?value.trim().slice(0,max):'';
export function localTime(value,label='时间') { assert(typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value),`${label}格式不正确`);const n=Date.parse(value+':00+08:00');assert(Number.isFinite(n)&&new Date(n+28800000).toISOString().slice(0,16)===value,`${label}无效`);return n; }
export const isoLocal=millis=>new Date(millis+28800000).toISOString().slice(0,16);
export const dayLocal=millis=>isoLocal(millis).slice(0,10);
export const displayTime=millis=>isoLocal(millis).replace('T',' ');
export function timeMinutes(v){assert(typeof v==='string'&&/^([01]\d|2[0-3]):[0-5]\d$/.test(v),'时间应为HH:mm');return Number(v.slice(0,2))*60+Number(v.slice(3));}
/* 把任务字段转为数据库允许的形状，并验证必需的标题及日期。 */ export function validateTask(v){const minutes=v.minutes===null||v.minutes===undefined||v.minutes===''?null:Number(v.minutes);const priority=Number(v.priority??2),reminderMinutes=Number(v.reminderMinutes??30);assert(minutes===null||(Number.isInteger(minutes)&&minutes>=5&&minutes<=480),'预计用时应为5–480分钟');assert(Number.isInteger(priority)&&priority>=1&&priority<=3,'优先级无效');assert(Number.isInteger(reminderMinutes)&&reminderMinutes>=0&&reminderMinutes<=10080,'提醒时间应为0–10080分钟');return{title:text(v.title,'任务',60),due:localTime(v.due,'截止时间'),kind:['task','event'].includes(v.kind)?v.kind:'task',start:v.kind==='event'?localTime(v.start,'开始时间'):null,minutes,priority,reminderMinutes,notes:optionalText(v.notes),private:!!v.private,done:!!v.done};}

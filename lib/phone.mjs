import { randomBytes,createHash,timingSafeEqual } from 'node:crypto';
import { assert,text } from './common.mjs';
import { receiveMessage,dismissPhoneNotification } from './inbox.mjs';
/* 手机伴侣与平台同步。保存配对信息、手机当前状态、待执行动作及其回执。 */
const digest=s=>createHash('sha256').update(s).digest('hex');
export const PHONE_DEPARTURE_ID_PREFIX='phone_departure_';
const departureId=new RegExp(`^${PHONE_DEPARTURE_ID_PREFIX}[a-f0-9]{48}$`);
export function revokePhonePair(store){for(const row of store.list('phone_command'))if(row.state==='pending')store.put('phone_command',{...row,state:'expired',expires:Date.now()-1,revokedAt:Date.now()});store.putMeta('phonePair',null);store.putMeta('phoneState',null);}
export function createPhonePair(store){revokePhonePair(store);const token='comp_'+randomBytes(32).toString('hex');store.putMeta('phonePair',{hash:digest(token),at:Date.now()});return token;}
export function phoneAuth(store,header){const token=String(header||'').replace(/^Bearer /,''),expected=store.meta('phonePair')?.hash;assert(expected&&/^comp_[a-f0-9]{64}$/.test(token),'手机连接无效',401);assert(timingSafeEqual(Buffer.from(digest(token)),Buffer.from(expected)),'手机连接无效',401);}
export function phoneStatus(store,now=Date.now()){const state=store.meta('phoneState');return {paired:!!store.meta('phonePair'),online:!!state&&now-state.receivedAt<45000,state,actions:['find_phone','open_app','notify'],note:'仅已安装并启用伴侣后在线；系统阻止操作时保留失败回执。'};}
/* 把允许的通知或控制动作加入手机队列，并记录本次命令的有效期。 */ export function phoneCommand(store,b,{now=Date.now(),departureReminder=null}={}){const action=b.action;assert(['find_phone','open_app','notify'].includes(action),'不支持这个手机动作');assert(phoneStatus(store,now).online,'手机伴侣尚未在线，请先安装并开启连接。',503);const requestId=b.requestId;assert(/^[a-zA-Z0-9_-]{8,80}$/.test(requestId||'')&&departureId.test(requestId)===!!departureReminder,'请求编号无效');let params={};
 if(action==='open_app'){assert(typeof b.packageName==='string'&&/^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+$/i.test(b.packageName),'应用包名无效');params={packageName:b.packageName};}
 if(action==='notify')params={text:text(b.text,'发送内容',240)};
 const old=store.get('phone_command',requestId);if(old){assert(old.action===action&&JSON.stringify(old.params)===JSON.stringify(params),'请求编号已用于其他手机动作',409);return old;}
 const expires=Math.min(now+30000,departureReminder?.validUntil??Infinity);
 const row={id:requestId,commandId:requestId,action,params,state:'pending',createdAt:now,expires,result:null};
 if(departureReminder)row.departureReminder=departureReminder;
 store.put('phone_command',row);store.audit('phone.command',{id:row.id,action});return row;
}
/* 处理手机每轮上报的连接状态、通知、回执，并返回尚待执行的手机动作。 */ export function phoneSync(store,b,{beforeCommands}={}){
 const now=Date.now();
 assert(Number.isFinite(b.sampledAt)&&Math.abs(now-b.sampledAt)<120000,'手机时间相差较大，请开启自动校时');assert(typeof b.name==='string'&&b.name.length<=80,'手机名称无效');assert(b.battery===null||Number.isInteger(b.battery)&&b.battery>=0&&b.battery<=100,'手机电量无效');
 const notifications=b.notifications||[];assert(Array.isArray(notifications)&&notifications.length<=10,'每次最多同步10条通知');assert(Array.isArray(b.acks||[])&&(b.acks||[]).length<=10,'每次最多提交10条回执');
 for(const notification of notifications){
  if(notification?.event==='dismissed')dismissPhoneNotification(store,notification);
  else receiveMessage(store,notification,{preserveUpdates:true});
 }
 for(const ack of b.acks||[]){
  assert(typeof ack?.id==='string'&&typeof ack.ok==='boolean'&&Number.isFinite(ack.at),'手机回执无效');
  const row=store.get('phone_command',ack.id);
  // An offline companion can resend an acknowledgement after retention cleanup.
  if(!row&&departureId.test(ack.id))continue;
  assert(row,'手机回执无效');
  if(!row.result){const result={ok:ack.ok,at:ack.at,reply:String(ack.reply||'').slice(0,240)};store.put('phone_command',{...row,state:result.ok?'executed':'failed',result,receivedAt:now});store.audit('phone.ack',{id:row.id,...result});}
 }
 assert(b.queueDropped===undefined||Number.isInteger(b.queueDropped)&&b.queueDropped>=0,'手机缓冲统计无效');store.putMeta('phoneState',{name:b.name,battery:b.battery,sampledAt:b.sampledAt,receivedAt:now,notificationsEnabled:!!b.notificationsEnabled,queueDropped:b.queueDropped||0});
 beforeCommands?.(now);
 const commands=[];for(const row of store.list('phone_command')){if(row.state!=='pending')continue;if(row.expires<now)store.put('phone_command',{...row,state:'expired'});else commands.push(row);}return {ok:true,commands:commands.slice(0,5),at:now};
}

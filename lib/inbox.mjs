/* 小镜收件箱。负责接收去重、已读或移除、保留时效及手机回传处理。 */ import { createHash,randomBytes,timingSafeEqual } from 'node:crypto';
import { assert,id,text } from './common.mjs';
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const deletedReceiptsKey='deletedPhoneNotificationReceipts';
const messageLifetime=86400000;
export function inbox(store){return store.list('message').filter(m=>m.expires>Date.now()).sort((a,b)=>b.at-a.at).slice(0,40);}
export function relayStatus(store){const s=store.meta('notificationRelay');return{enabled:!!s?.hash,created:s?.created||null};}
export function createRelay(store){const token=randomBytes(24).toString('hex');store.putMeta('notificationRelay',{hash:createHash('sha256').update(token).digest('hex'),created:Date.now()});return token;}
export function relayAuth(store,header){const expected=store.meta('notificationRelay')?.hash,token=String(header||'').replace(/^Bearer /,'');assert(expected&&token.length===48,'通知连接无效',401);const a=Buffer.from(createHash('sha256').update(token).digest('hex')),b=Buffer.from(expected);assert(a.length===b.length&&timingSafeEqual(a,b),'通知连接无效',401);}
/* 按确切编号移除一条通知，并记住已处理的原投递编号以抵挡手机重传。 */ export function deleteInboxMessage(store,messageId){
 assert(typeof messageId==='string'&&uuid.test(messageId),'消息编号无效');
 const message=store.get('message',messageId);
 assert(message,'消息不存在',404);
 const receipts=(message.notificationReceiptIds||[]).filter(receipt=>typeof receipt==='string'&&uuid.test(receipt)).slice(-32);
 if(!receipts.length){store.remove('message',messageId);return;}
 // Keep only delivery IDs, so a lost phone upload response cannot restore deleted content.
 const now=Date.now();
 const retained=new Map(Object.entries(store.meta(deletedReceiptsKey)||{}).filter(([,expires])=>expires>now));
 for(const receipt of receipts){const key=receipt.toLowerCase();retained.delete(key);retained.set(key,now+messageLifetime);}
 store.db.exec('BEGIN IMMEDIATE');
 try{
  store.putMeta(deletedReceiptsKey,Object.fromEntries([...retained].slice(-1280)));
  store.remove('message',messageId);
  store.db.exec('COMMIT');
 }catch(error){store.db.exec('ROLLBACK');throw error;}
}
/* 规范标题、来源、正文和片段。相同应用及通知键可能更新同一记录。 */
export function receiveMessage(store,b,{preserveUpdates=false}={}){
 const now=Date.now();
 assert(b&&typeof b==='object'&&!Array.isArray(b),'消息格式无效');
 const app=text(b.app||'手机','应用',80),title=text(b.title||'新消息','标题',120),content=String(b.text||'').slice(0,2000).trim();
 const key=String(b.key||'').slice(0,200),previous=key?inbox(store).find(m=>m.app===app&&m.key===key):null;
 const captureId=preserveUpdates&&typeof b._queueId==='string'&&uuid.test(b._queueId)?b._queueId:null;
 if(captureId&&store.meta(deletedReceiptsKey)?.[captureId.toLowerCase()]>now)return null;
 const postedAt=preserveUpdates&&Number.isSafeInteger(b.postedAt)&&b.postedAt>0?b.postedAt:null;
 const message={id:previous?.id||id(),app,title,text:content,key,at:now,expires:now+messageLifetime,read:false};
 if(preserveUpdates){
  const received=previous?.notificationReceiptIds||[];
  if(captureId&&received.includes(captureId))return previous;
  if(postedAt&&previous?.phonePostedAt>postedAt)return previous;
  const notificationReceiptIds=captureId?[...received,captureId].slice(-32):received;
  if(notificationReceiptIds.length)message.notificationReceiptIds=notificationReceiptIds;
  message.capturedAt=now;
  if(postedAt)message.phonePostedAt=postedAt;
  if(previous){
   if(previous.title===title&&previous.text===content){
    const updated={...previous};
    if(captureId)updated.notificationReceiptIds=notificationReceiptIds;
    if(postedAt)updated.phonePostedAt=postedAt;
    if(postedAt&&postedAt!==previous.phonePostedAt&&previous.read){
     Object.assign(updated,{read:false,at:now,capturedAt:now,expires:message.expires});
    }
    if(captureId||postedAt)store.put('message',updated);
    return updated;
   }
   const prior={at:previous.capturedAt??previous.at,title:previous.title,text:previous.text};
   message.recentUpdates=[...(previous.recentUpdates||[]),prior].filter(item=>item.at>now-86400000).slice(-6);
  }
 }
 store.put('message',message);
 const visibleIds=new Set(inbox(store).map(m=>m.id));
 for(const m of store.list('message'))if(!visibleIds.has(m.id))store.remove('message',m.id);
 return message;
}

export function dismissPhoneNotification(store,update){
 const {app,key,postedAt}=update;
 if(typeof app!=='string'||typeof key!=='string'||!key||!Number.isSafeInteger(postedAt)||postedAt<=0)return;
 const message=inbox(store).find(m=>m.app===app&&m.key===key.slice(0,200));
 if(message&&!message.read&&message.phonePostedAt===postedAt)store.put('message',{...message,read:true});
}

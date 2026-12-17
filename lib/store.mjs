/* 云端 SQLite 存储。管理设置、课程与待办、设备状态和命令，传输台账由 transport.mjs 管理。 */ import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { AppError,id } from './common.mjs';
import { initTransport,recordHop } from './transport.mjs';
const defaults={semesterStart:null,walkMinutes:10,bufferMinutes:5,sleepStart:'23:00',sleepEnd:'08:00',quietStart:'23:00',quietEnd:'07:00',privacy:false,deviceId:'magicmirror-pi',latitude:36.07,longitude:120.38,location:'青岛'};
/* 统一保存对象与命令及审计事件，把数据库记录转成平台状态快照。 */ export class Store {
  constructor(file){mkdirSync(dirname(file),{recursive:true});this.db=new DatabaseSync(file);this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000;');this.db.exec(`CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);CREATE TABLE IF NOT EXISTS objects(type TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(type,id));CREATE TABLE IF NOT EXISTS commands(id TEXT PRIMARY KEY,device TEXT NOT NULL,state TEXT NOT NULL,data TEXT NOT NULL,created INTEGER NOT NULL,expires INTEGER NOT NULL,result TEXT);CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,kind TEXT NOT NULL,data TEXT NOT NULL);`);initTransport(this.db);if(!this.meta('settings'))this.putMeta('settings',defaults);if(this.meta('version')===null)this.putMeta('version',1);}
  meta(k){const r=this.db.prepare('SELECT value FROM meta WHERE key=?').get(k);return r?JSON.parse(r.value):null;}
  putMeta(k,v){
    this.db.prepare('INSERT INTO meta(key,value)VALUES(?,?)ON CONFLICT(key)DO UPDATE SET value=excluded.value').run(k,JSON.stringify(v));
    if(k==='settings')this.onSettingsChange?.(v);
  }
  list(type){return this.db.prepare('SELECT data FROM objects WHERE type=? ORDER BY id').all(type).map(r=>JSON.parse(r.data));}
  get(type,key){const r=this.db.prepare('SELECT data FROM objects WHERE type=? AND id=?').get(type,key);return r?JSON.parse(r.data):null;}
  put(type,v){this.db.prepare('INSERT INTO objects(type,id,data)VALUES(?,?,?)ON CONFLICT(type,id)DO UPDATE SET data=excluded.data').run(type,v.id,JSON.stringify(v));return v;}
  remove(type,key){this.db.prepare('DELETE FROM objects WHERE type=? AND id=?').run(type,key);}
  audit(kind,data){this.db.prepare('INSERT INTO audit(at,kind,data)VALUES(?,?,?)').run(Date.now(),kind,JSON.stringify(data));}
  /* 计划修改先核对客户端版本，再事务提交。另一端已保存新版本时要求刷新。 */ change(version,fn){this.db.exec('BEGIN IMMEDIATE');try{const current=this.meta('version');if(Number(version)!==current)throw new AppError('计划已被另一处修改，请刷新后再保存。',409);const result=fn();this.putMeta('version',current+1);this.db.exec('COMMIT');return result;}catch(e){this.db.exec('ROLLBACK');throw e;}}
  /* 同一个请求编号只对应同一设备、动作和参数。重复提交复用已有记录，冲突时拒绝。 */ command(device,action,params={},requestId=null){if(requestId!==null&&(!/^[a-zA-Z0-9_-]{8,80}$/.test(requestId)||typeof requestId!=='string'))throw new AppError('请求编号无效');params=Object.fromEntries(Object.entries(params).sort(([a],[b])=>a.localeCompare(b)));const key=requestId||id(),old=this.db.prepare('SELECT * FROM commands WHERE id=?').get(key);if(old){const previous=JSON.parse(old.data);if(old.device!==device||previous.action!==action||JSON.stringify(previous.params)!==JSON.stringify(params))throw new AppError('请求编号已用于另一项操作',409);return this.commandView(old);}const seq=(this.meta('platformSeq')||0)+1;this.putMeta('platformSeq',seq);const created=Date.now(),expires=created+30000;const data={id:key,commandId:key,deviceId:device,seq,sampledAt:created,quality:'ok',expiresAt:expires,action,params};this.db.prepare('INSERT INTO commands(id,device,state,data,created,expires)VALUES(?,?,?,?,?,?)').run(key,device,'pending',JSON.stringify(data),created,expires);recordHop(this,key,'platformCreated',created,{deviceId:device,seq});this.audit('command.created',{id:key,action});return{...data,state:'pending',created,expires,result:null};}
  commandView(r){const result=r.result?JSON.parse(r.result):null;return{...JSON.parse(r.data),state:r.state,deliveryStatus:r.state==='expired'&&!result?'timeout':r.state,created:r.created,expires:r.expires,result};}
  commands(device){this.db.prepare("UPDATE commands SET state='expired' WHERE state='pending' AND expires<?").run(Date.now());return this.db.prepare("SELECT * FROM commands WHERE device=? AND state='pending' ORDER BY created").all(device).map(r=>this.commandView(r));}
  /* 回执只能结算对应设备的命令。记录最先到达的终态，后到的重复回执复用这个结果。 */ ack(device,key,result){
    const row=this.db.prepare('SELECT * FROM commands WHERE id=? AND device=?').get(key,device);
    if(!row)throw new AppError('命令不存在',404);
    if(typeof result.ok!=='boolean'||!Number.isFinite(result.at))throw new AppError('执行回执格式无效');
    if(row.result)return this.commandView(row);
    const receivedLate=Date.now()>row.expires,state=result.ok?'executed':result.code==='expired'?'expired':'failed';
    result={...result,receivedLate};
    this.db.prepare('UPDATE commands SET state=?,result=? WHERE id=?').run(state,JSON.stringify(result),key);
    this.audit('command.ack',{id:key,state,receivedLate});
    return this.commandView({...row,state,result:JSON.stringify(result)});
  }
  commandById(key){const r=this.db.prepare('SELECT * FROM commands WHERE id=?').get(key);return r?this.commandView(r):null;}
  snapshot(){this.commands(this.meta('settings').deviceId);return{departureDismissed:this.meta('departureDismissed'),version:this.meta('version'),settings:this.meta('settings'),weather:this.meta('weather'),answer:this.meta('lastAnswer'),tasks:this.list('task'),courses:this.list('course'),overrides:this.list('override'),devices:this.list('device'),messages:this.list('message').filter(m=>m.expires>Date.now()).sort((a,b)=>b.at-a.at).slice(0,40),drafts:this.list('draft'),commands:this.db.prepare('SELECT * FROM commands ORDER BY created DESC LIMIT 12').all().map(r=>this.commandView(r))};}
}

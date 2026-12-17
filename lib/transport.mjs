import { createHash } from 'node:crypto';
import { statfsSync } from 'node:fs';
import { AppError } from './common.mjs';
import { evidenceOrigin,eligibleJson,REAL_UPLINK,EXCLUDED_UPLINK } from './provenance.mjs';
/* 上云与入库台账。MQTT、HTTPS 共用校验、序号去重和证据记录，网页据此查看一帧的完整路径。 */
export const CHANNELS=['telemetry','events','status','commands','acks'];
const ingressMethods=new Set(['mqtt','https','http']);
const qualitySet=new Set(['ok','error','stale','warming','unconfigured','uncalibrated','unstable']);
const SENSOR_HISTORY_AGE_MS = 7 * 86_400_000;
const RETENTION_BATCH = 300;
const MIN_SENSOR_FREE_BYTES = 4 * 2 ** 30;
const RESUME_SENSOR_FREE_BYTES = 5 * 2 ** 30;
/* 低磁盘空间时暂停接收高频历史，让命令回执和设备状态仍有写入空间。 */
export function createSensorHistoryGuard(path, stat = statfsSync, now = () => performance.now()) {
  let room = true, checkAfter = -Infinity;
  return () => {
    const at = now();
    if (at < checkAfter) return room;
    checkAfter = at + 5000;
    try {
      const {bavail, bsize} = stat(path);
      const threshold = room ? MIN_SENSOR_FREE_BYTES : RESUME_SENSOR_FREE_BYTES;
      room = Number(bavail) * Number(bsize) >= threshold;
    } catch {
      room = false;
    }
    return room;
  };
}
/* 建立上行帧、设备心跳、下行链路和验收证据表及查询索引。 */ export function initTransport(db){
  db.function('campus_evidence_eligible',{deterministic:true},eligibleJson);
  db.exec(`CREATE TABLE IF NOT EXISTS uplink(
    deviceId TEXT NOT NULL, seq INTEGER NOT NULL, channel TEXT NOT NULL,
    sampledAt INTEGER NOT NULL, receivedAt INTEGER NOT NULL, persistedAt INTEGER NOT NULL,
    quality TEXT NOT NULL, digest TEXT NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY(deviceId,seq));
    CREATE INDEX IF NOT EXISTS uplink_time ON uplink(deviceId,channel,sampledAt);
    CREATE TABLE IF NOT EXISTS device_status(deviceId TEXT PRIMARY KEY,
    sampledAt INTEGER NOT NULL, receivedAt INTEGER NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS command_hops(commandId TEXT NOT NULL,hop TEXT NOT NULL,
    at INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(commandId,hop));`);
  // Ordinary indexes keep generic SQLite integrity checks and external tools usable.
  // A classifier change must invalidate/rebuild this derived cache, not raw evidence.
  db.exec(`CREATE TABLE IF NOT EXISTS uplink_evidence(
    deviceId TEXT NOT NULL,seq INTEGER NOT NULL,eligible INTEGER NOT NULL CHECK(eligible IN (0,1)),
    PRIMARY KEY(deviceId,seq));
    CREATE TABLE IF NOT EXISTS uplink_ingress(
      deviceId TEXT NOT NULL,seq INTEGER NOT NULL,transport TEXT NOT NULL,
      PRIMARY KEY(deviceId,seq));
    CREATE INDEX IF NOT EXISTS uplink_channel_cover ON uplink(deviceId,channel,sampledAt DESC,seq DESC);
    CREATE INDEX IF NOT EXISTS uplink_received ON uplink(deviceId,channel,receivedAt,seq);
    CREATE TRIGGER IF NOT EXISTS uplink_evidence_insert AFTER INSERT ON uplink BEGIN
      DELETE FROM uplink_evidence WHERE deviceId=NEW.deviceId AND seq=NEW.seq; END;
    CREATE TRIGGER IF NOT EXISTS uplink_evidence_update AFTER UPDATE ON uplink BEGIN
      DELETE FROM uplink_evidence WHERE (deviceId=OLD.deviceId AND seq=OLD.seq) OR (deviceId=NEW.deviceId AND seq=NEW.seq); END;
    CREATE TRIGGER IF NOT EXISTS uplink_evidence_delete AFTER DELETE ON uplink BEGIN
      DELETE FROM uplink_evidence WHERE deviceId=OLD.deviceId AND seq=OLD.seq; END;
    CREATE TRIGGER IF NOT EXISTS uplink_ingress_delete AFTER DELETE ON uplink BEGIN
      DELETE FROM uplink_ingress WHERE deviceId=OLD.deviceId AND seq=OLD.seq; END;
    INSERT INTO uplink_evidence(deviceId,seq,eligible)
      SELECT deviceId,seq,campus_evidence_eligible(data) FROM uplink
      WHERE NOT EXISTS(SELECT 1 FROM uplink_evidence e WHERE e.deviceId=uplink.deviceId AND e.seq=uplink.seq);`);
  const columns=db.prepare('PRAGMA table_info(device_status)').all().map(r=>r.name);
  if(!columns.includes('liveAt'))db.exec('ALTER TABLE device_status ADD COLUMN liveAt INTEGER NOT NULL DEFAULT 0; ALTER TABLE device_status ADD COLUMN liveSeq INTEGER NOT NULL DEFAULT 0;');
}
function canonical(v){if(Array.isArray(v))return v.map(canonical);if(v&&typeof v==='object')return Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])]));return v;}
export function validateEnvelope(frame,deviceId,now=Date.now()){
  if(!frame||frame.deviceId!==deviceId||!Number.isSafeInteger(frame.seq)||frame.seq<1||
     !Number.isSafeInteger(frame.sampledAt)||frame.sampledAt<946684800000||frame.sampledAt>now+60000||
     !qualitySet.has(frame.quality))throw new AppError('设备消息身份、序号、时间或质量无效');
  if(Buffer.byteLength(JSON.stringify(frame))>65536)throw new AppError('设备消息过大',413);
}
export function acceptUplink(store,channel,frame,deviceId,now=Date.now(),transport=null){
  if(!['telemetry','events','status','acks'].includes(channel))throw new AppError('上行通道无效');
  validateEnvelope(frame,deviceId,now);
  if(process.env.CAMPUS_DEMO!=='yes'&&!evidenceOrigin(frame).eligible)
    throw new AppError('正式设备不接受测试帧，请使用隔离演示平台和独立设备身份',400);
  const data=JSON.stringify(frame),digest=createHash('sha256').update(JSON.stringify(canonical(frame))).digest('hex');
  const db=store.db;db.exec('BEGIN IMMEDIATE');  // 采样、去重与状态更新在同一个事务中完成。
  try{
    // 用设备编号和序号查已入库的帧。摘要也相同才是同一帧重传。
    // 如果同号的内容变了，拒绝这次写入，保留原来的数据与入库时间。
    const old=db.prepare('SELECT channel,digest,persistedAt FROM uplink WHERE deviceId=? AND seq=?').get(deviceId,frame.seq);
    if(old){if(old.channel!==channel||old.digest!==digest)throw new AppError('设备序号冲突，原始记录已保留',409);db.exec('COMMIT');return{accepted:true,duplicate:true,deviceId,seq:frame.seq,persistedAt:old.persistedAt};}
    if(channel==='telemetry'&&(!frame.state||typeof frame.state!=='object'||Array.isArray(frame.state)))throw new AppError('采集数据无效');
    if(channel==='acks'&&(!frame.commandId||!frame.result))throw new AppError('命令回执无效');
    const sensorHistory = channel==='telemetry'||channel==='events'&&frame.type==='sensor.changed';
    if(sensorHistory&&store.sensorHistoryAllowed?.()===false){  // 空间不足时暂停接收传感器历史，保留心跳与回执。
      db.exec('ROLLBACK');
      return {accepted:false,reason:'storage_low',deviceId,seq:frame.seq};
    }
    const persistedAt=Date.now();
    db.prepare('INSERT INTO uplink VALUES(?,?,?,?,?,?,?,?,?)').run(deviceId,frame.seq,channel,frame.sampledAt,now,persistedAt,frame.quality,digest,data);
    db.prepare('INSERT INTO uplink_evidence VALUES(?,?,?)').run(deviceId,frame.seq,eligibleJson(data));
    if(ingressMethods.has(transport))db.prepare('INSERT INTO uplink_ingress VALUES(?,?,?)').run(deviceId,frame.seq,transport);
    if(channel==='status'){  // 补传的旧状态不会刷新设备在线时间。
      const oldStatus=db.prepare('SELECT * FROM device_status WHERE deviceId=?').get(deviceId);
      const isLive=frame.quality==='ok'&&frame.online!==false&&now-frame.sampledAt>=-5000&&now-frame.sampledAt<=15000&&frame.seq>(oldStatus?.liveSeq||0);
      const liveAt=isLive?now:(oldStatus?.liveAt||0),liveSeq=isLive?frame.seq:(oldStatus?.liveSeq||0);
      if(!oldStatus||frame.seq>oldStatus.seq)
        db.prepare('INSERT INTO device_status(deviceId,sampledAt,receivedAt,seq,data,liveAt,liveSeq) VALUES(?,?,?,?,?,?,?) ON CONFLICT(deviceId) DO UPDATE SET sampledAt=excluded.sampledAt,receivedAt=excluded.receivedAt,seq=excluded.seq,data=excluded.data,liveAt=excluded.liveAt,liveSeq=excluded.liveSeq').run(deviceId,frame.sampledAt,now,frame.seq,data,liveAt,liveSeq);
      else if(isLive)db.prepare('UPDATE device_status SET liveAt=?,liveSeq=? WHERE deviceId=?').run(liveAt,liveSeq,deviceId);
      if(isLive){const d=store.get('device',deviceId);if(d)store.put('device',{...d,lastSeen:now});}
    }
    if(channel==='telemetry'){  // 旧帧仍留在历史中，实时视图始终用较新的读数。
      const oldDevice=store.get('device',deviceId);
      if(!oldDevice||frame.sampledAt>oldDevice.sampledAt||frame.sampledAt===oldDevice.sampledAt&&frame.seq>oldDevice.seq){
        const heartbeat=db.prepare('SELECT liveAt FROM device_status WHERE deviceId=?').get(deviceId);
        store.put('device',{id:deviceId,lastSeen:heartbeat?.liveAt||0,sampledAt:frame.sampledAt,seq:frame.seq,bootId:frame.bootId,planVersion:frame.planVersion||0,state:frame.state,protocol:2});
      }
    }
    if(channel==='acks'){
      // 区分设备执行时间与平台收到回执的时间，按命令编号串回链路。
      store.ack(deviceId,frame.commandId,frame.result);
      recordHop(store,frame.commandId,'edgeExecuted',frame.result.at,{ok:frame.result.ok});
      recordHop(store,frame.commandId,'platformAck',now,{seq:frame.seq,quality:frame.quality});
    }
    db.exec('COMMIT');return{accepted:true,duplicate:false,deviceId,seq:frame.seq,persistedAt};
  }catch(e){db.exec('ROLLBACK');throw e;}
}
/* 把创建、下发、设备执行和平台收到等环节按同一命令编号存档。 */ export function recordHop(store,commandId,hop,at,data={}){
  /* 一个命令在同一环节只保存首次记录，便于追查原始时间线。 */ store.db.prepare('INSERT INTO command_hops VALUES(?,?,?,?) ON CONFLICT(commandId,hop) DO NOTHING').run(commandId,hop,at,JSON.stringify(data));
}
export function latestTelemetry(store,deviceId){
  return store.db.prepare(`SELECT *, (SELECT transport FROM uplink_ingress i WHERE i.deviceId=uplink.deviceId AND i.seq=uplink.seq) AS transport
    FROM uplink WHERE deviceId=? AND channel='telemetry' AND ${REAL_UPLINK} ORDER BY sampledAt DESC,seq DESC LIMIT 1`).get(deviceId);
}
export function devicePresence(store, deviceId, now, device = store.get('device', deviceId)) {
  const heartbeat = store.db.prepare('SELECT * FROM device_status WHERE deviceId=?').get(deviceId);
  const lastSeen = heartbeat?.liveAt || (!heartbeat && device?.protocol !== 2 ? device?.lastSeen : 0) || 0;
  return {heartbeat, lastSeen, online:lastSeen > 0 && now - lastSeen < 30_000};
}
/* 把实时设备状态、最新上行和最近命令链路合成一份观察结果。 */ export function chainSnapshot(store,deviceId,now=Date.now()){
  const {heartbeat,online}=devicePresence(store,deviceId,now);
  const latest=latestTelemetry(store,deviceId);
  const cmd=store.db.prepare('SELECT id FROM commands WHERE device=? ORDER BY created DESC LIMIT 1').get(deviceId);
  const counts=store.db.prepare(`SELECT channel,count(*) AS count FROM uplink WHERE deviceId=? AND ${REAL_UPLINK} GROUP BY channel`).all(deviceId);
  const excluded=store.db.prepare(`SELECT count(*) AS n FROM uplink WHERE deviceId=? AND ${EXCLUDED_UPLINK}`).get(deviceId).n;
  return{deviceId,at:now,online,heartbeat:heartbeat?{...heartbeat,data:JSON.parse(heartbeat.data)}:null,
    uplink:latest?{...latest,data:JSON.parse(latest.data)}:null,counts,excludedTestFrames:excluded,
    command:cmd?{...store.commandById(cmd.id),hops:store.db.prepare('SELECT * FROM command_hops WHERE commandId=? ORDER BY at').all(cmd.id).map(r=>({...r,data:JSON.parse(r.data)}))}:null};
}
/* 按时间窗和采集类型读取历史，可返回原始帧或供网页使用的视图。 */ export function history(store,deviceId,{channel='telemetry',after=0,before=Date.now()+60000,limit=600,format='raw'}={}){
  if(!['telemetry','events','status','acks'].includes(channel)||!Number.isSafeInteger(after)||!Number.isSafeInteger(before)||!Number.isSafeInteger(limit)||limit<1||limit>10000)throw new AppError('查询范围无效');
  const frames=store.db.prepare(`SELECT * FROM (SELECT * FROM uplink WHERE deviceId=? AND channel=? AND ${REAL_UPLINK} AND sampledAt>=? AND sampledAt<=? ORDER BY sampledAt DESC,seq DESC LIMIT ?) ORDER BY sampledAt,seq`).all(deviceId,channel,after,before,limit);
  if(format==='sensors'&&channel==='telemetry')return frames.map(({seq,sampledAt,data})=>{
    const {sensors,microphone}=JSON.parse(data).state||{};
    return {seq,sampledAt,data:{state:{sensors,microphone}}};
  });
  return frames.map(r=>({...r,data:JSON.parse(r.data)}));
}
/* 分批删除超期传感器遥测和感知事件，避免单次清理占用数据库过久。 */
export function pruneSensorHistory(store, deviceId, now = Date.now(), limit = RETENTION_BATCH) {
  const db = store.db, cutoff = now - SENSOR_HISTORY_AGE_MS;
  const remove = db.prepare(`DELETE FROM uplink WHERE rowid IN (
    SELECT rowid FROM uplink WHERE deviceId=? AND channel=? AND sampledAt<?
      AND (channel='telemetry' OR json_extract(data,'$.type')='sensor.changed')
    ORDER BY sampledAt,seq LIMIT ?
  )`);
  db.exec('BEGIN IMMEDIATE');
  try {
    const telemetry = remove.run(deviceId, 'telemetry', cutoff, limit).changes;
    const events = remove.run(deviceId, 'events', cutoff, limit).changes;
    db.exec('COMMIT');
    return {telemetry, events};
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function startSensorRetention(store, deviceId) {
  let timer, deleted = 0;
  function sweep() {
    let delay = 15 * 60_000;
    try {
      const {telemetry, events} = pruneSensorHistory(store, deviceId);
      deleted += telemetry + events;
      if (telemetry === RETENTION_BATCH || events === RETENTION_BATCH) delay = 250;
      else if (deleted) {
        console.log(JSON.stringify({kind: 'sensor.retention', deleted}));
        deleted = 0;
      }
    } catch (error) {
      console.error('传感器历史清理失败：' + error.message);
      delay = 60_000;
    }
    timer = setTimeout(sweep, delay).unref();
  }
  timer = setTimeout(sweep, 5000).unref();
  return () => clearTimeout(timer);
}

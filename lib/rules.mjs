/* 感知规则引擎。根据合法的传感器读数和在线情况产生开始、恢复等可追踪事件。 */ // Platform rules persist definitions, holds and complete open/resolve episodes.
// They record alerts only. Local card/reminder actuation remains on the edge.
import { id } from './common.mjs';
/* 持久化规则状态及触发记录，保持重启前后连续的状态判断。 */ export class RuleEngine {
  constructor(store){
    this.store=store;this.db=store.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS rules(id TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS rule_state(ruleId TEXT NOT NULL,deviceId TEXT NOT NULL,
      conditionKey TEXT NOT NULL,startedAt INTEGER NOT NULL,episodeId TEXT,PRIMARY KEY(ruleId,deviceId));
      CREATE TABLE IF NOT EXISTS rule_episodes(id TEXT PRIMARY KEY,ruleId TEXT NOT NULL,deviceId TEXT NOT NULL,
      openedAt INTEGER NOT NULL,closedAt INTEGER,data TEXT NOT NULL);`);
    const defaults=[{id:'device-offline',title:'设备离线',kind:'offline',holdMs:0,enabled:true},
      ...['pir','climate','light','card'].map(sensor=>({id:'sensor-'+sensor,title:{pir:'人体感应',climate:'温湿度',light:'光照',card:'称重'}[sensor]+'读数不可用',kind:'sensor',sensor,holdMs:10000,enabled:true}))];
    for(const rule of defaults)this.db.prepare('INSERT OR IGNORE INTO rules VALUES(?,?)').run(rule.id,JSON.stringify(rule));
  }
  definitions(){return this.db.prepare('SELECT data FROM rules ORDER BY id').all().map(r=>JSON.parse(r.data));}
  evaluate(deviceId,now=Date.now()){
    const heartbeat=this.db.prepare('SELECT * FROM device_status WHERE deviceId=?').get(deviceId);
    const device=this.store.get('device',deviceId),online=!!heartbeat&&heartbeat.liveAt>0&&now-heartbeat.liveAt<30000;
    const sensorState=device?.state?.sensors||{};
    this.db.exec('BEGIN IMMEDIATE');
    try{
      for(const rule of this.definitions()){
        let condition=null;
        if(rule.enabled&&rule.kind==='offline'&&heartbeat?.liveAt>0&&!online)
          condition={key:'offline',quality:'stale',lastHeartbeatAt:heartbeat.liveAt,seq:heartbeat.liveSeq};
        if(rule.enabled&&rule.kind==='sensor'&&online){
          const s=sensorState[rule.sensor];
          if(!s||s.quality==='warming')continue; // Unknown is not recovery.
          if(s){
            const stale=s.quality==='ok'&&(!Number.isFinite(s.at)||now-s.at>(rule.sensor==='climate'?30000:7000));
            const quality=stale?'stale':s.quality;
            if(['error','stale','uncalibrated','unconfigured','unstable'].includes(quality))
              condition={key:'unavailable',quality,sensor:rule.sensor,sampledAt:s.at,seq:device.seq,message:s.message||''};
          }
        }
        if(rule.enabled&&rule.kind==='sensor'&&!online)continue; // Keep open until a real fresh recovery sample.
        let old=this.db.prepare('SELECT * FROM rule_state WHERE ruleId=? AND deviceId=?').get(rule.id,deviceId);
        if(rule.kind==='sensor'&&condition&&old&&old.conditionKey!=='unavailable'){
          this.db.prepare('UPDATE rule_state SET conditionKey=? WHERE ruleId=? AND deviceId=?').run('unavailable',rule.id,deviceId);
          old={...old,conditionKey:'unavailable'};
        }
        if(old&&old.conditionKey!==condition?.key){
          if(old.episodeId){this.db.prepare('UPDATE rule_episodes SET closedAt=? WHERE id=? AND closedAt IS NULL').run(now,old.episodeId);this.store.audit('rule.resolved',{ruleId:rule.id,episodeId:old.episodeId,deviceId});}
          this.db.prepare('DELETE FROM rule_state WHERE ruleId=? AND deviceId=?').run(rule.id,deviceId);
        }
        if(!condition)continue;
        let state=old?.conditionKey===condition.key?old:{startedAt:now,episodeId:null};
        if(!old||old.conditionKey!==condition.key)this.db.prepare('INSERT INTO rule_state VALUES(?,?,?,?,?)').run(rule.id,deviceId,condition.key,now,null);
        if(!state.episodeId&&now-state.startedAt>=rule.holdMs){
          const episodeId=id(),data={title:rule.title,condition,conditionSince:state.startedAt,action:'record_alert',source:'platform-rule',simulation:false};
          this.db.prepare('INSERT INTO rule_episodes VALUES(?,?,?,?,?,?)').run(episodeId,rule.id,deviceId,now,null,JSON.stringify(data));
          this.db.prepare('UPDATE rule_state SET episodeId=? WHERE ruleId=? AND deviceId=?').run(episodeId,rule.id,deviceId);
          this.store.audit('rule.opened',{ruleId:rule.id,episodeId,deviceId,condition});
        }
      }
      this.db.exec('COMMIT');
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  snapshot(limit=50){return{definitions:this.definitions(),episodes:this.db.prepare('SELECT * FROM rule_episodes ORDER BY openedAt DESC LIMIT ?').all(limit).map(r=>({...r,data:JSON.parse(r.data)})),note:'规则仅记录告警；原始读数和接收时间保留。未校准、错误、断线均不作为有效传感器数值。'};}
}

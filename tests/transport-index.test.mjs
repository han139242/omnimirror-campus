import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../lib/store.mjs';
import { acceptUplink,chainSnapshot,createSensorHistoryGuard,history,initTransport,pruneSensorHistory } from '../lib/transport.mjs';
import { recordIndex } from '../lib/records.mjs';
import { REAL_UPLINK,EXCLUDED_UPLINK,eligibleJson } from '../lib/provenance.mjs';

test('indexed provenance counts include actual frames and exclude nested test origins',()=>{
 const store=new Store(':memory:'),db=store.db,now=Date.now(),device=store.meta('settings').deviceId;
 const frames=[{deviceId:device,seq:1,state:{sensors:{light:{value:42}}}},{deviceId:device,seq:2,test:true},{deviceId:device,seq:3,state:{source:'synthetic-fixture'}},{deviceId:device,seq:4,state:{simulation:true}}];
 for(const f of frames){const raw=JSON.stringify(f),digest=createHash('sha256').update(raw).digest('hex');db.prepare('INSERT INTO uplink VALUES(?,?,?,?,?,?,?,?,?)').run(device,f.seq,'telemetry',now+f.seq,now,now,'ok',digest,raw);}
 initTransport(db);let reparsed=0;db.function('campus_evidence_eligible',{deterministic:true},raw=>{reparsed++;return eligibleJson(raw);});
 const rawBefore=db.prepare('SELECT * FROM uplink ORDER BY seq').all();
 const chain=chainSnapshot(store,device);assert.deepEqual(chain.counts.map(r=>({...r})),[{channel:'telemetry',count:1}]);assert.equal(chain.excludedTestFrames,3);assert.equal(chain.uplink.seq,1);
 const index=recordIndex(store,device);assert.equal(index.provenance.eligibleUplink,1);assert.equal(index.provenance.excludedTestFrames,3);
 assert.deepEqual(db.prepare('SELECT * FROM uplink ORDER BY seq').all(),rawBefore);
 assert.equal(reparsed,0,'known origins must not reparse every raw JSON during statistics');db.close();
});
test('SQLite keeps derived provenance index correct when a fixture origin changes',()=>{
 const store=new Store(':memory:'),db=store.db;db.prepare('INSERT INTO uplink VALUES(?,?,?,?,?,?,?,?,?)').run('fixture',1,'telemetry',1,1,1,'ok','fixture-digest',JSON.stringify({test:true}));
 db.prepare('INSERT INTO uplink_evidence VALUES(?,?,?)').run('fixture',1,0);
 assert.equal(db.prepare(`SELECT count(*) AS n FROM uplink WHERE ${EXCLUDED_UPLINK}`).get().n,1);
 db.prepare('UPDATE uplink SET data=? WHERE deviceId=? AND seq=?').run(JSON.stringify({state:{source:'HX711 GPIO采集'}}),'fixture',1);
 assert.equal(db.prepare('SELECT count(*) AS n FROM uplink_evidence').get().n,0);
 assert.equal(db.prepare(`SELECT count(*) AS n FROM uplink WHERE ${REAL_UPLINK}`).get().n,1);db.close();
});
test('ordinary external SQLite can check integrity and insert without custom functions',t=>{
 const folder=mkdtempSync(join(tmpdir(),'campus-sqlite-compat-')),file=join(folder,'copy.sqlite');let store=new Store(file);store.db.close();
 t.after(()=>rmSync(folder,{recursive:true,force:true}));
 const script="import sqlite3,sys,json\nc=sqlite3.connect(sys.argv[1]);assert c.execute('PRAGMA integrity_check').fetchone()[0]=='ok'\nc.execute('INSERT INTO uplink VALUES(?,?,?,?,?,?,?,?,?)',('fixture',1,'telemetry',1,1,1,'ok','fixture',json.dumps({'test':True})));c.commit();c.close();print('ok')";
 assert.equal(execFileSync(process.platform==='win32'?'python':'python3',['-c',script,file],{encoding:'utf8'}).trim(),'ok');
 store=new Store(file);assert.equal(store.db.prepare(`SELECT count(*) AS n FROM uplink WHERE ${EXCLUDED_UPLINK}`).get().n,1);store.db.close();
});

test('seven-day cleanup removes expired sensor data in batches and preserves other events and receipts', t => {
 const store=new Store(':memory:'), db=store.db, now=Date.now();
 t.after(()=>db.close());
 const cutoff=now-7*86400000, device=store.meta('settings').deviceId;
 const active={deviceId:device,sampledAt:cutoff-1,quality:'ok'};
 acceptUplink(store,'telemetry',{...active,seq:1,state:{}},device,now,'mqtt');
 acceptUplink(store,'telemetry',{...active,seq:2,state:{}},device,now,'https');
 acceptUplink(store,'events',{...active,seq:3,type:'sensor.changed'},device,now,'mqtt');
 acceptUplink(store,'events',{...active,seq:4,type:'sound'},device,now,'mqtt');
 acceptUplink(store,'status',{...active,seq:5,online:true},device,now,'mqtt');
 acceptUplink(store,'telemetry',{...active,seq:6,sampledAt:cutoff,state:{}},device,now,'mqtt');
 const command=store.command(device,'set_display_mode',{mode:'awake'},'retention_test_01');
 acceptUplink(store,'acks',{...active,seq:7,commandId:command.id,result:{at:cutoff-1,ok:true}},device,now,'mqtt');
 assert.deepEqual(pruneSensorHistory(store,device,now,1),{telemetry:1,events:1});
 assert.deepEqual(pruneSensorHistory(store,device,now,1),{telemetry:1,events:0});
 assert.deepEqual(pruneSensorHistory(store,device,now),{telemetry:0,events:0});
 for(const table of ['uplink','uplink_evidence','uplink_ingress']){
  assert.deepEqual(db.prepare(`SELECT seq FROM ${table} ORDER BY seq`).all().map(r=>r.seq),[4,5,6,7]);
 }
 assert.equal(store.commandById(command.id).state,'executed');
});

test('sensor history projection has the same readings as the complete raw export', t => {
 const store=new Store(':memory:'),now=Date.now(),device=store.meta('settings').deviceId;
 t.after(()=>store.db.close());
 const sensors={light:{value:25,quality:'ok'}},microphone={quality:'ok',value:{dbfs:-23}};
 acceptUplink(store,'telemetry',{deviceId:device,seq:8,sampledAt:now,quality:'ok',state:{sensors,microphone,timers:[1]}},device,now);
 assert.deepEqual(history(store,device,{format:'sensors'}),[{seq:8,sampledAt:now,data:{state:{sensors,microphone}}}]);
 assert.deepEqual(history(store,device)[0].data.state.timers,[1]);
});

test('storage guard pauses below 4 GiB and resumes from 5 GiB', () => {
 const gib=2**30;
 let now=0, free=4*gib;
 const allowed=createSensorHistoryGuard('fixture',()=>({bavail:free,bsize:1}),()=>now);
 assert.equal(allowed(),true);
 free=4*gib-1;now+=5000;
 assert.equal(allowed(),false);
 free=5*gib-1;now+=5000;
 assert.equal(allowed(),false);
 free=5*gib;now+=5000;
 assert.equal(allowed(),true);
});

test('low storage defers new sensor history without losing duplicates and command receipts', t => {
 const store=new Store(':memory:'), now=Date.now(), device=store.meta('settings').deviceId;
 t.after(()=>store.db.close());
 const frame={deviceId:device,sampledAt:now,quality:'ok'};
 const recorded={...frame,seq:20,state:{}};
 const queued={...frame,seq:21,state:{}};
 acceptUplink(store,'telemetry',recorded,device,now,'mqtt');
 store.sensorHistoryAllowed=()=>false;
 assert.equal(acceptUplink(store,'telemetry',recorded,device,now).duplicate,true);
 assert.equal(acceptUplink(store,'telemetry',queued,device,now).reason,'storage_low');
 assert.equal(acceptUplink(store,'events',{...frame,seq:22,type:'sensor.changed'},device,now).accepted,false);
 assert.equal(acceptUplink(store,'status',{...frame,seq:23},device,now).accepted,true);
 const command=store.command(device,'set_display_mode',{mode:'awake'},'storage_guard_01');
 const ack={...frame,seq:24,commandId:command.id,result:{at:now,ok:true}};
 assert.equal(acceptUplink(store,'acks',ack,device,now).accepted,true);
 assert.equal(store.commandById(command.id).state,'executed');
 assert.deepEqual(history(store,device).map(row=>row.seq),[20]);
 store.sensorHistoryAllowed=()=>true;
 assert.equal(acceptUplink(store,'telemetry',queued,device,now).accepted,true);
 assert.deepEqual(history(store,device).map(row=>row.seq),[20,21]);
});

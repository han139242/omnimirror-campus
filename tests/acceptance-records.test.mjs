import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../lib/store.mjs';
import { acceptUplink, chainSnapshot, history, recordHop } from '../lib/transport.mjs';
import { records, recordIndex } from '../lib/records.mjs';
import { evidenceOrigin } from '../lib/provenance.mjs';
import { acceptanceWindow } from '../lib/acceptance.mjs';

const deviceId='magicmirror-pi', now=Date.now();
const frame=(seq,extra={})=>({deviceId,seq,sampledAt:now,quality:'ok',...extra});
function fixture(t){const s=new Store(':memory:');t.after(()=>s.db.close());return s;}

test('capture window identifies fresh and late ingress and links exact telemetry and command receipts',t=>{
  const s=fixture(t);
  const start=Date.now()-1000, end=Date.now()+10_000;
  const send=(seq,age,received,transport,pir,clockValid=true)=>acceptUplink(s,'telemetry',frame(seq,{
    sampledAt:received-age,
    state:{clockValid,sensors:{pir:{quality:'ok',value:pir},light:{quality:'ok',value:8.5}}},
  }),deviceId,received,transport);
  send(1,10,start,'mqtt',false);
  send(2,90,start+200,'mqtt',false);
  send(3,120,start+300,'https',true);
  assert.equal(send(3,120,start+300,'mqtt',true).duplicate,true);
  send(4,110,start+400,'mqtt',false);
  send(5,60_000,start+450,'https',true);
  send(6,20,start+480,'https',true,false);
  send(9,800,start+580,'mqtt',true);
  assert.throws(()=>send(9,5,start+590,'https',true),e=>e.status===409);
  const legacy=frame(7,{sampledAt:start+500,state:{clockValid:true,source:'pi-ws-test'}});
  s.db.prepare('INSERT INTO uplink VALUES(?,?,?,?,?,?,?,?,?)').run(deviceId,7,'telemetry',legacy.sampledAt,start+600,start+600,'ok','fixture',JSON.stringify(legacy));

  const command=s.command(deviceId,'set_display_mode',{mode:'sleep'},'capture-command-1');
  acceptUplink(s,'acks',frame(8,{commandId:command.id,result:{ok:true,at:Date.now()}}),deviceId,Date.now(),'https');
  s.command('other-device','set_display_mode',{mode:'awake'},'capture-command-2');
  assert.equal(acceptanceWindow(s,deviceId,null,{at:start}).serverAt,start);
  const {uplink,commands}=acceptanceWindow(s,deviceId,String(start),{at:end});
  assert.deepEqual(uplink.counts,{fresh:3,beforeStart:1,late:1,clockUnverified:1,invalid:0});
  assert.deepEqual(uplink.channels,{mqtt:3,https:3,http:0,unknown:0});
  assert.equal(uplink.latest.seq,9);
  assert.equal(uplink.latestFresh.seq,4);
  assert.deepEqual(uplink.pirCycle.map(r=>r.seq),[2,3,4]);
  assert.equal(uplink.sensors.light.frames,3);
  assert.deepEqual(uplink.sensors.light.latest,uplink.latestFresh);
  assert.equal(uplink.sensors.climate.frames,0);
  assert.equal(commands.rows.length,1);
  assert.equal(commands.rows[0].id,command.id);
  assert.equal(commands.rows[0].receipt.seq,8);
  assert.equal(commands.rows[0].receipt.transport,'https');
  assert.throws(()=>acceptanceWindow(s,deviceId,String(start-600_001),{at:end}),e=>e.status===410);
});

test('reject marked synthetic frames before they alter the production database',t=>{
  const s=fixture(t);
  for(const state of [{source:'pi-ws-test'}, {source:'ws-check'}, {simulation:true}, {synthetic:true}]) {
    assert.throws(()=>acceptUplink(s,'telemetry',frame(1,{state}),deviceId),e=>e.status===400);
  }
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM uplink').get().n,0);
  assert.equal(s.get('device',deviceId),null);
  assert.equal(evidenceOrigin({state:{source:'HX711 GPIO采集',simulation:false}}).eligible,true);
});

test('keep legacy test rows visible but exclude them from production history and counts',t=>{
  const s=fixture(t);
  acceptUplink(s,'telemetry',frame(1,{state:{sensors:{pir:{quality:'ok',value:true}}}}),deviceId);
  const legacy=frame(990407,{sampledAt:now+1,state:{source:'pi-ws-test',sensors:{pir:{quality:'ok',value:false}}}});
  s.db.prepare('INSERT INTO uplink VALUES(?,?,?,?,?,?,?,?,?)').run(deviceId,legacy.seq,'telemetry',legacy.sampledAt,now,now,'ok','legacy-fixture',JSON.stringify(legacy));
  assert.equal(history(s,deviceId).length,1);
  const chain=chainSnapshot(s,deviceId);
  assert.equal(chain.uplink.seq,1);
  assert.equal(chain.excludedTestFrames,1);
  assert.equal(chain.counts.find(c=>c.channel==='telemetry').count,1);
  const raw=records(s,deviceId,'telemetry');
  assert.equal(raw.rows.length,2);
  assert.equal(raw.rows.find(r=>r.seq===990407).evidenceEligible,false);
  assert.deepEqual(recordIndex(s,deviceId).provenance,{rawUplink:2,eligibleUplink:1,excludedTestFrames:1});
});

test('an HTTP sync offer plus an exact device ACK completes the trace without MQTT',t=>{
  const s=fixture(t), command=s.command(deviceId,'set_display_mode',{mode:'sleep'},'sync-command-01');
  recordHop(s,command.id,'syncOffered',now,{transport:'http'});
  assert.equal(records(s,deviceId,'receipts').rows[0].complete,false);
  acceptUplink(s,'acks',frame(1,{commandId:command.id,result:{ok:true,at:now}}),deviceId,now,'http');
  const [result]=records(s,deviceId,'receipts').rows;
  assert.equal(result.complete,true);
  assert.equal(result.state,'executed');
  assert.equal(result.hops.some(hop=>hop.hop==='mqttPublished'),false);
});

test('missing limit returns the documented 100 records, rather than one',t=>{
  const s=fixture(t);
  for(let i=1;i<=110;i++)acceptUplink(s,'telemetry',frame(i,{state:{}}),deviceId);
  assert.equal(records(s,deviceId,'telemetry').rows.length,100);
  assert.equal(records(s,deviceId,'telemetry',new URLSearchParams('limit=30')).rows.length,30);
});

test('exact telemetry lookup preserves the first ingress after MQTT and HTTPS retries',t=>{
  const s=fixture(t),data=frame(10,{state:{sensors:{light:{value:8.5}}}});
  const first=acceptUplink(s,'telemetry',data,deviceId,now,'mqtt');
  const retry=acceptUplink(s,'telemetry',data,deviceId,now+10,'https');
  assert.equal(retry.duplicate,true);
  assert.equal(retry.persistedAt,first.persistedAt);
  acceptUplink(s,'telemetry',frame(11,{state:{}}),deviceId,now+20,'https');
  acceptUplink(s,'telemetry',frame(12,{state:{}}),deviceId);
  acceptUplink(s,'events',frame(13,{type:'other-channel'}),deviceId);
  const lookup=seq=>records(s,deviceId,'telemetry',new URLSearchParams({seq,after:now+100}));
  const [row]=lookup('10').rows;
  assert.equal(row.transport,'mqtt');assert.equal(row.seq,10);assert.deepEqual(row.data,data);
  assert.equal(lookup('11').rows[0].transport,'https');
  assert.equal(lookup('12').rows[0].transport,null);
  assert.deepEqual(lookup('13').rows,[]);
  assert.equal(chainSnapshot(s,deviceId).uplink.transport,null);
  assert.throws(()=>lookup('9999999999999999999'),/数据序号无效/);
});

test('receipts expose the actual hop array and isolate devices and query windows',t=>{
  const s=fixture(t),a=s.command(deviceId,'set_display_mode',{mode:'awake'},'accept-real-001');
  recordHop(s,a.id,'mqttPublished',now,{});
  acceptUplink(s,'acks',frame(1,{commandId:a.id,result:{ok:true,at:now,reply:'device receipt'}}),deviceId);
  const other=s.command('other-device','set_display_mode',{mode:'awake'},'accept-other-01');
  recordHop(s,other.id,'mqttPublished',now,{});
  const out=records(s,deviceId,'receipts');
  assert(out.columns.includes('hops'));assert(out.columns.includes('complete'));
  assert(!out.columns.includes('hop'));assert.equal(out.rows.length,1);
  assert.equal(out.rows[0].complete,true);assert.equal(out.rows[0].hops.length,4);
  assert.equal(out.rows[0].state,'executed');assert.equal(out.rows[0].reply,'device receipt');
  const exact=records(s,deviceId,'receipts',new URLSearchParams({commandId:a.id,after:now+20000}));
  assert.equal(exact.rows.length,1);assert.equal(exact.rows[0].action,'set_display_mode');
  assert.equal(exact.meta.ackFrames.length,1);assert.equal(exact.meta.ackFrames[0].data.commandId,a.id);
  const foreign=records(s,deviceId,'receipts',new URLSearchParams({commandId:other.id}));
  assert.equal(foreign.rows.length,0);assert.equal(foreign.meta.ackFrames.length,0);
  const future=records(s,deviceId,'receipts',new URLSearchParams(`after=${now+10000}&before=${now+20000}`));
  assert.equal(future.rows.length,0);assert.equal(future.meta.ackFrames.length,0);
  assert.equal(recordIndex(s,deviceId).types.find(x=>x.type==='receipts').count,1);
});

test('four recorded hops cannot turn a failed physical command into a successful result',t=>{
  const s=fixture(t),a=s.command(deviceId,'pulse_actuator',{durationMs:200},'accept-failure-01');
  recordHop(s,a.id,'mqttPublished',now,{});
  acceptUplink(s,'acks',frame(1,{commandId:a.id,result:{ok:false,code:'actuator_unavailable',at:now,reply:'actuator unavailable'}}),deviceId);
  const r=records(s,deviceId,'receipts').rows[0];
  assert.equal(r.complete,true);assert.equal(r.state,'failed');assert.equal(r.reply,'actuator unavailable');
});

test('calibration references and parameter count come from stored decisions',t=>{
  const s=fixture(t);
  assert.equal(recordIndex(s,deviceId).types.find(x=>x.type==='parameters').count,0);
  const decision={algorithm:'B',referenceEmpty:42188,span:2500.5,noise:38,parameters:{window:9},frozenSha256:null};
  acceptUplink(s,'telemetry',frame(1,{state:{sensors:{card:{decision,quality:'ok',value:'present'}}}}),deviceId);
  const out=records(s,deviceId,'parameters');
  assert.equal(out.meta.calibration.empty,42188);assert.equal(out.meta.calibration.card,44688.5);
  assert.equal(recordIndex(s,deviceId).types.find(x=>x.type==='parameters').count,1);
  assert.equal(recordIndex(s,deviceId).types.find(x=>x.type==='business').count,records(s,deviceId,'business').rows.length);
});

test('business course summaries use stored minute values, not absent input field names',t=>{
  const s=fixture(t);
  s.put('course',{id:'course-fixture',title:'隔离课程样本',weekday:1,start:480,end:600});
  assert.equal(records(s,deviceId,'business').rows.find(r=>r.type==='course').summary,'隔离课程样本 周1 08:00-10:00');
});

test('microphone metrics remain in the original frame and appear in record projections',t=>{const s=fixture(t);const mic={quality:'ok',at:now,value:{dbfs:-25,rms:1842,clippedPercent:0}};acceptUplink(s,'telemetry',frame(1,{state:{sensors:{pir:{quality:'ok',value:true}},microphone:mic}}),deviceId);const r=records(s,deviceId,'telemetry').rows[0];assert.deepEqual(r.values.microphone,mic);assert.deepEqual(r.data.state.microphone,mic);assert.equal(Object.keys(r.data.state.sensors).length,1);});

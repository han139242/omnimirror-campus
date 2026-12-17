import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {connectAsync} from 'mqtt';
import {Store} from '../lib/store.mjs';
import {acceptUplink,chainSnapshot} from '../lib/transport.mjs';
import {liveTelemetrySnapshot} from '../lib/live-telemetry.mjs';
import {recentCapture,telemetryPresence} from '../public/live-client.js';

const deviceId = 'live-telemetry-test';
const frame = (seq, sampledAt, rest = {}) => ({deviceId, seq, sampledAt, quality:'ok', ...rest});

test('heartbeat independently drives online status before telemetry and after a newer stale frame', t => {
  const store = new Store(':memory:');
  t.after(() => store.db.close());
  const at = Date.now();
  acceptUplink(store, 'status', frame(1, at), deviceId, at, 'mqtt');
  assert.equal(liveTelemetrySnapshot(store, deviceId, at).online, true);
  assert.equal(liveTelemetrySnapshot(store, deviceId, at).device, null);
  const later = at + 35_000;
  acceptUplink(store, 'status', frame(4, at), deviceId, later, 'https');
  acceptUplink(store, 'status', frame(3, later), deviceId, later, 'mqtt');
  assert.equal(chainSnapshot(store, deviceId, later).heartbeat.seq, 4);
  assert.equal(chainSnapshot(store, deviceId, later).heartbeat.liveSeq, 3);
  assert.equal(liveTelemetrySnapshot(store, deviceId, later).lastSeen, later);
  assert.equal(chainSnapshot(store, deviceId, later).online, true);
  assert.equal(liveTelemetrySnapshot(store, deviceId, later+30_000).online, false);
});

test('loss of browser connection preserves historical readings without claiming device presence', () => {
  const state = {at:30_000,lastSeen:20_000,online:true};
  assert.equal(telemetryPresence(state,100,'live',100),'online');
  assert.equal(telemetryPresence(state,100,'offline',200),'unknown');
  assert.equal(telemetryPresence(state,100,'connecting',200),'unknown');
  assert.equal(telemetryPresence(state,100,'polling',15_100),'unknown');
  assert.equal(telemetryPresence({...state,lastSeen:1},100,'live',102),'offline');
  assert.equal(recentCapture({...state,uplink:{sampledAt:state.at},device:{state:{clockValid:false}}},performance.now()),false);
});

test('backfilled telemetry and heartbeat cannot replace the current sensor reading or revive the device', t => {
  const store = new Store(':memory:');
  t.after(() => store.db.close());
  const at = Date.now();
  acceptUplink(store, 'status', frame(1,at), deviceId, at, 'mqtt');
  acceptUplink(store, 'telemetry', frame(2,at,{state:{sensors:{pir:{quality:'ok',value:true}},voice:{transcript:'private'}}}), deviceId, at, 'mqtt');
  acceptUplink(store, 'telemetry', frame(3,at-60000,{state:{sensors:{pir:{quality:'ok',value:false}}}}), deviceId, at+31000, 'https');
  acceptUplink(store, 'status', frame(4,at-60000), deviceId, at+31000, 'https');
  const snapshot = liveTelemetrySnapshot(store, deviceId, at+31000);
  assert.equal(snapshot.online, false);
  assert.equal(snapshot.uplink.seq, 2);
  assert.equal(snapshot.uplink.transport, 'mqtt');
  assert.equal(snapshot.device.state.sensors.pir.value, true);
  assert.equal(snapshot.device.state.voice, undefined);
});

async function freePort(){
  const server = createServer();
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const {port} = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function openStream(base, headers, signal){
  const response = await fetch(base+'/api/live/stream',{headers,signal});
  assert.equal(response.status,200);
  assert.match(response.headers.get('content-type'),/^text\/event-stream/);
  const input = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  return async function next(matches){
    while (true) {
      const boundary = pending.indexOf('\n\n');
      if (boundary !== -1) {
        const event = pending.slice(0,boundary);
        pending = pending.slice(boundary+2);
        const data = event.split('\n').find(line => line.startsWith('data: '));
        if (data) {
          const parsed = JSON.parse(data.slice(6));
          if (matches(parsed)) return parsed;
        }
      } else {
        const {done,value} = await input.read();
        if (done) return null;
        pending += value;
      }
    }
  };
}

test('authenticated browser sees the same MQTT frame already committed to history and catches up after reconnect', {timeout:20000}, async t => {
  const dir = mkdtempSync(join(tmpdir(),'campus-live-'));
  const httpPort = await freePort(), mqttPort = await freePort();
  const base = 'http://127.0.0.1:'+httpPort;
  const child = spawn(process.execPath,['server.mjs'],{
    cwd:fileURLToPath(new URL('../',import.meta.url)),
    env:{...process.env,CAMPUS_DATA_DIR:dir,CAMPUS_HOST:'127.0.0.1',CAMPUS_PORT:String(httpPort),
      CAMPUS_MQTT_PORT:String(mqttPort),CAMPUS_DEMO:'no',CAMPUS_TLS_CERT:'',CAMPUS_TLS_KEY:'',
      CAMPUS_DEVICE_ID:deviceId,CAMPUS_AI_APPROVED:'no'},
  });
  const exited = once(child,'exit');
  child.stdout.resume();
  child.stderr.resume();
  t.after(async () => {
    child.kill();
    await exited;
    rmSync(dir,{recursive:true,force:true});
  });
  for (let i=0;i<100;i++) {
    if ((await fetch(base+'/api/health').catch(()=>null))?.ok) break;
    if (i===99) assert.fail('the isolated platform did not start');
    await delay(50);
  }
  assert.equal((await fetch(base+'/api/live/stream')).status,401);
  assert.equal((await fetch(base+'/api/acceptance-window')).status,401);
  const {ownerPin,deviceToken} = JSON.parse(readFileSync(join(dir,'access.json'),'utf8'));
  const json = {'Content-Type':'application/json'};
  const request = (path, body, headers) => fetch(base+path,{method:'POST',headers:{...json,...headers},body:JSON.stringify(body)});
  const login = await request('/api/login',{pin:ownerPin});
  const headers = {Cookie:login.headers.get('set-cookie').split(';')[0]};
  assert.equal((await fetch(base+'/api/live',{headers:{...headers,'Sec-Fetch-Site':'cross-site'}})).status,403);

  const stopFirst = new AbortController();
  t.after(()=>stopFirst.abort());
  const read = await openStream(base,headers,stopFirst.signal);
  assert.equal((await read(()=>true)).uplink,null);

  const auth = {Authorization:'Bearer '+deviceToken};
  assert.equal((await request('/api/device/status',frame(1,Date.now()),auth)).status,200);
  const mqtt = await connectAsync('mqtt://127.0.0.1:'+mqttPort,{username:deviceId,password:deviceToken,connectTimeout:3000});
  t.after(()=>mqtt.end(true));
  const microphone={quality:'ok',at:Date.now(),value:{dbfs:-29.6,clippedPercent:0}};
  const telemetry = frame(2,Date.now(),{state:{sensors:{pir:{quality:'ok',value:true}},microphone}});
  await mqtt.publishAsync('campus/'+deviceId+'/telemetry',JSON.stringify(telemetry),{qos:1});
  const pushed = await Promise.race([
    read(snapshot=>snapshot.uplink?.seq===2),
    delay(4200,null,{ref:false}),
  ]);
  assert.ok(pushed?.online,'the first MQTT record should arrive before the stream heartbeat');
  assert.equal(pushed.uplink.transport,'mqtt');
  assert.equal(pushed.device.state.sensors.pir.value,true);
  assert.deepEqual(pushed.device.state.microphone,microphone);
  const seeded = await (await fetch(base+'/api/history?limit=2',{headers})).json();
  assert.deepEqual(seeded.rows.map(row=>row.seq),[2]);
  assert.equal(seeded.rows[0].persistedAt,pushed.uplink.persistedAt);
  const duplicate = await (await request('/api/device/telemetry',telemetry,auth)).json();
  assert.equal(duplicate.duplicate,true);
  assert.equal(duplicate.persistedAt,pushed.uplink.persistedAt);

  stopFirst.abort();
  const updated = frame(3,Date.now(),{state:{sensors:{pir:{quality:'ok',value:false}}}});
  assert.equal((await request('/api/device/telemetry',updated,auth)).status,200);
  const stopSecond = new AbortController();
  t.after(()=>stopSecond.abort());
  const readAgain = await openStream(base,headers,stopSecond.signal);
  const resumed = await readAgain(()=>true);
  assert.equal(resumed.uplink.seq,3);
  assert.equal(resumed.device.state.sensors.pir.value,false);
  const commandId='live-sync-receipt-01';
  const created=await request('/api/commands',{action:'set_display_mode',params:{mode:'sleep'},requestId:commandId},headers);
  assert.ok(created.ok);
  const sync=await (await fetch(base+'/api/device/sync',{headers:auth})).json();
  assert.ok(sync.commands.some(command=>command.id===commandId));
  const ack=frame(4,Date.now(),{commandId,result:{ok:true,at:Date.now(),code:'executed'}});
  assert.equal((await request('/api/device/ack',ack,auth)).status,200);
  const receipt=await (await fetch(base+'/api/records/receipts?commandId='+commandId,{headers})).json();
  assert.equal(receipt.rows[0].complete,true);
  assert.equal(receipt.rows[0].hops.find(hop=>hop.hop==='syncOffered').data.transport,'http');
  assert.equal(receipt.meta.ackFrames[0].seq,4);
  assert.equal((await request('/api/logout',{},headers)).status,200);
  assert.equal(await readAgain(()=>true),null);
  assert.equal((await fetch(base+'/api/live',{headers})).status,401);
});

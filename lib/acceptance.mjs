import { AppError } from './common.mjs';
import { REAL_UPLINK } from './provenance.mjs';
/* 按现场记录窗口整理感知数据和下行结果，供答辩生成真实操作证据。 */
const windowMs = 10 * 60_000;
const frameLimit = 2000;
const commandLimit = 12;
const isNumber = value => Number.isFinite(value);
const validReaders = {
  pir: value => typeof value === 'boolean',
  card: value => ['empty', 'present', 'removed'].includes(value),
  climate: value => isNumber(value?.temperature) && isNumber(value?.humidity),
  light: value => isNumber(value) && value >= 0,
};

function evidenceRef(row) {
  const {seq, sampledAt, receivedAt, persistedAt, transport, digest} = row;
  return {seq, sampledAt, receivedAt, persistedAt, transport, digest};
}
/* 按传感器汇总这一轮的读数、状态变化与可追查的样本。 */
function summarizeUplink(rows, after) {
  const counts = {fresh:0, beforeStart:0, late:0, clockUnverified:0, invalid:0};
  const channels = {mqtt:0, https:0, http:0, unknown:0};
  const sensors = Object.fromEntries(Object.keys(validReaders).map(key => [key, {frames:0, latest:null}]));
  let latest = null, latestFresh = null;
  const fresh = [];
  for (const row of rows) {
    const {state} = JSON.parse(row.data);
    const age = row.receivedAt - row.sampledAt;
    latest = evidenceRef(row);
    channels[Object.hasOwn(channels, row.transport) ? row.transport : 'unknown']++;
    if (row.quality !== 'ok') counts.invalid++;
    else if (state?.clockValid !== true || age < -5000) counts.clockUnverified++;
    else if (age > 15_000) counts.late++;
    else if (row.sampledAt < after) counts.beforeStart++;
    else {
      counts.fresh++;
      latestFresh = latest;
      fresh.push({row, sensors:state.sensors});
      for (const [key, valid] of Object.entries(validReaders)) {
        const reading = state.sensors?.[key];
        if (reading?.quality !== 'ok' || !valid(reading.value)) continue;
        sensors[key].frames++;
        sensors[key].latest = latest;
      }
    }
  }
  return {counts, channels, sensors, latest, latestFresh, pirCycle:latestPirCycle(fresh)};
}

function latestPirCycle(fresh) {
  let low = null, high = null, previousAt = null, cycle = null;
  for (const {row, sensors} of fresh.sort((a, b) => a.row.seq - b.row.seq)) {
    const age = row.sampledAt - previousAt;
    if (previousAt !== null && (age < 0 || age > 15_000)) low = high = null;
    previousAt = row.sampledAt;
    const reading = sensors?.pir;
    if (reading?.quality !== 'ok' || typeof reading.value !== 'boolean') {
      low = high = null;
    } else if (reading.value) {
      if (low && !high) high = evidenceRef(row);
    } else {
      const point = evidenceRef(row);
      if (low && high) cycle = [low, high, point];
      low = point;
      high = null;
    }
  }
  return cycle;
}

function summarizeCommands(store, deviceId, after, at) {
  const rows = store.db.prepare(`SELECT * FROM commands WHERE device=? AND created>? AND created<=?
    ORDER BY created DESC,id DESC LIMIT ?`).all(deviceId, after, at, commandLimit + 1);
  const receipt = store.db.prepare(`SELECT uplink.seq,uplink.sampledAt,uplink.receivedAt,uplink.persistedAt,uplink.digest,i.transport
    FROM command_hops h JOIN uplink ON uplink.deviceId=? AND uplink.seq=json_extract(h.data,'$.seq')
    LEFT JOIN uplink_ingress i ON i.deviceId=uplink.deviceId AND i.seq=uplink.seq
    WHERE h.commandId=? AND h.hop='platformAck' AND h.at<=? AND uplink.channel='acks'
      AND json_extract(uplink.data,'$.commandId')=h.commandId AND ${REAL_UPLINK}`);
  return {
    truncated:rows.length > commandLimit,
    rows:rows.slice(0, commandLimit).map(row => {
      const command = store.commandView(row);
      const status = command.state === 'pending' && command.expires < at ? 'timeout' : command.deliveryStatus;
      return {id:command.id, action:command.action, created:command.created, status,
        receipt:receipt.get(deviceId, command.id, at) ?? null};
    }),
  };
}
/* 给定设备和时间窗，只选择符合验收来源条件的上行记录与命令回执。 */
export function acceptanceWindow(store, deviceId, since, {at = Date.now(), demo = false} = {}) {
  const header = {serverAt:at, maxSeconds:windowMs / 1000, demo};
  if (since === null) return header;
  const after = Number(since);
  if (!Number.isSafeInteger(after) || after < 1 || after > at)
    throw new AppError('本轮开始时间无效，请重新开始取证。');
  if (at - after > windowMs)
    throw new AppError('本轮已超过 10 分钟，请重新开始取证。', 410);
  const rows = store.db.prepare(`SELECT seq,sampledAt,receivedAt,persistedAt,quality,digest,data,
      (SELECT transport FROM uplink_ingress i WHERE i.deviceId=uplink.deviceId AND i.seq=uplink.seq) AS transport
    FROM uplink WHERE deviceId=? AND channel='telemetry' AND ${REAL_UPLINK}
      AND receivedAt>? AND receivedAt<=? ORDER BY receivedAt,seq LIMIT ?`).all(deviceId, after, at, frameLimit + 1);
  return {...header, after, deviceId, truncated:rows.length > frameLimit,
    uplink:summarizeUplink(rows.slice(0, frameLimit), after),
    commands:summarizeCommands(store, deviceId, after, at)};
}

import { AppError } from './common.mjs';
import { evidenceOrigin,REAL_UPLINK,EXCLUDED_UPLINK } from './provenance.mjs';
/* 数据库浏览接口。按预设记录类型查询 SQLite，将原始值、入库时间和命令轨迹返回给页面。 */
// 七类记录的统一只读查询：设备 / 原始数据 / 事件 / 命令 / 回执 / 算法参数 / 业务数据
export const RECORD_TYPES = ['devices', 'telemetry', 'events', 'commands', 'receipts', 'parameters', 'business'];

const TITLES = {
  devices: '设备状态',
  telemetry: '原始采集数据',
  events: '事件记录',
  commands: '命令记录',
  receipts: '执行回执与四跳',
  parameters: '算法参数与校准',
  business: '业务数据（课表 / 待办 / 设置）'
};

export function recordTitle(type) {
  return TITLES[type] || type;
}

function courseClock(minutes, original) {
  return Number.isFinite(minutes) ? `${String(Math.floor(minutes / 60)).padStart(2,'0')}:${String(minutes % 60).padStart(2,'0')}` : original || '时间未设置';
}

function parse(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function limitOf(raw, fallback = 100) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(1000, Math.trunc(n)));
}

function windowOf(query, column) {
  const after = Number(query.get('after') || 0);
  const before = Number(query.get('before') || Date.now() + 60000);
  if (!Number.isSafeInteger(after) || !Number.isSafeInteger(before) || after > before)
    throw new AppError('查询时间范围无效');
  return { sql: `${column}>=? AND ${column}<=?`, params: [after, before] };
}
/* 校验设备序号或命令编号等精确查询条件，按这个条件定位同一条记录。 */
function exactFilter(query, key, column, valid, error) {
  if (!query.has(key)) return null;
  const value = query.get(key);
  if (!valid(value)) throw new AppError(error);
  return { sql: `${column}=?`, params: [value] };
}
/* 每种记录使用固定查询入口，统一分页和时间窗字段。 */
export function records(store, deviceId, type, query = new URLSearchParams()) {
  if (!RECORD_TYPES.includes(type)) throw new AppError('记录类型无效');
  const db = store.db;
  const limit = limitOf(query.get('limit'));
  if (type === 'telemetry' || type === 'events') {
    const w = exactFilter(query, 'seq', 'seq', value => /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)), '数据序号无效')
      || windowOf(query, 'sampledAt');
    const rows = db.prepare(
      `SELECT seq,channel,sampledAt,receivedAt,persistedAt,quality,digest,data,
       (SELECT transport FROM uplink_ingress i WHERE i.deviceId=uplink.deviceId AND i.seq=uplink.seq) AS transport FROM uplink
       WHERE deviceId=? AND channel=? AND ${w.sql} ORDER BY sampledAt DESC,seq DESC LIMIT ?`
    ).all(deviceId, type, ...w.params, limit).reverse();
    return {
      type, title: recordTitle(type), limit,
      columns: ['seq', 'sampledAt', 'receivedAt', 'persistedAt', 'transport', 'quality', 'values', 'evidence'],
      rows: rows.map(r => {
        const data = parse(r.data), origin = evidenceOrigin(data);
        return { ...r, data, values: data?.state?.sensors ? {...data.state.sensors,...(data.state.microphone?{microphone:data.state.microphone}:{})} : data?.sensor || data?.type || null,
          evidence: origin.eligible ? '实机通道记录' : origin.reason, evidenceEligible: origin.eligible };
      }),
      meta: { note: '原始记录全部保留；明确标记为测试的帧不参与链路曲线、实时状态和算法验收。实机通道记录仍需检查每路质量。' }
    };
  }
  if (type === 'devices') {
    const hb = db.prepare('SELECT * FROM device_status WHERE deviceId=?').get(deviceId);
    const dev = store.get('device', deviceId);
    const rows = [];
    if (hb) rows.push({
      id: deviceId, sampledAt: hb.sampledAt, receivedAt: hb.receivedAt, seq: hb.seq,
      liveAt: hb.liveAt, liveSeq: hb.liveSeq, state: parse(hb.data)?.state || null
    });
    if (dev) rows.push({
      id: deviceId, sampledAt: dev.sampledAt, receivedAt: dev.lastSeen, seq: dev.seq,
      liveAt: dev.lastSeen, liveSeq: dev.seq, state: dev.state || null
    });
    return {
      type, title: recordTitle(type), limit,
      columns: ['id', 'seq', 'sampledAt', 'receivedAt', 'liveAt'],
      rows, meta: { heartbeat: hb ? { liveAt: hb.liveAt, liveSeq: hb.liveSeq } : null }
    };
  }
  if (type === 'commands') {
    const w = windowOf(query, 'created');
    const rows = db.prepare(
      `SELECT id,device,state,created,expires,data,result FROM commands
       WHERE device=? AND ${w.sql} ORDER BY created DESC LIMIT ?`
    ).all(deviceId, ...w.params, limit).reverse();
    return {
      type, title: recordTitle(type), limit,
      columns: ['id', 'state', 'created', 'expires', 'action', 'reply'],
      rows: rows.map(r => {
        const data = parse(r.data) || {}, result = parse(r.result);
        return {
          id: r.id, state: r.state, created: r.created, expires: r.expires,
          action: data.action || '', params: data.params || null,
          result, reply: result?.reply || '', data
        };
      })
    };
  }
  if (type === 'receipts') {
    const exact = exactFilter(query, 'commandId', 'c.id', value => /^[a-zA-Z0-9_-]{8,80}$/.test(value), '命令编号无效');
    const w = exact || windowOf(query, 'h.at');
    const constraint = exact ? exact.sql : `EXISTS (SELECT 1 FROM command_hops h WHERE h.commandId=c.id AND ${w.sql})`;
    const selected = db.prepare(`SELECT c.id FROM commands c WHERE c.device=? AND ${constraint}
      ORDER BY c.created DESC LIMIT ?`).all(deviceId, ...w.params, limit).reverse();
    const hops = selected.flatMap(c => db.prepare(
      'SELECT commandId,hop,at,data FROM command_hops WHERE commandId=? ORDER BY at'
    ).all(c.id));
    const byCommand = new Map();
    for (const h of hops) {
      if (!byCommand.has(h.commandId)) byCommand.set(h.commandId, []);
      byCommand.get(h.commandId).push({ hop: h.hop, at: h.at, data: parse(h.data) });
    }
    const exactAck = exact ? byCommand.get(exact.params[0])?.find(h => h.hop === 'platformAck') : null;
    const acks = exact ? (Number.isSafeInteger(exactAck?.data?.seq) ? db.prepare(
      `SELECT seq,sampledAt,receivedAt,persistedAt,data FROM uplink WHERE deviceId=? AND channel='acks' AND seq=? AND ${REAL_UPLINK}`
    ).all(deviceId, exactAck.data.seq) : []) : db.prepare(
      `SELECT seq,sampledAt,receivedAt,data FROM uplink WHERE deviceId=? AND channel='acks'
       AND ${REAL_UPLINK} AND sampledAt>=? AND sampledAt<=? ORDER BY sampledAt DESC LIMIT ?`
    ).all(deviceId, ...w.params, limit).reverse();
    return {
      type, title: recordTitle(type), limit,
      columns: ['commandId', 'state', 'reply', 'hops', 'complete'],
      rows: selected.map(({id:commandId}) => {
        const list = byCommand.get(commandId) || [];
        const command = store.commandById(commandId);
        return { commandId, hops:list, state:command?.state, deliveryStatus:command?.deliveryStatus,
          action:command?.action, params:command?.params, reply:command?.result?.reply || '',
          complete:['platformCreated', 'edgeExecuted', 'platformAck'].every(k => list.some(h => h.hop === k)) &&
            list.some(h => h.hop === 'mqttPublished' || h.hop === 'syncOffered') };
      }),
      meta: { note: '完整链路表示四个环节均有记录；执行结果看状态与回执，灯光或声音还需实物核验。',
        ackFrames: acks.map(a => ({ ...a, data:parse(a.data) })).filter(a => !exact || a.data?.commandId === exact.params[0]) }
    };
  }
  if (type === 'parameters') {
    const latest = db.prepare(
      `SELECT seq,sampledAt,data FROM uplink WHERE deviceId=? AND channel='telemetry' AND ${REAL_UPLINK} ORDER BY sampledAt DESC LIMIT 200`
    ).all(deviceId);
    const decisions = [];
    for (const r of latest) {
      const card = parse(r.data)?.state?.sensors?.card;
      if (card?.decision) decisions.push({ seq: r.seq, sampledAt: r.sampledAt, card });
      if (decisions.length >= 5) break;
    }
    const d = decisions[0]?.card?.decision || null;
    // 校准基线只有设备侧 edge.sqlite 存着，平台侧从最新判决里还原出来
    const calibration = d ? {
      empty: d.referenceEmpty ?? null,
      card: Number.isFinite(d.referenceEmpty) && Number.isFinite(d.span) ? d.referenceEmpty + d.span : null,
      span: d.span ?? null,
      noise: d.noise ?? null,
      highRaw: d.highRaw ?? null,
      lowRaw: d.lowRaw ?? null,
      source: '从设备最新判决还原（平台库不单独存校准表）'
    } : null;
    return {
      type, title: recordTitle(type), limit,
      columns: ['algorithm', 'parameters', 'algorithmSha256', 'frozenSha256'],
      rows: decisions.map(x => ({
        seq: x.seq, sampledAt: x.sampledAt,
        value: x.card.value, quality: x.card.quality,
        raw: x.card.raw, baseline: x.card.decision.baseline,
        lowRaw: x.card.decision.lowRaw, highRaw: x.card.decision.highRaw,
        reason: x.card.decision.reason,
        parameters: x.card.decision.parameters,
        algorithm: x.card.decision.algorithm,
        algorithmSha256: x.card.decision.algorithmSha256,
        frozenSha256: x.card.decision.frozenSha256
      })),
      meta: {
        current: d ? {
          algorithm: d.algorithm, parameters: d.parameters,
          algorithmSha256: d.algorithmSha256, frozenSha256: d.frozenSha256,
          calibrationAlgorithmSha256: d.calibrationAlgorithmSha256,
          span: d.span, noise: d.noise, referenceEmpty: d.referenceEmpty
        } : null,
        calibration,
        note: !d ? '尚无可用算法判决记录。' : d.frozenSha256 ? null : '尚未写入冻结参数文件；需按已定实验计划完成独立标注对照，不能把回放当作验收通过。'
      }
    };
  }
  // business
  const snapshot = store.snapshot();
  const counts = Object.fromEntries(
    db.prepare('SELECT type,count(*) AS n FROM objects GROUP BY type').all().map(r => [r.type, r.n])
  );
  return {
    type, title: recordTitle(type), limit,
    columns: ['type', 'id', 'summary'],
    rows: [
      ...snapshot.courses.map(c => ({
        type: 'course', id: c.id,
        summary: `${c.title} 周${c.weekday} ${courseClock(c.start,c.start_time)}-${courseClock(c.end,c.end_time)}`
      })),
      ...snapshot.tasks.map(t => ({
        type: 'task', id: t.id,
        summary: `${t.title} ${t.done ? '已完成' : '未完成'}`
      })),
      { type: 'settings', id: 'settings', summary: `第1周 ${snapshot.settings.semesterStart} · 步行 ${snapshot.settings.walkMinutes} 分钟 · 设备 ${snapshot.settings.deviceId}` },
      { type: 'meta', id: 'version', summary: `计划版本 ${snapshot.version}` }
    ],
    meta: { counts }
  };
}
/* 列出可浏览的记录类型与计数，供数据库页面初始化。 */
export function recordIndex(store, deviceId) {
  const db = store.db;
  const n = (sql, ...p) => db.prepare(sql).get(...p)?.n || 0;
  return {
    deviceId,
    types: RECORD_TYPES.map(type => ({
      type, title: recordTitle(type),
      count: type === 'telemetry' ? n("SELECT count(*) AS n FROM uplink WHERE deviceId=? AND channel='telemetry'", deviceId)
        : type === 'events' ? n("SELECT count(*) AS n FROM uplink WHERE deviceId=? AND channel='events'", deviceId)
          : type === 'commands' ? n('SELECT count(*) AS n FROM commands WHERE device=?', deviceId)
            : type === 'receipts' ? n('SELECT count(DISTINCT h.commandId) AS n FROM command_hops h JOIN commands c ON c.id=h.commandId WHERE c.device=?', deviceId)
              : type === 'devices' ? (n('SELECT count(*) AS n FROM device_status WHERE deviceId=?', deviceId) ? 1 : 0)
                : type === 'parameters' ? records(store, deviceId, 'parameters').rows.length
                  : records(store, deviceId, 'business').rows.length
    })),
    provenance: {
      rawUplink: n('SELECT count(*) AS n FROM uplink WHERE deviceId=?', deviceId),
      eligibleUplink: n(`SELECT count(*) AS n FROM uplink WHERE deviceId=? AND ${REAL_UPLINK}`, deviceId),
      excludedTestFrames: n(`SELECT count(*) AS n FROM uplink WHERE deviceId=? AND ${EXCLUDED_UPLINK}`, deviceId)
    }
  };
}

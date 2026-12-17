import { AppError } from './common.mjs';
import { devicePresence, latestTelemetry } from './transport.mjs';
/* 把云端已入库的近实时数据组装成 SSE。网页用它更新读数和链路状态。 */
/* 只挑页面需展示的设备字段、采样与入库信息，减少推送负载。 */ export function liveTelemetrySnapshot(store, deviceId, at = Date.now()) {
  const record = store.get('device', deviceId);
  const latest = latestTelemetry(store, deviceId);
  const {heartbeat,online,lastSeen} = devicePresence(store, deviceId, at, record);
  const state = record?.state;
  return {
    at, deviceId, online, lastSeen,
    storage: {
      cloudPaused: store.sensorHistoryAllowed?.() === false,
      edgePaused: Boolean(online && heartbeat?.data && JSON.parse(heartbeat.data).sensorHistoryPaused === true),
    },
    device: record ? {
      id: record.id, seq: record.seq, sampledAt: record.sampledAt, protocol: record.protocol,
      lastSeen: record.lastSeen, planVersion: record.planVersion,
      state: {
        sensors: state?.sensors, microphone: state?.microphone, actuator: state?.actuator,
        ...(state?.camera && { camera: { available: state.camera.available === true } }),
        display: {seenAt: state?.display?.seenAt}, displayMode: state?.displayMode,
        network: {mqtt: state?.network?.mqtt === true}, clockValid: state?.clockValid === true,
      },
    } : null,
    uplink: latest ? {
      seq: latest.seq, sampledAt: latest.sampledAt, receivedAt: latest.receivedAt,
      persistedAt: latest.persistedAt, transport: latest.transport, quality: latest.quality,
    } : null,
  };
}
/* 管理订阅连接、心跳和广播，共享一份快照避免每个页面各自计算。 */
export function createTelemetryStream(read, {heartbeatMs = 6000, maxClients = 48} = {}) {
  const clients = new Set();
  let queued = null;
  let lastVersion = '';

  function send(client, data) {
    const {response} = client;
    if (response.destroyed || response.writableEnded || response.writableNeedDrain) {
      clients.delete(client);
      response.destroy();
      return;
    }
    response.write(`data: ${data}\n\n`);
  }

  function publish(heartbeat = false) {
    for (const client of clients) {
      if (client.authorized()) continue;
      clients.delete(client);
      client.response.end();
    }
    if (!clients.size) return;
    const snapshot = read();
    const version = JSON.stringify([
      snapshot.device?.seq, snapshot.device?.sampledAt,
      snapshot.lastSeen, snapshot.uplink?.seq, snapshot.online,
    ]);
    if (!heartbeat && version === lastVersion) return;
    lastVersion = version;
    const data = JSON.stringify(snapshot);
    for (const client of clients) send(client, data);
  }

  function broadcast(heartbeat) {
    try {
      publish(heartbeat);
    } catch (error) {
      console.error('实时遥测推送失败', error.message);
    }
  }

  const heartbeat = setInterval(() => broadcast(true), heartbeatMs);
  heartbeat.unref();

  return {
    open(response, authorized) {
      if (clients.size >= maxClients) throw new AppError('实时连接繁忙，网页将定时刷新', 503);
      const first = JSON.stringify(read());
      const client = {response, authorized};
      const remove = () => clients.delete(client);
      response.once('close', remove);
      response.once('error', remove);
      clients.add(client);
      response.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-transform',
        'X-Accel-Buffering': 'no',
      });
      response.write(`retry: 2000\ndata: ${first}\n\n`);
    },
    changed() {
      if (queued !== null || !clients.size) return;
      queued = setImmediate(() => {
        queued = null;
        broadcast(false);
      });
    },
    close() {
      clearInterval(heartbeat);
      if (queued !== null) clearImmediate(queued);
      for (const {response} of clients) response.end();
      clients.clear();
    },
  };
}

export const liveModeLabels = {
  connecting: '正在连接',
  live: '实时推送',
  polling: '定时补读',
  offline: '连接中断',
  paused: '返回页面后继续同步',
  unauthorized: '请先配对',
};
/* 设备实时订阅客户端。正常用 SSE，推送不可用时改为定时查询。 */
/* 管理实时连接、刷新周期与页面可见性。外层接收快照和连接模式的变化。 */ export function watchTelemetry({onSnapshot, onMode, onUnauthorized}) {
  let source, reconnectTimer, watchdog, pollTimer, pollRequest;
  let stopped = false, streaming = false, retryDelay = 1800, mode;
  const canRead = () => !stopped && !document.hidden && navigator.onLine;

  function setMode(next) {
    if (mode === next) return;
    mode = next;
    onMode(next);
  }

  function stopPoll() {
    clearTimeout(pollTimer);
    pollTimer = undefined;
    pollRequest?.abort();
    pollRequest = undefined;
  }

  function closeSource() {
    source?.close();
    source = undefined;
    streaming = false;
    clearTimeout(watchdog);
  }

  async function poll() {
    if (!canRead() || streaming || pollRequest) return;
    const request = new AbortController();
    pollRequest = request;
    const timeout = setTimeout(() => request.abort(), 6500);
    try {
      const response = await fetch('/api/live', {cache: 'no-store', signal: request.signal});
      if (pollRequest !== request) return;
      if (response.status === 401) {
        stop();
        setMode('unauthorized');
        onUnauthorized?.();
        return;
      }
      if (!response.ok) throw new Error('telemetry request failed');
      const snapshot = await response.json();
      if (pollRequest !== request) return;
      setMode('polling');
      onSnapshot(snapshot, 'polling');
    } catch {
      if (pollRequest === request) setMode('offline');
    } finally {
      clearTimeout(timeout);
      if (pollRequest === request) {
        pollRequest = undefined;
        pollTimer = setTimeout(() => {
          pollTimer = undefined;
          poll();
        }, 3000);
      }
    }
  }

  function fallback() {
    closeSource();
    if (!canRead()) return;
    if (mode === 'live') setMode('connecting');
    // 推送断开时先补读最新快照，同时逐步延长下一次推送重连的等待。
    if (!pollTimer) poll();
    if (typeof EventSource === 'function') {
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(connect, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 12_000);
    }
  }
  /* 为当前页面接通实时事件流，为连接故障和重新上线安排恢复路径。 */
  function connect() {
    if (!canRead()) return;
    if (typeof EventSource !== 'function') {
      fallback();
      return;
    }
    const connection = new EventSource('/api/live/stream');
    source = connection;
    watchdog = setTimeout(fallback, 4000);
    connection.onmessage = event => {
      if (source !== connection) return;
      let snapshot;
      try {
        snapshot = JSON.parse(event.data);
        if (!Number.isFinite(snapshot.at)) throw new Error('invalid snapshot');
      } catch {
        fallback();
        return;
      }
      streaming = true;
      retryDelay = 1800;
      clearTimeout(watchdog);
      watchdog = setTimeout(fallback, 15_000);
      stopPoll();
      setMode('live');
      onSnapshot(snapshot, 'live');
    };
    connection.onerror = () => {
      if (source === connection) fallback();
    };
  }

  function disconnect() {
    clearTimeout(reconnectTimer);
    closeSource();
    stopPoll();
  }

  function resume() {
    disconnect();
    retryDelay = 1800;
    if (document.hidden) setMode('paused');
    else if (!navigator.onLine) setMode('offline');
    else {
      setMode('connecting');
      connect();
    }
  }

  function pause() {
    disconnect();
    setMode('paused');
  }

  const restore = event => { if (event.persisted) resume(); };
  const listeners = [
    [document, 'visibilitychange', resume],
    [window, 'online', resume], [window, 'offline', resume],
    [window, 'pagehide', pause], [window, 'pageshow', restore],
  ];
  function stop() {
    stopped = true;
    disconnect();
    for (const [target, name, handler] of listeners) target.removeEventListener(name, handler);
  }
  for (const [target, name, handler] of listeners) target.addEventListener(name, handler);
  resume();
  return stop;
}
/* 用服务端给出的入库时间和浏览器观察时钟显示读数已过多久。 */
export function sincePersisted(snapshot, seenAt) {
  if (!Number.isFinite(snapshot?.uplink?.persistedAt)) return '等待设备上报';
  const age = Math.max(0, snapshot.at - snapshot.uplink.persistedAt + performance.now() - seenAt);
  if (age > 60_000) return Math.floor(age / 60_000) + ' 分钟前入库';
  return (age / 1000).toFixed(1) + ' 秒前入库';
}

export function recentCapture(snapshot, seenAt) {
  if (!Number.isFinite(snapshot?.uplink?.sampledAt) || snapshot.device?.state?.clockValid === false) return false;
  const age = snapshot.at + performance.now() - seenAt - snapshot.uplink.sampledAt;
  return age >= -5000 && age < 15_000;
}

export function telemetryPresence(snapshot, seenAt, mode, at = performance.now()) {
  if (!snapshot || !['live','polling'].includes(mode) || at - seenAt >= 15_000) return 'unknown';
  if (!snapshot.online) return 'offline';
  const lastSeen = snapshot.lastSeen ?? snapshot.device?.lastSeen;
  return lastSeen > 0 && snapshot.at + at - seenAt - lastSeen < 30_000
    ? 'online' : 'offline';
}

const duration = 35_000;
/* 网页侧链路测时。结合对云端时钟的估计，整理采样到上屏的延迟。 */
/* 根据多次请求的往返时间挑选可用时钟偏移，避免直接把设备间时钟差当传输延迟。 */ export function clockEstimate(probes) {
  const low = Math.max(...probes.map(p => p.serverAt - p.end - 1));
  const high = Math.min(...probes.map(p => p.serverAt - p.start + 1));
  if (!Number.isFinite(low) || !Number.isFinite(high) || low > high) {
    throw new Error('手机和云端的校时结果不稳定，请重新测速。');
  }
  return {offset:(low + high) / 2, error:Math.ceil((high - low) / 2)};
}

export function latencySummary(values) {
  const sorted = [...values].sort((a,b) => a - b);
  const n = sorted.length;
  if (!n) return null;
  return {
    median:Math.round((sorted[(n - 1) >> 1] + sorted[n >> 1]) / 2),
    p95:Math.round(sorted[Math.ceil(n * .95) - 1]),
  };
}

async function clockProbes(count) {
  const probes = [];
  for (let i = 0; i < count; i++) {
    const start = performance.now();
    const response = await fetch('/api/health',{cache:'no-store',signal:AbortSignal.timeout(3500)});
    if (!response.ok) throw new Error('云端时钟接口暂不可用，请重试。');
    const {time:serverAt} = await response.json();
    const end = performance.now();
    if (Number.isFinite(serverAt)) probes.push({start,end,serverAt});
  }
  return probes;
}
/* 按本轮观察样本汇总延迟与数量，并附上时钟估计的依据。 */
function sessionReport(samples, clock) {
  const afterWrite = latencySummary(samples.map(s => s.shownAt + clock.offset - s.persistedAt));
  const fromSensor = samples.filter(s => s.edgeClockValid);
  const afterSample = latencySummary(fromSensor.map(s => s.shownAt + clock.offset - s.sampledAt));
  const counts = new Map();
  for (const s of samples) counts.set(s.transport, (counts.get(s.transport) || 0) + 1);
  return [
    '全知镜手机测速',
    `推送样本 ${samples.length} 条，序号 ${samples[0].seq}–${samples.at(-1).seq}（${[...counts].map(([type,n])=>type+' '+n).join('，')}）`,
    `入库到页面更新中位 ${afterWrite.median} ms，P95 ${afterWrite.p95} ms，手机校时误差约 ±${clock.error} ms`,
    afterSample
      ? `采样到页面更新中位 ${afterSample.median} ms，P95 ${afterSample.p95} ms（树莓派报告已校时，${fromSensor.length} 条）`
      : '等待树莓派校时后可测采样到页面更新的时延。',
  ].join('\n');
}
/* 管理测时窗口的开始、采样、结束和可导出的统计结果。 */
export function setupLiveTiming() {
  const measure = document.getElementById('mobile-timing');
  if (new URLSearchParams(location.search).get('latency') !== '1' || !measure) return {};
  measure.hidden = false;
  const start = document.getElementById('timing-start');
  const copy = document.getElementById('timing-copy');
  const status = document.getElementById('timing-status');
  const result = document.getElementById('timing-result');
  let mode, run, latestSeq, lastOnline;

  function stop(message) {
    if (!run) return;
    clearInterval(run.ticker);
    clearTimeout(run.timeout);
    run = null;
    start.disabled = false;
    status.textContent = message;
  }

  async function finish(current) {
    if (current !== run) return;
    current.collecting = false;
    clearInterval(current.ticker);
    status.textContent = '正在复核校时结果…';
    try {
      if (current.samples.length < 8) throw new Error('新推送样本不足 8 条，等设备稳定后再测。');
      const check = await clockProbes(3);
      if (current !== run) return;
      const clock = clockEstimate([...current.probes,...check]);
      result.value = sessionReport(current.samples,clock);
      result.hidden = false;
      copy.hidden = false;
      stop('测完了，请复制结果发回。');
    } catch (error) {
      if (current === run) stop(error.message);
    }
  }

  start.onclick = async () => {
    if (run) return;
    if (mode !== 'live' || !lastOnline) {
      status.textContent = '等上方显示「实时推送」和「树莓派在线」，再开始测速。';
      return;
    }
    const current = {samples:[],collecting:false};
    run = current;
    start.disabled = true;
    result.hidden = true;
    copy.hidden = true;
    status.textContent = '正在校准手机和服务器的时钟…';
    try {
      current.probes = await clockProbes(5);
      if (current !== run) return;
      const check = clockEstimate(current.probes);
      current.startAt = performance.now();
      current.after = current.startAt + check.offset - check.error;
      current.collecting = true;
      const tick = () => {
        const remaining = Math.max(0,Math.ceil((duration - performance.now() + current.startAt) / 1000));
        status.textContent = `已收到 ${current.samples.length} 条新推送 · 还需约 ${remaining} 秒`;
      };
      tick();
      current.ticker = setInterval(tick,1000);
      current.timeout = setTimeout(() => finish(current),duration);
    } catch (error) {
      if (current === run) stop(error.message);
    }
  };

  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(result.value);
      status.textContent = '结果已复制。';
    } catch {
      result.focus();
      result.select();
      status.textContent = '请复制已选中的测速结果。';
    }
  };

  return {
    mode(value) {
      mode = value;
      if (value !== 'live') stop('实时推送中断。恢复后可再测一次。');
    },
    sample(snapshot, source) {
      lastOnline = snapshot.online;
      const u = snapshot.uplink;
      if (!u || u.seq === latestSeq) return;
      latestSeq = u.seq;
      if (!run?.collecting || !lastOnline || source !== 'live' ||
          !Number.isFinite(u.persistedAt) || u.persistedAt < run.after) return;
      const age = u.receivedAt - u.sampledAt;
      run.samples.push({
        seq:u.seq, persistedAt:u.persistedAt, sampledAt:u.sampledAt, shownAt:performance.now(),
        transport:({mqtt:'MQTT',https:'HTTPS',http:'HTTP'})[u.transport] || '通道未记录',
        edgeClockValid:snapshot.device?.seq===u.seq && snapshot.device.state?.clockValid === true &&
          Number.isFinite(age) && age >= -5000 && age < 15_000,
      });
    },
  };
}

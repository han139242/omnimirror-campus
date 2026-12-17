/* 从一帧中找到指定传感器的值与质量标记，供各图表共用。 */ export function reading(row,key){return key==='microphone'?row?.data?.state?.microphone:row?.data?.state?.sensors?.[key];}
/* 监测页图表数据转换。统一处理单位、坐标范围、异常标记和缺测断点。 */
const MINIMUM_AXIS_SPAN = {lx: 2, '°C': 2, '%': 4, ADC: 1000};
const TIME_STEPS = [1, 2, 5, 10, 15, 30, 60].map(minutes => minutes * 60_000);
const TELEMETRY_GAP_MS = 10_000; // The edge normally publishes a snapshot about every two seconds.
/* 结合单位和实际分布选择纵轴范围，以便比较同一传感器的变化。 */
export function bounds(key, unit, values) {
  if (key === 'pir') return {min: 0, max: 1, ticks: [0, 1]};
  if (key === 'microphone') return {min: -96, max: 0, ticks: [-96, -72, -48, -24, 0]};

  const low = Math.min(...values), high = Math.max(...values);
  const minimumSpan = MINIMUM_AXIS_SPAN[unit] ?? 1;
  const span = Math.max(minimumSpan, (high - low) * 1.08);
  const center = (low + high) / 2;
  let min = center - span / 2, max = center + span / 2;
  if ((key === 'light' || unit === '%') && min < 0) {
    max -= min;
    min = 0;
  }
  if (unit === '%' && max > 100) {
    min = Math.max(0, min - (max - 100));
    max = 100;
  }

  const target = (max - min) / 4;
  const magnitude = 10 ** Math.floor(Math.log10(target));
  const factor = [1, 2, 2.5, 5, 10].find(f => target / magnitude <= f * (1 + 1e-10));
  const step = factor * magnitude;
  const first = Math.floor(min / step + 1e-10), last = Math.ceil(max / step - 1e-10);
  const ticks = Array.from({length: last - first + 1}, (_, index) => (first + index) * step);
  return {min: ticks[0], max: ticks.at(-1), ticks};
}

export function timeTicks(from, to, maxLabels) {
  const step = TIME_STEPS.find(value => value >= (to - from) / maxLabels) ?? TIME_STEPS.at(-1);
  const first = Math.ceil(from / step) * step;
  const ticks = [];
  for (let at = first; at <= to; at += step) ticks.push(at);
  return ticks;
}

export function chartValue(key, unit, sample, readValue) {
  if (sample?.quality !== 'ok' && !(key === 'card' && sample?.quality === 'uncalibrated')) return null;
  if (key === 'card' && sample.rawQuality === 'error') return null;
  const value = readValue(sample);
  if (!Number.isFinite(value)) return null;
  if (key === 'microphone' && (value < -96 || value > 0)) return null;
  if (key === 'light' && value < 0 || unit === '%' && (value < 0 || value > 100)) return null;
  return value;
}

export function usualTrayValues(values, calibrationSpan) {
  // Use the middle 90% to estimate the typical range. Keep readings well outside it
  // available in the full view and allow at least two card-load spans beyond either end.
  const tail = Math.floor(values.length * .05);
  if (tail === 0) return values;
  const ordered = [...values].sort((a, b) => a - b);
  const low = ordered[tail], high = ordered[ordered.length - tail - 1];
  const span = Math.max(high - low, Math.abs(calibrationSpan) || 0, MINIMUM_AXIS_SPAN.ADC);
  return values.filter(value => value >= low - 2 * span && value <= high + 2 * span);
}
/* 拆开无效读数或采样间断，曲线留空以反映缺失。 */
export function splitPlot(points, {min, max}) {
  const runs = [], outside = [];
  let previous;
  for (const point of points) {
    if (point.y === null) {
      previous = undefined;
      continue;
    }
    if (point.y < min || point.y > max) {
      outside.push(point);
      previous = undefined;
      continue;
    }
    if (!previous || point.x - previous.x > TELEMETRY_GAP_MS) runs.push([]);
    runs.at(-1).push(point);
    previous = point;
  }
  return {runs, outside};
}

export function chartNote(key,unit,rows,value){
 const entries=rows.map(row=>reading(row,key)).filter(s=>s?.quality==='ok'&&chartValue(key,unit,s,value)!==null);
 if(!entries.length)return '';
 const values=entries.map(value),different=new Set(values),stamps=new Set(entries.map(s=>s.at)),last=values.at(-1);
 if(key==='pir'){
  const points=rows.map(row=>{
   const sample=reading(row,key);
   return {x:row.sampledAt??sample?.at,y:chartValue(key,unit,sample,value)};
  });
  const {runs}=splitPlot(points,{min:0,max:1});
  const changes=runs.reduce((total,run)=>total+run.filter((point,i)=>i>0&&point.y!==run[i-1].y).length,0);
  if(changes)return `连续样本中观察到 ${changes} 次电平变化；1为高电平，0为低电平。`;
  if(different.size>1)return '读到了两种状态，期间有缺测，无法确认完整切换。';
  return last===1?'本窗口有效读数持续为高电平；需结合静置、模块保持时间及实际接线核对。':'本窗口有效读数为低电平，尚未捕获触发。';
 }
 if(key==='climate'&&unit==='%'&&different.size===1&&stamps.size>1)return `读数稳定在 ${last}%；采样时间已更新 ${stamps.size} 次。稳定读数不会人为添加波动。`;
 if(key==='microphone')return '数字输入强度：最近2秒短帧RMS的最大值，非校准声压分贝；包含环境声和音箱回声，不保存录音。';
 return '';
}

/* 实时监测页。把感知读数、上云时间、下行回执和答辩取证放在同一页面。 */ import {reading,bounds,timeTicks,chartValue,usualTrayValues,splitPlot,chartNote} from './telemetry-view.js';
import {watchTelemetry,liveModeLabels,sincePersisted,recentCapture,telemetryPresence} from './live-client.js';
import {setupLiveTiming} from './live-timing.js';
import {qualityLabel} from './records-language.js';
const $=id=>document.getElementById(id),date=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
const timing=setupLiveTiming();
const stamp=n=>Number.isFinite(n)?date.format(n)+'.'+String(n%1000).padStart(3,'0'):'未收到';
const node=(tag,text)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;return e;};
let rows=[],chainRunning=false,historyRunning=false,historyRequest=0;
let historyRange, exportingHistory=false, eventsRunning=false;
const pushedHistory=new Map(), historyLimit=10000;
let liveSnapshot,liveSeenAt=0,liveMode='connecting',observedSeq,observedAt,observedVia;
async function get(path,timeout=12000){
  const r=await fetch(path,{cache:'no-store',signal:AbortSignal.timeout(timeout)});
  if(r.status===401)throw new Error('请返回计划页输入配对码，再打开链路页。');
  if(!r.ok){
    const data=await r.json().catch(()=>null);
    const error=new Error(data?.error||'记录暂时无法读取，请检查平台连接。');
    error.status=r.status;
    throw error;
  }
  return r.json();
}
function point(list,label,at,extra=''){const li=node('li',label),detail=node('span',`${stamp(at)}${extra?' · '+extra:''}`);li.append(detail);list.append(li);}
const metrics = {
  light: ['light', '环境光照', 'lx', s => s.value],
  temperature: ['climate', '室内温度', '°C', s => s.value?.temperature],
  humidity: ['climate', '相对湿度', '%', s => s.value?.humidity],
  card: ['card', '托盘原始读数', 'ADC', s => s.raw],
  pir: ['pir', '人体移动', '', s => typeof s.value === 'boolean' ? Number(s.value) : null],
  microphone: ['microphone', '麦克风输入强度', 'dBFS', s => s.value?.dbfs],
};
const plotTime = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const axisTime = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const readingNumber = new Intl.NumberFormat('zh-CN', { useGrouping: false, maximumFractionDigits: 1 });
const climateNumber = new Intl.NumberFormat('zh-CN', { useGrouping: false, minimumFractionDigits: 1, maximumFractionDigits: 1 });
const adcNumber = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 });
const formatNumber = (key, value) => (key === 'climate' ? climateNumber : key === 'card' ? adcNumber : readingNumber).format(value);
let useFullTrayRange = false;
const chartPlots = new Map();
const resizePlots = new ResizeObserver(entries => {
  for (const {target} of entries) {
    const plot = chartPlots.get(target);
    if (plot) drawHistory(target, plot);
  }
});
const cardLabels = { present: '卡片在托盘', removed: '卡片已取走', empty: '空托盘' };
/* 在画布上按真实时间和质量绘制历史曲线，各传感器使用各自单位。 */
function drawHistory(canvas, {key, axis, runs, outside, from, to}) {
  const width = canvas.clientWidth, height = canvas.clientHeight;
  if (!width || !height) return;
  const resolution = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(width * resolution);
  canvas.height = Math.round(height * resolution);
  const ctx = canvas.getContext('2d');
  ctx.scale(resolution, resolution);

  const {min, max, ticks} = axis;
  ctx.font = '12px ' + getComputedStyle(canvas).fontFamily;
  const left = 62, right = width - 22, top = 12, bottom = height - 28;
  const x = value => left + (right - left) * (value - from) / (to - from);
  const y = value => bottom - (bottom - top) * (value - min) / (max - min);

  ctx.fillStyle = '#52635b';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (const v of ticks) {
    const label = key === 'pir' ? (v ? '有移动' : '无移动') : formatNumber(key, v);
    ctx.strokeStyle = key !== 'pir' && v === 0 ? '#a8bbb0' : '#dce5dd';
    ctx.beginPath();
    ctx.moveTo(left, y(v));
    ctx.lineTo(right, y(v));
    ctx.stroke();
    ctx.fillText(label, left - 8, y(v), left - 12);
  }
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'center';
  ctx.strokeStyle = '#a8bbb0';
  for (const at of timeTicks(from, to, width >= 300 ? 5 : 3)) {
    ctx.beginPath();
    ctx.moveTo(x(at), bottom);
    ctx.lineTo(x(at), bottom + 4);
    ctx.stroke();
    ctx.fillText(axisTime.format(at), x(at), height - 7);
  }

  ctx.strokeStyle = '#236454';
  ctx.fillStyle = '#236454';
  ctx.lineWidth = 2;
  for (const run of runs) {
    ctx.beginPath();
    const first = run[0];
    if (run.length === 1) {
      ctx.arc(x(first.x), y(first.y), 2.5, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.moveTo(x(first.x), y(first.y));
      for (let i = 1; i < run.length; i++) {
        if (key === 'pir') ctx.lineTo(x(run[i].x), y(run[i - 1].y));
        ctx.lineTo(x(run[i].x), y(run[i].y));
      }
      ctx.stroke();
    }
  }

  ctx.fillStyle = '#8b531d';
  for (const point of outside) {
    const below = point.y < min, edge = below ? bottom : top;
    const center = x(point.x), base = edge + (below ? -7 : 7);
    ctx.beginPath();
    ctx.moveTo(center, edge);
    ctx.lineTo(center - 4, base);
    ctx.lineTo(center + 4, base);
    ctx.closePath();
    ctx.fill();
  }
}

function addTrayScaleControl(box, canvas, plot, points, values) {
  const usual = {axis: plot.axis, runs: plot.runs, outside: plot.outside};
  const fullAxis = bounds('card', 'ADC', values);
  const full = {axis: fullAxis, ...splitPlot(points, fullAxis)};
  const controls = node('div'), caption = node('span'), toggle = node('button');
  controls.className = 'chart-scale';
  toggle.type = 'button';
  toggle.dataset.chartScale = '';
  const update = () => {
    Object.assign(plot, useFullTrayRange ? full : usual);
    caption.textContent = useFullTrayRange ? '当前显示全范围' : `${usual.outside.length} 条超出纵轴范围`;
    toggle.textContent = useFullTrayRange ? '恢复常用范围' : '查看全范围';
    drawHistory(canvas, plot);
  };
  toggle.onclick = () => {
    useFullTrayRange = !useFullTrayRange;
    update();
  };
  controls.append(caption, toggle);
  box.append(controls);
  update();
}
/* 为每种指标创建图表与读数。称重图可切查看合适的读数尺度。 */
function historyChart(metric, [key, title, unit, value], {from, to}, isExpanded) {
  const box = node('article'), head = node('div');
  box.className = 'chart';
  box.dataset.historyMetric = metric;
  head.className = 'chart-heading';
  const last = reading(rows.at(-1), key);
  const latest = chartValue(key, unit, last, value);
  const status = latest !== null
    ? key === 'pir' ? (latest ? '检测到移动' : '未检测到移动') : formatNumber(key, latest) + ' ' + unit
    : last && last.quality !== 'ok' ? qualityLabel(last.quality) : '—';
  head.append(node('h3', title), node('p', status));
  box.append(head);

  const points = rows.map(row => ({x: row.sampledAt, y: chartValue(key, unit, reading(row, key), value)}));
  const values = points.map(point => point.y).filter(value => value !== null);
  const decision = key === 'card' ? last?.decision : null;
  const summaryId = `chart-summary-${metric}`;
  let outside = 0;
  if (values.length) {
    const canvas = node('canvas');
    canvas.setAttribute('aria-label', `${title}${key === 'pir' ? '状态阶梯图' : '历史折线图'}${unit ? '，单位 ' + unit : ''}`);
    canvas.setAttribute('aria-describedby', summaryId);
    canvas.setAttribute('role', 'img');
    box.append(canvas);
    const axis = bounds(key, unit, key === 'card' ? usualTrayValues(values, decision?.span) : values);
    const plot = {key, axis, from, to, ...splitPlot(points, axis)};
    chartPlots.set(canvas, plot);
    outside = plot.outside.length;
    if (outside) addTrayScaleControl(box, canvas, plot, points, values);
  } else {
    const empty = node('p', '该时段没有有效读数');
    empty.className = 'chart-empty';
    box.append(empty);
  }

  const note = chartNote(key, unit, rows, value);
  if (points.length) {
    const detail = node('details');
    detail.className = 'chart-detail';
    detail.open = isExpanded;
    detail.append(node('summary', decision ? '采样及托盘判定详情' : '采样详情'));
    const unavailable = points.length - values.length;
    const preheating = key === 'pir' ? rows.filter(row => reading(row,key)?.quality === 'warming').length : 0;
    const missing = unavailable ? `。${unavailable} 条无有效值，图上留空${preheating ? `（其中 ${preheating} 条在预热期）` : ''}` : '';
    const limits = values.length && key !== 'pir'
      ? `，最低 ${formatNumber(key, Math.min(...values))} ${unit}，最高 ${formatNumber(key, Math.max(...values))} ${unit}` : '';
    const description = node('p', `${values.length} 条有效读数${limits}${missing}${outside ? `。常用范围内以三角标记 ${outside} 条超出刻度的读数` : ''}。`);
    description.id = summaryId;
    detail.append(description);
    if (last) detail.append(node('p', '最近一帧 ' + stamp(last.at) + ' · ' + qualityLabel(last.quality)));
    if (note) detail.append(node('p', note));
    if (key === 'card') detail.append(node('p', 'ADC 为称重模块的原始读数。'));
    if (decision) {
      const state = cardLabels[last.value] || '等待稳定';
      detail.append(node('p', state + ' · 基线 ' + decision.baseline + ' · 阈值 ' + Math.round(decision.lowRaw) + ' / ' + Math.round(decision.highRaw)));
      detail.append(node('p', decision.reason + (decision.baselineUpdating ? ' · 正在慢更新空盘基线' : '')));
    }
    box.append(detail);
  }
  return box;
}

function renderHistoryCharts(range) {
  const grid = $('charts');
  const expanded = new Set([...grid.querySelectorAll('details[open]')].map(detail => detail.closest('article').dataset.historyMetric));
  const active = document.activeElement;
  const focus = active?.closest('#charts article')?.dataset.historyMetric;
  const focusTarget = active?.matches('[data-chart-scale]') ? '[data-chart-scale]' : 'summary';
  resizePlots.disconnect();
  chartPlots.clear();
  const charts = Object.entries(metrics).map(([metric, definition]) => historyChart(metric, definition, range, expanded.has(metric)));
  grid.replaceChildren(...charts);
  for (const canvas of chartPlots.keys()) resizePlots.observe(canvas);
  if (focus) {
    const chart = charts.find(chart => chart.dataset.historyMetric === focus);
    (chart?.querySelector(focusTarget) || chart?.querySelector('summary'))?.focus({preventScroll:true});
  }
}
/* 用采样序号或命令编号生成记录页的精确查询链接。 */
function traceLink(id,type,key,value){
  const link=$(id);
  link.hidden=value===undefined||value===null;
  if(link.hidden)link.removeAttribute('href');
  else link.href='/records?'+new URLSearchParams({type,[key]:String(value)});
}
function traceStatus(id,text,state='waiting') {
  const status=$(id);
  if(status.textContent!==text)status.textContent=text;
  if(status.dataset.state!==state)status.dataset.state=state;
}
function showUplinkStatus(uplink,current,pressure) {
  if(pressure){traceStatus('uplink-status',pressure,'error');return;}
  /* 「数据已到云端」要求平台接收与入库两个时间都齐全。 */ const received=Number.isFinite(uplink?.receivedAt) && Number.isFinite(uplink?.persistedAt);
  if(received && current)traceStatus('uplink-status','数据已到云端','success');
  else traceStatus('uplink-status',received?'上次数据已到云端':'等待数据上报');
}
const commandStatuses = {
  pending: ['等待设备执行'],
  executed: ['指令执行成功','success'],
  failed: ['指令执行失败','error'],
  expired: ['指令已过期，设备未执行','error'],
  timeout: ['回执超时，执行结果待确认'],
};
function showPresence(presence) {
  const name=liveSnapshot?.deviceId==='campus-qa'?'测试设备':'树莓派';
  const status=$('online'), text=presence==='online'?name+'在线':presence==='offline'?name+'离线':'设备状态待确认';
  if(status.textContent!==text)status.textContent=text;
  status.dataset.online=presence==='unknown'?'unknown':String(presence==='online');
}
function renderUplink(u, source) {
  const up=$('up');
  up.replaceChildren();
  if (u?.seq !== observedSeq) {  // 首次看到新序号时，才记录浏览器这一端的时间。
    observedSeq=u?.seq;
    observedAt=Date.now();
    observedVia=source;
  }
  point(up,'感知层 / 树莓派采集',u?.sampledAt,u?'序号 '+u.seq:'');
  point(up,'网络层 / 云平台接收',u?.receivedAt);
  point(up,'平台层 / SQLite 入库',u?.persistedAt);
  point(up,'应用层 / 本页'+(observedVia==='live'?'收到推送':'读取记录'),u?observedAt:undefined);
  if(u?.sampledAt>u?.receivedAt)up.append(node('li','设备采集时间比云端接收时间晚 '+(u.sampledAt-u.receivedAt)+' ms，测量链路时延前需要校时。'));
  const ingress={mqtt:'MQTT',https:'HTTPS',http:'HTTP'}[u?.transport];
  $('transport').textContent=u?('首次入库通道 · '+(ingress||'未记录')):'等待设备上报';
  $('persist-latency').textContent=u?.persistedAt>=u?.receivedAt?'云端接收到入库 '+(u.persistedAt-u.receivedAt)+' ms':'';
  traceLink('trace-uplink','telemetry','seq',u?.seq);
}
const sensorValues = {
  pir: s => typeof s.value === 'boolean' ? (s.value?'检测到移动':'未检测到移动') : null,
  card: s => cardLabels[s.value],
  climate: s => Number.isFinite(s.value?.temperature)&&Number.isFinite(s.value?.humidity)
    ? [[s.value.temperature,'°C'],[s.value.humidity,'%']] : null,
  light: s => Number.isFinite(s.value) ? [[s.value,'lx']] : null,
};
function showReading(element, key, value) {
  if (!Array.isArray(value)) {
    element.textContent = value;
    return;
  }
  const parts = [];
  for (const [number, unit] of value) {
    if (parts.length) {
      const divider = node('span', '/');
      divider.className = 'reading-divider';
      parts.push(divider);
    }
    const suffix = node('span', unit);
    suffix.className = 'reading-unit';
    parts.push(node('span', formatNumber(key, number)), suffix);
  }
  element.replaceChildren(...parts);
}
function showAge(){
  const presence=telemetryPresence(liveSnapshot,liveSeenAt,liveMode);
  const late=!recentCapture(liveSnapshot,liveSeenAt);
  const storage=liveSnapshot?.storage;
  const pressure=storage?.cloudPaused?'云端磁盘保护中，暂缓传感器入库'
    :storage?.edgePaused&&presence==='online'?'树莓派磁盘保护中，暂缓保存传感器记录':'';
  const suffix=presence!=='online'?' · 上次记录'
    : liveSnapshot.device?.state?.clockValid===false?' · 设备时间待校验'
    : late?' · 等待读数更新':'';
  showPresence(presence);
  if(liveSnapshot)showUplinkStatus(liveSnapshot.uplink,presence==='online'&&!late,pressure);
  $('live-age').textContent=pressure||(liveSnapshot?.uplink
    ? '#'+liveSnapshot.uplink.seq+' · '+sincePersisted(liveSnapshot,liveSeenAt)+suffix
    : '等待设备上报');
  $('live-age').closest('.live-board').dataset.stale=String(Boolean(pressure)||late||presence!=='online');
}
/* 用最新快照刷新在线状态、即时读数和当前上行路径。 */ function renderLive(snapshot, source) {
  liveSnapshot=snapshot;
  liveSeenAt=performance.now();
  const {device,uplink}=snapshot, test=snapshot.deviceId==='campus-qa';
  if(test)document.querySelector('.chain-context').textContent='隔离联调 · 测试数据';
  showAge();
  if(uplink?.seq!==observedSeq||!$('up').childElementCount)renderUplink(uplink,source);
  const matches=uplink&&device?.protocol===2&&device.seq===uplink.seq&&device.sampledAt===uplink.sampledAt;
  const sensors=matches?device.state?.sensors:null;
  if(sensors)appendLiveHistory(snapshot);
  for(const [key,format]of Object.entries(sensorValues)){
    const e=$('live-'+key), reading=sensors?.[key];
    const value=reading?.quality==='ok'?format(reading):null;
    showReading(e,key,value||(reading?.quality&&reading.quality!=='ok'?qualityLabel(reading.quality):'—'));
    e.dataset.quality=value?'ok':'unavailable';
  }
  timing.sample?.(snapshot,source);
}
async function refreshChain(){
  if(chainRunning)return;
  chainRunning=true;
  try{
    const chain=await get('/api/chain');
    $('error').textContent='';
    if(!liveSnapshot){
      renderUplink(chain.uplink,'polling');
      showUplinkStatus(chain.uplink,chain.online&&recentCapture(chain,performance.now()));
    }
    const down=$('down');
    down.replaceChildren();
    const c=chain.command;
    const delivery=c?.state==='pending'&&chain.at>=c.expires?'timeout':c?.deliveryStatus??c?.state;
    const status=c?(commandStatuses[delivery]||['执行结果待确认']):['暂无设备指令'];
    traceStatus('command-status',...status);
    point(down,'应用 / 平台创建命令',c?.created,c?'命令编号 '+c.id:'');
    const mqtt=c?.hops.find(h=>h.hop==='mqttPublished'), sync=c?.hops.find(h=>h.hop==='syncOffered');
    const paths=[mqtt&&'发布至 MQTT 代理',sync&&'列入 '+(sync.data?.transport==='https'?'HTTPS':'HTTP')+' 同步响应'].filter(Boolean);
    const sentAt=mqtt&&sync?Math.min(mqtt.at,sync.at):mqtt?.at??sync?.at;
    point(down,'网络层 / 下发',sentAt,paths.join(' · '));
    for(const [hop,label]of [['edgeExecuted','边缘 / 执行回报'],['platformAck','平台 / 收到执行回执']])point(down,label,c?.hops.find(h=>h.hop===hop)?.at);
    $('command-result').textContent=c?.result?.reply||'';
    traceLink('trace-command','receipts','commandId',c?.id);
    $('rules').replaceChildren(...(chain.rules?.episodes||[]).slice(0,12).map(r=>node('p',`${stamp(r.openedAt)} · ${r.data.title} · ${r.closedAt?'已恢复 '+stamp(r.closedAt):'仍未恢复'} · 证据序号 ${r.data.condition.seq}`)));
    if(!$('rules').childNodes.length)$('rules').append(node('p','没有规则告警记录。'));
  }catch(e){
    if(!liveSnapshot)$('online').textContent='当前状态待核对';
    if(!$('uplink-status').dataset.state)traceStatus('uplink-status','暂时无法确认上报状态');
    if(!$('command-status').dataset.state)traceStatus('command-status','暂时无法确认执行状态');
    $('error').textContent=e.name==='TimeoutError'?'链路读取超时，以下为上次读到的记录。':e.message;
  }finally{chainRunning=false;}
}
const selectedHistoryMinutes=()=>Number($('history-window').value)||5;
const historyNow=()=>liveSnapshot?Math.round(liveSnapshot.at+performance.now()-liveSeenAt):Date.now();
const compareHistory=(a,b)=>a.sampledAt-b.sampledAt||a.seq-b.seq;
function historyUrl(from,to,format='raw'){
  return '/api/history?'+new URLSearchParams({limit:historyLimit,after:from,before:to,format});
}
function showHistory(minutes,to){
  const from=Math.max(0,to-minutes*60000);
  rows=rows.filter(row=>row.sampledAt>=from&&row.sampledAt<=to).slice(-historyLimit);
  historyRange={minutes,from,to};
  $('range').textContent=rows.length
    ?`${rows.length} 条记录 · ${plotTime.format(rows[0].sampledAt)}–${plotTime.format(rows.at(-1).sampledAt)}（北京时间）${rows.length===historyLimit?' · 已达到条数上限':''}`
    :'该时段没有采集记录';
  $('range').title=rows.length?stamp(rows[0].sampledAt)+'–'+stamp(rows.at(-1).sampledAt):'';
  $('export').disabled=exportingHistory||!rows.length;
  renderHistoryCharts(historyRange);
}
function appendLiveHistory({device,uplink,at}){
  const {seq,sampledAt}=uplink;
  if(pushedHistory.has(seq))return;
  const {sensors,microphone}=device.state;
  const reading={seq,sampledAt,data:{state:{sensors,microphone}}};
  pushedHistory.set(seq,reading);
  if(pushedHistory.size>256)pushedHistory.delete(pushedHistory.keys().next().value);
  if(historyRange?.minutes!==selectedHistoryMinutes())return;
  const last=rows.at(-1);
  if(last&&compareHistory(reading,last)<=0)return;
  rows.push(reading);
  showHistory(historyRange.minutes,Math.max(at,sampledAt));
}
/* 按页面所选时间窗请求历史，并保护远端数据不会被较早请求逆序更新。 */ async function refreshHistory(force=false){
  if(historyRunning&&!force)return;
  historyRunning=true;
  const request=++historyRequest;
  const minutes=selectedHistoryMinutes();
  const now=historyNow();
  const from=Math.max(0,now-minutes*60000);
  try{
    const hist=await get(historyUrl(from,now,'sensors'));
    if(request!==historyRequest)return;
    const combined=new Map(hist.rows.map(row=>[row.seq,row]));
    for(const [seq,reading] of pushedHistory) {
      if(reading.sampledAt>=from&&!combined.has(seq))combined.set(seq,reading);
    }
    rows=[...combined.values()].sort(compareHistory);
    $('history-error').textContent='';
    showHistory(minutes,Math.max(now,historyNow(),rows.at(-1)?.sampledAt||0));
  }catch(e){
    if(request===historyRequest)$('history-error').textContent=e.name==='TimeoutError'?'历史查询超时，仍显示上次成功加载的记录。':e.message;
  }finally{if(request===historyRequest)historyRunning=false;}
}
async function refreshEvents(){
  if(eventsRunning)return;
  eventsRunning=true;
  try{
    const events=await get('/api/history?channel=events&after='+Math.max(0,historyNow()-3600000)+'&limit=20');
    $('events').replaceChildren(...events.rows.slice().reverse().map(r=>node('p',`${stamp(r.sampledAt)} · #${r.seq} · ${r.data.sensor||r.data.type||'事件'} · ${r.quality}`)));
  }catch{
    if(!$('events').childElementCount)$('events').append(node('p','暂时无法读取最近事件。'));
  }finally{eventsRunning=false;}
}
$('export').onclick=async()=>{
  if(!historyRange||exportingHistory)return;
  exportingHistory=true;
  const button=$('export');
  button.disabled=true;
  button.textContent='正在导出…';
  try{
    const {from,to}=historyRange;
    const hist=await get(historyUrl(from,to),60000);
    const blob=new Blob([JSON.stringify({exportedAt:Date.now(),source:'platform SQLite uplink',rows:hist.rows},null,2)],{type:'application/json'});
    const url=URL.createObjectURL(blob),link=node('a');
    link.href=url;link.download='全知镜-原始上行记录.json';link.click();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
  }catch(error){
    $('history-error').textContent=error.name==='TimeoutError'?'导出超时，请缩短时间范围后重试。':error.message;
  }finally{
    exportingHistory=false;
    button.textContent='导出原始记录';
    button.disabled=!rows.length;
  }
};
$('history-window').onchange=()=>refreshHistory(true);
$('refresh-history').onclick=()=>refreshHistory(true);
let evidenceStart=null, evidenceReport=null;
const evidenceButton=$('evidence-capture'), evidenceStatus=$('evidence-status');
const evidenceLink=(type,key,value,label)=>{
  const a=node('a',label);
  a.href='/records?'+new URLSearchParams({type,[key]:String(value)});
  return a;
};
/* 把一次验收窗口内的上行、动作和回执整理为可以点击追查的展示。 */ function renderEvidence(report){
  const {counts,channels,sensors,latest,latestFresh,pirCycle}=report.uplink;
  evidenceStatus.textContent=(report.demo?'隔离联调 · ':'')+
    stamp(report.after)+' 至 '+stamp(report.serverAt)+(report.truncated?' · 达到采集条数上限':'');
  const items=[['本轮新采样',counts.fresh],['开始前采样',counts.beforeStart],['晚到帧',counts.late],['时间待校验',counts.clockUnverified],['质量异常',counts.invalid]];
  $('evidence-counts').replaceChildren(...items.filter(([,value],index)=>index===0||value>0).map(([label,value])=>{
    const group=node('div');
    group.append(node('dt',label),node('dd',value));
    return group;
  }));
  const links=$('evidence-links');
  links.replaceChildren();
  if(latest){
    const ingress = [['MQTT',channels.mqtt],['HTTPS',channels.https],['HTTP',channels.http],['未记录',channels.unknown]]
      .filter(([,count])=>count>0).map(([label,count])=>label+' '+count).join(' · ');
    links.append(node('li','首次入库 · '+(ingress||'暂无')));
    const row=node('li');
    const sample=latestFresh||latest;
    row.append(evidenceLink('telemetry','seq',sample.seq,(latestFresh?'最近收到的本轮新采样 ':'无本轮新采样 · 最近到达 ')+'#'+sample.seq));
    links.append(row);
  }else links.append(node('li','本轮暂无上报记录。'));
  const valid=Object.entries({pir:'PIR',card:'HX711',climate:'DHT11',light:'BH1750'});
  const sensorRow=node('li','各类传感器有效帧　');
  for(const [key,label] of valid){
    const {frames,latest:sample}=sensors[key];
    const description=label+' '+frames+' 帧';
    sensorRow.append(sample?evidenceLink('telemetry','seq',sample.seq,description):document.createTextNode(description),document.createTextNode('　'));
  }
  links.append(sensorRow);
  if(pirCycle){
    const row=node('li','PIR 0 → 1 → 0　');
    for(const point of pirCycle)row.append(evidenceLink('telemetry','seq',point.seq,'#'+point.seq),document.createTextNode('　'));
    links.append(row);
  }else links.append(node('li','本轮未观察到完整的 PIR 0 → 1 → 0。'));
  for(const command of report.commands.rows){
    const status={executed:'设备报告执行',failed:'设备报告失败',expired:'设备报告已过期',timeout:'等待超时',pending:'等待设备'}[command.status]||command.status;
    const row=node('li',status+' · ');
    row.append(evidenceLink('receipts','commandId',command.id,'核对命令 '+command.id));
    if(command.receipt)row.append(document.createTextNode(' · 回执帧 #'+command.receipt.seq));
    links.append(row);
  }
  if(report.commands.truncated)links.append(node('li','这里只显示本轮最近的 12 条命令。'));
  $('evidence-result').hidden=false;
}
evidenceButton.onclick=async()=>{
  evidenceButton.disabled=true;
  try{
    if(evidenceStart===null){
      const anchor=await get('/api/acceptance-window');
      evidenceStart=anchor.serverAt;
      evidenceReport=null;
      $('evidence-result').hidden=true;
      evidenceStatus.textContent=(anchor.demo?'隔离联调 · ':'')+'已开始 · '+stamp(evidenceStart)+' · 请在 10 分钟内生成报告';
      evidenceButton.textContent='生成本轮报告';
    }else{
      evidenceReport=await get('/api/acceptance-window?since='+evidenceStart);
      renderEvidence(evidenceReport);
      evidenceStart=null;
      evidenceButton.textContent='开始下一轮';
    }
  }catch(error){
    evidenceStatus.textContent=error.message;
    if(error.status===410){evidenceStart=null;evidenceButton.textContent='重新开始';}
  }finally{evidenceButton.disabled=false;}
};
$('evidence-export').onclick=()=>{
  if(!evidenceReport)return;
  const blob=new Blob([JSON.stringify({...evidenceReport,origin:location.origin},null,2)],{type:'application/json'});
  const url=URL.createObjectURL(blob),link=node('a');
  link.href=url;
  link.download='全知镜-验收演示记录-'+evidenceReport.after+'.json';
  link.click();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
};
watchTelemetry({
  onSnapshot:renderLive,
  onMode(mode){
    if(mode==='live'&&liveMode!=='live'&&historyRange)refreshHistory(true);
    liveMode=mode;
    $('live-mode').textContent=liveModeLabels[mode];
    $('live-mode').dataset.mode=mode;
    showAge();
    timing.mode?.(mode);
  },
});
refreshChain();
refreshHistory();
refreshEvents();
setInterval(()=>{if(!document.hidden)refreshChain();},3000);
setInterval(()=>{
  if(document.hidden)return;
  if(liveMode!=='live'||!historyRange)refreshHistory();
  refreshEvents();
},10000);
setInterval(()=>{if(!document.hidden)showAge();},1000);

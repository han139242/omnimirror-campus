import {titles,qualityLabel,stateLabel,sensorLines,actionLabel,algorithmLabel,parameterText,eventText,overview,latestRecord} from './records-language.js';
const $=id=>document.getElementById(id);
const fmt=n=>Number.isFinite(n)?new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}).format(n):'—';
const stamp=n=>Number.isFinite(n)?`${fmt(n)}.${String(n%1000).padStart(3,'0')}`:'—';
/* 云端数据库浏览页。用户可以按记录类型、时间段、采样序号和命令编号查证据。 */
const SQL={
  telemetry:`-- 最近 100 条原始采集数据\nSELECT seq, sampledAt, receivedAt, persistedAt, quality,\n       json_extract(data,'$.state.sensors.card.raw') AS card_raw,\n       json_extract(data,'$.state.microphone.value.dbfs') AS microphone_dbfs\nFROM uplink\nWHERE deviceId='magicmirror-pi' AND channel='telemetry'\nORDER BY sampledAt DESC LIMIT 100;`,
  events:`-- 最近 100 条事件\nSELECT seq, sampledAt, quality, json_extract(data,'$.type') AS type\nFROM uplink\nWHERE deviceId='magicmirror-pi' AND channel='events'\nORDER BY sampledAt DESC LIMIT 100;`,
  commands:`-- 最近 50 条命令及回执\nSELECT id, state, datetime(created/1000,'unixepoch','+8 hours') AS created,\n       json_extract(data,'$.action') AS action,\n       json_extract(result,'$.reply') AS reply\nFROM commands ORDER BY created DESC LIMIT 50;`,
  receipts:`-- 四跳齐全的命令（判断链路是否闭环）\nSELECT commandId, count(*) AS hops, group_concat(hop) AS which\nFROM command_hops GROUP BY commandId\nHAVING hops=4 ORDER BY max(at) DESC LIMIT 50;`,
  parameters:`-- 当前在线检测器使用的算法参数\nSELECT seq, sampledAt,\n       json_extract(data,'$.state.sensors.card.decision.algorithm') AS algorithm,\n       json_extract(data,'$.state.sensors.card.decision.parameters') AS parameters,\n       json_extract(data,'$.state.sensors.card.decision.algorithmSha256') AS sha256\nFROM uplink WHERE channel='telemetry'\nORDER BY sampledAt DESC LIMIT 1;`,
  devices:`-- 设备心跳与最后一次有效在线时间\nSELECT deviceId, seq, sampledAt, receivedAt, liveAt,\n       CASE WHEN liveAt>0 AND (strftime('%s','now')*1000-liveAt)<30000 THEN '在线' ELSE '离线' END AS status\nFROM device_status;`,
  business:`-- 业务数据：课表与待办\nSELECT type, id, json_extract(data,'$.title') AS title\nFROM objects WHERE type IN ('course','task') ORDER BY type, id;`
};

const DESC={
  devices:'设备心跳每 10 秒一次，超过 30 秒没有新心跳就记为离线。',
  telemetry:'每个采样周期一条，带采集时间、平台收到时间、落库时间与质量标记。',
  events:'传感器状态变化、规则触发等离散事件。',
  commands:'网页或手机下发的指令，含状态、有效期和执行结果。',
  receipts:'核对平台创建、下发、设备执行回报和平台收录。下发可以经 MQTT 或 HTTP(S) 同步。',
  parameters:'边缘检测器当前使用的算法参数、校准基线与源码哈希。',
  business:'课表、待办、设置等业务对象。'
};

const initial=new URLSearchParams(location.search);
const recordTypes=['devices','telemetry','events','commands','receipts','parameters','business'];
const filterTypes=new Set(['telemetry','events','receipts']);
const durations=new Set(['5','20','60','1440']);
let types=[],current=recordTypes.includes(initial.get('type'))?initial.get('type'):'telemetry',payload=null;
const keyName=()=>current==='receipts'?'commandId':'seq';
let lookup={key:initial.get(keyName())||'',minutes:durations.has(initial.get('minutes'))?initial.get('minutes'):''};
let requestVersion=0;
const columnsZh={seq:'记录序号',sampledAt:'树莓派采集时间',receivedAt:'云端收到时间',persistedAt:'数据库写入时间',quality:'数据状态',values:'这条记录说明什么',evidence:'来自哪里',id:'编号',state:'处理状态',created:'下发时间',expires:'有效期至',action:'要求设备做什么',reply:'设备返回的说明',commandId:'同一条指令的编号',hops:'执行经过的环节',complete:'记录是否齐全',algorithm:'判定方法',parameters:'参数含义',algorithmSha256:'算法版本校验值',frozenSha256:'冻结参数校验值',liveAt:'最近有效心跳',type:'记录种类',summary:'内容'};
const statesZh={pending:'等待执行',executed:'已执行',failed:'失败',expired:'已过期',ok:'有效',error:'错误',warming:'预热 / 等待稳定',stale:'过期',unconfigured:'未配置',uncalibrated:'未校准',unstable:'波动中'};
const hopsZh={platformCreated:'平台创建',mqttPublished:'发送至MQTT代理',edgeExecuted:'设备执行回执',platformAck:'平台收到回执'};
const transportNames={mqtt:'MQTT',https:'HTTPS',http:'HTTP'};
columnsZh.transport='云端入库通道';

function cell(value){
  const td=document.createElement('td');
  if(value===null||value===undefined||value===''){td.textContent='—';return td;}
  if(typeof value==='object'){td.className='wrap';td.textContent=JSON.stringify(value);return td;}
  td.textContent=String(value);return td;
}
function renderMeta(meta){
  const box=$('meta');box.replaceChildren();
  if(!meta)return;
  const add=(label,value)=>{const s=document.createElement('span');s.append(`${label} `);const b=document.createElement('b');b.textContent=value;b.className=typeof value==='string'&&/(失败|未就绪|未冻结)/.test(value)?'warn':'';s.append(b);box.append(s);};
  if(meta.current){add('算法',meta.current.algorithm||'—');add('源码哈希',(meta.current.algorithmSha256||'').slice(0,16)||'—');add('冻结哈希',meta.current.frozenSha256?meta.current.frozenSha256.slice(0,16):'未冻结');add('空盘基线',meta.current.referenceEmpty??'—');add('噪声',meta.current.noise??'—');}
  if(meta.calibration){add('校准空盘参考',meta.calibration.empty??'—');add('校准校园卡参考',meta.calibration.card??'—');add('参考来源',meta.calibration.source||'—');}
  if(meta.counts)for(const [k,v] of Object.entries(meta.counts))add(k,v);
  if(meta.note){const s=document.createElement('span');s.className='warn';s.textContent=meta.note;box.append(s);}
  if(meta.ackFrames)add('回执帧',meta.ackFrames.length);
}
/* 以表格展示原始数据及关键细节，并保留时间、序号和查询条件。 */ function renderTable(){
  if(!payload)return;
  const head=$('records').tHead,body=$('records').tBodies[0];
  head.replaceChildren();body.replaceChildren();
  const columns=!$('raw-view').checked&&current==='telemetry'?['sampledAt','values','quality','receivedAt','persistedAt','transport','seq','evidence']:payload.columns||[];
  const tr=document.createElement('tr');
  for(const c of columns){const th=document.createElement('th');th.textContent=columnsZh[c]||c;tr.append(th);}
  const rawHead=document.createElement('th');rawHead.textContent='原始证据';tr.append(rawHead);
  head.append(tr);
  const rows=[...(payload.rows||[])].sort((a,b)=>(b.sampledAt??b.created??b.hops?.at(-1)?.at??0)-(a.sampledAt??a.created??a.hops?.at(-1)?.at??0));
  if(!rows.length){
    const r=document.createElement('tr');r.className='empty-row';const td=document.createElement('td');td.colSpan=columns.length+1;td.textContent=lookup.key?'未找到指定编号的记录。':'当前查询范围内没有记录。';r.append(td);body.append(r);return;
  }
  for(const row of rows){
    const r=document.createElement('tr');
    for(const c of columns){
      let v=row[c];
      if(c.endsWith('At')||c==='created'||c==='expires')v=stamp(v);
      if(c==='hops'&&Array.isArray(v))v=v.map(h=>{
        const label=h.hop==='syncOffered'?'列入 '+(transportNames[h.data?.transport]||'HTTP(S)')+' 同步响应':hopsZh[h.hop]||h.hop;
        return `${label} · ${stamp(h.at)}`;
      }).join('\n');
      if(c==='parameters'&&v&&typeof v==='object')v=Object.entries(v).map(([k,x])=>`${k}=${x}`).join(' ');
      if(c==='complete')v=v?'四环节齐全':'链路尚不完整';
      if(c==='state')v=row.deliveryStatus==='timeout'?'回执超时 / 执行情况未确认':stateLabel(v);
      if(c==='quality')v=qualityLabel(v);
      if(c==='transport')v=transportNames[v]||'旧记录未标记';
      if(!$('raw-view').checked){
        if(c==='action')v=actionLabel(row.action,row.params);
        if(c==='algorithm')v=algorithmLabel(row.algorithm);
        if(c==='parameters')v=parameterText(row.parameters);
        if(c==='type')v=({course:'课程',task:'待办事项',settings:'设置',meta:'计划版本'}[v]||v);
      }
      if(c==='values'&&!$('raw-view').checked)v=current==='events'?eventText(row):sensorLines(v).join('\n');
      else if(c==='values'&&v&&typeof v==='object')v=Object.entries(v).map(([k,s])=>{
        if(!s||typeof s!=='object')return `${k}: ${s}`;
        const value=k==='microphone'?`输入 ${s.value?.dbfs??'—'} dBFS，RMS ${s.value?.rms??'—'}，削波 ${s.value?.clippedPercent??'—'}%`:k==='card'?`原始 ${s.raw??'—'}，判定 ${s.value??'—'}`:typeof s.value==='object'?JSON.stringify(s.value):String(s.value??'—');
        return `${k}: ${value}（${statesZh[s.quality]||s.quality||'—'}）`;
      }).join('\n');
      const td=cell(v);
      if(['hops','values','parameters','evidence','reply'].includes(c))td.className='wrap';
      if(c==='values'&&!$('raw-view').checked)td.classList.add('plain-values');
      if(c==='evidence'&&row.evidenceEligible===false)td.classList.add('warn');
      r.append(td);
    }
    const td=document.createElement('td'),details=document.createElement('details'),summary=document.createElement('summary'),pre=document.createElement('pre');summary.textContent='展开原始JSON';pre.textContent=JSON.stringify(row,null,2);details.append(summary,pre);td.className='raw-evidence';td.append(details);r.append(td);
    body.append(r);
  }
}
/* 把结构化传感器或回执记录翻译成可读说明，同时保留原有数据供对照。 */ function renderReadable(){
 const box=$('readable-cards');box.replaceChildren();const rows=payload.rows||[],cards=overview(current,payload);
 $('readable-title').textContent=titles[current]||payload.title||'本次查询';
 const last=latestRecord(rows.filter(r=>r.evidenceEligible!==false)),at=last?.sampledAt??last?.created;
 $('readable-caption').textContent=rows.length?`本次查询 ${rows.length} 条${at?'；最近记录时间 '+stamp(at):''}。概览显示最近记录，表格按时间从新到旧排列。`:'这一类暂时没有记录。';
 $('query-updated').textContent='本页更新 '+fmt(Date.now());
 for(const card of cards){const article=document.createElement('article');article.className='reading-card'+(card.tone==='warn'?' reading-warning':'');const label=document.createElement('span'),value=document.createElement('strong'),note=document.createElement('p');label.textContent=card.label;value.textContent=card.value;note.textContent=card.note||'';article.append(label,value,note);box.append(article);}
}
async function get(path){
  const r=await fetch(path,{cache:'no-store',signal:AbortSignal.timeout(10000)});
  if(r.status===401)throw new Error('请返回计划页输入配对码，再打开这个页面。');
  const data=await r.json();
  if(!r.ok)throw new Error(data.error||'记录暂时无法读取。');
  return data;
}
function renderTabs(index){
  types=index.types||[];const nav=$('record-tabs');nav.replaceChildren();
  for(const t of types){
    const b=document.createElement('button');b.type='button';
    b.append(titles[t.type]||t.title);const n=document.createElement('span');n.className='n';n.textContent=t.count;b.append(n);
    b.setAttribute('aria-current',t.type===current?'true':'false');
    b.onclick=()=>{
      if(current===t.type)return;
      current=t.type;lookup={key:'',minutes:''};syncFilter(true);load();
    };
    nav.append(b);
  }
  const p=index.provenance;
  $('summary').textContent=p?`${types.length} 类记录 · 上行原始 ${p.rawUplink} 条 · 测试 ${p.excludedTestFrames} 条不参与验收`:`${types.length} 类记录`;
}
/* 同步页面字段和 URL 查询条件，让实时监测能直达同一条入库或执行记录。 */ function syncFilter(bookmark=false){
  $('record-filter').hidden=!filterTypes.has(current);
  $('record-key-name').textContent=current==='receipts'?'命令编号':'数据序号';
  $('record-key').inputMode=current==='receipts'?'text':'numeric';
  $('record-key').value=lookup.key;
  $('record-window').value=lookup.minutes;
  if(bookmark){
    const params=new URLSearchParams({type:current});
    if(lookup.key)params.set(keyName(),lookup.key);
    if(lookup.minutes)params.set('minutes',lookup.minutes);
    history.replaceState(null,'',location.pathname+'?'+params);
  }
}
/* 按当前选择加载允许的记录类型，再更新表格、说明和状态。 */ async function load(){
  const ticket=++requestVersion,selected=current,filter=lookup;
  $('error').textContent='';
  $('export').disabled=true;
  try{
    const query=new URLSearchParams({limit:$('limit').value});
    if(filterTypes.has(selected)){
      if(filter.key)query.set(keyName(),filter.key);
      else if(filter.minutes)query.set('after',String(Date.now()-Number(filter.minutes)*60000));
    }
    const [index,result]=await Promise.all([get('/api/records'),get(`/api/records/${selected}?${query}`)]);
    if(ticket!==requestVersion)return;
    renderTabs(index);
    payload=result;
    $('type-title').textContent=(titles[current]||payload.title||current)+' · 逐条记录';
    $('type-desc').textContent=DESC[current]||'';
    renderMeta(payload.meta);
    renderReadable();
    renderTable();
    $('record-filter-status').textContent=filter.key
      ?`${current==='receipts'?'命令编号':'数据序号'} ${filter.key} · 命中 ${result.rows.length} 条`
      :filter.minutes?`最近 ${filter.minutes} 分钟内最新 ${result.rows.length} 条（最多 ${result.limit} 条）`:'';
    const sql=SQL[current]||'';
    $('sql').textContent=filter.key&&current==='telemetry'
      ?`SELECT seq, sampledAt, receivedAt, persistedAt, quality, data\nFROM uplink\nWHERE deviceId = :deviceId AND channel = 'telemetry' AND seq = ${Number(filter.key)};`
      :sql;
    $('export').disabled=!result.rows.length;
  }catch(e){
    if(ticket!==requestVersion)return;
    payload=null;
    $('error').textContent=e.message;
    $('record-filter-status').textContent='';
    $('readable-caption').textContent='查询未完成';
    $('readable-cards').replaceChildren();
    $('records').tBodies[0].replaceChildren();
  }
}
$('record-filter').onsubmit=e=>{
  e.preventDefault();
  const key=$('record-key').value.trim();
  lookup={key,minutes:key?'':$('record-window').value};
  syncFilter(true);load();
};
$('clear-record-filter').onclick=()=>{lookup={key:'',minutes:''};syncFilter(true);load();};
$('reload').onclick=()=>load();
$('limit').onchange=()=>load();
$('raw-view').onchange=renderTable;
$('export').onclick=()=>{if(!payload)return;const b=new Blob([JSON.stringify(payload,null,2)],{type:'application/json'});const a=document.createElement('a');a.href=URL.createObjectURL(b);a.download=`小镜-记录-${current}.json`;a.click();URL.revokeObjectURL(a.href);};
$('copy-sql').onclick=async()=>{try{await navigator.clipboard.writeText($('sql').textContent);$('copy-sql').textContent='已复制';setTimeout(()=>$('copy-sql').textContent='复制',1500);}catch{$('copy-sql').textContent='复制失败';}};
syncFilter();
load();
setInterval(()=>{if(!document.hidden&&$('auto-refresh').checked&&!document.querySelector('.raw-evidence details[open]'))load();},10000);

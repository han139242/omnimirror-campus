/* 记录页的可读说明。把传感器状态和动作码映射成中文，同时保持原始记录可查看。 */ export const titles={devices:'设备是否在线',telemetry:'传感器采集',events:'发生了什么',commands:'下发了什么指令',receipts:'指令执行过程',parameters:'算法与称重校准',business:'课表与待办'};
export const qualityLabel=q=>({ok:'采样有效',error:'读取失败',stale:'读数已过期',warming:'预热／等待稳定',unconfigured:'尚未配置',uncalibrated:'尚未校准',unstable:'读数不稳定'}[q]||q||'状态未知');
export const stateLabel=q=>({pending:'等待设备回报',executed:'设备回报已完成',failed:'设备报告失败',expired:'已过有效期／回执超时'}[q]||qualityLabel(q));
const n=v=>Number.isFinite(v)?String(v):'未读到';
const names={card:'校园卡托盘',pir:'人体感应',climate:'温湿度',light:'环境光照',microphone:'麦克风'};
/* 按传感器解释数字、单位及有效性，设备未知状态有自己的说明。 */ export function sensorLines(values){
 if(!values||typeof values!=='object')return [String(values??'尚无数据')];
 return Object.entries(values).map(([key,s])=>{
  const label=names[key]||key;if(!s||typeof s!=='object')return `${label}：${s??'未读到'}`;
  if(s.quality!=='ok'&&!(key==='card'&&s.quality==='uncalibrated'))return `${label}：${qualityLabel(s.quality)}`;
  if(key==='card')return `校园卡托盘：${s.quality==='uncalibrated'?'尚未校准':({present:'已放好（称重判定）',removed:'已取走',empty:'空托盘'}[s.value]||'等待判定')}；芯片原始读数 ${n(s.raw)} ADC`;
  if(key==='pir')return `人体感应：${s.value===true?'输出触发信号（1，高电平）':s.value===false?'未触发（0，低电平）':'未读到有效电平'}`;
  if(key==='climate')return `室内温度 ${n(s.value?.temperature)}℃，相对湿度 ${n(s.value?.humidity)}%`;
  if(key==='light')return `环境光照：${n(s.value)} lx（照度）`;
  if(key==='microphone')return `麦克风：输入强度 ${n(s.value?.dbfs)} dBFS，削波 ${n(s.value?.clippedPercent)}%`;
  return `${label}：${typeof s.value==='object'?JSON.stringify(s.value):s.value??'未读到'}（${qualityLabel(s.quality)}）`;
 });
}
/* 根据动作和参数描述这条命令具体会执行什么。 */ export function actionLabel(action,p={}){
 p=p||{};
 const fixed={create_timer:'创建定时提醒',extend_timer:'延长定时提醒',reschedule_timer:'修改提醒时间',complete_timer:'完成提醒',cancel_timer:'取消提醒',set_quiet_until:'设置临时静音',calibrate_card:'校准校园卡托盘',capture_vision:'用镜头拍一张'};
 if(action==='set_volume')return `把音量设为 ${n(p.value)}%`;
 if(action==='play_sound')return `音箱播放${({notification:'提示音',reminder:'提醒音',alert:'告警音'}[p.sound]||'声音')}`;
 if(action==='stop_sound')return '停止指定音箱提示音';
 if(action==='change_volume')return `把音量${p.delta>0?'调大':'调小'} ${Math.abs(p.delta||0)}%`;
 if(action==='set_display_mode')return p.mode==='sleep'?'让镜面进入待机':p.mode==='awake'?'唤醒镜面':'调整镜面状态';
 if(action==='set_text_strength')return `调整镜面文字亮度${Number.isFinite(p.value)?'至'+Math.round(p.value*100)+'%':''}`;
 if(action==='pulse_actuator')return `${p.target==='active_buzzer'?'蜂鸣器短响':p.target==='led'?'LED短亮':'执行器短动作'}${p.durationMs?'（'+p.durationMs+'毫秒）':''}`;
 if(action==='mirror_interaction')return ({click:'点按镜面',scroll:'滚动镜面',answer_next:'回答下一页',answer_previous:'回答上一页',courses_down:'向下查看课表',courses_up:'向上查看课表',agenda_down:'向下查看安排',agenda_up:'向上查看安排',stop_speech:'停止镜面朗读'}[p.operation]||'遥控镜面');
 return fixed[action]||action||'操作尚未说明';
}
export const algorithmLabel=a=>a==='A'?'A：固定阈值判定':a==='B'?'B：滤波、迟滞与持续确认':a||'尚无参数';
export function parameterText(p){const labels={window:'滤波窗口（点）',high:'放卡判定比例阈值',low:'取卡判定比例阈值',confirm_ms:'持续确认时间（毫秒）',confirm_samples:'最少确认点数',empty_hold_ms:'空盘保持时间（毫秒）',baseline_tau_ms:'基线更新时间尺度（毫秒）',baseline_limit_ratio:'基线最大修正比例',gap_ms:'允许的采样间隔（毫秒）'};return Object.entries(p||{}).map(([k,v])=>`${labels[k]||k}：${v}`).join('\n');}
export function eventText(row){const d=row.data||{};const sensor=d.sensor||d.data?.sensor;if(sensor){const reading=d.reading||d.data?.reading;return reading?sensorLines({[sensor]:reading}).join('\n'):`${names[sensor]||sensor}状态更新：${qualityLabel(row.quality)}`;}return ({voice:'语音事件',timer:'计时事件',departure:'出门提醒',motion:'检测到移动信号'}[d.type]||d.type||'设备事件')+' · '+qualityLabel(row.quality);}
export function latestRecord(rows){return rows.reduce((last,row)=>!last||(row.sampledAt??row.created??0)>(last.sampledAt??last.created??0)?row:last,null);}
export function overview(type,payload,now=Date.now()){
 const rows=payload.rows||[];if(!rows.length)return [];
 if(type==='telemetry'){
  const real=rows.filter(r=>r.evidenceEligible!==false),last=latestRecord(real);if(!last)return [{label:'本次查询',value:'只有测试记录',note:'本次查询没有实机采样记录',tone:'warn'}];
  const v=last.values||last.data?.state?.sensors||{},out=[];
  for(const [key,label] of Object.entries(names)){
   const s=v[key];if(!s)continue;let value=qualityLabel(s.quality),note='',tone=s.quality==='ok'?'normal':'warn';
   if(s.quality==='ok'){
    if(key==='card'){value=({present:'校园卡已放好',removed:'校园卡已取走',empty:'托盘为空'}[s.value]||'等待判定');note='依据托盘称重判定，不识别卡片身份';}
    if(key==='pir'){value=s.value===true?'正在输出触发信号':s.value===false?'当前未触发':'感应信号未知';const samples=real.map(r=>r.values?.pir||r.data?.state?.sensors?.pir).filter(x=>x?.quality==='ok');if(samples.length>1&&samples.every(x=>x.value===true)){value='感应信号持续触发';note='本次记录一直为1，能否随人移动切换仍待核对';tone='warn';}else note='触发为1，未触发为0；这不是人数统计';}
    if(key==='climate'){value=`${n(s.value?.temperature)}℃ · ${n(s.value?.humidity)}%`;note='室内温度与相对湿度';}
    if(key==='light'){value=`${n(s.value)} lx`;note='环境照度';}
    if(key==='microphone'){value=`${n(s.value?.dbfs)} dBFS`;note='数字输入强度，越接近0越强；不是声压分贝';}
   }else note=s.message||'查看原始记录可追溯采样状态';
   out.push({label,value,note,tone});
  }
  return out;
 }
 if(type==='devices'){const seen=Math.max(...rows.map(r=>r.liveAt||0));return [{label:'最近有效心跳',value:seen&&now-seen<30000?'设备在线':'暂无近期心跳',note:'超过30秒未收到新心跳时显示离线',tone:seen&&now-seen<30000?'normal':'warn'}];}
 if(type==='commands')return [{label:'本次查询',value:`${rows.length}条指令`,note:'按当前所选查询条数统计'},{label:'设备已回报完成',value:`${rows.filter(r=>r.state==='executed').length}条`,note:'实际动作结合结果说明与现场效果查看'},{label:'设备报告失败',value:`${rows.filter(r=>r.state==='failed').length}条`,note:'原因可在逐条记录的返回说明中查看',tone:rows.some(r=>r.state==='failed')?'warn':'normal'},{label:'等待或超时',value:`${rows.filter(r=>['pending','expired'].includes(r.state)).length}条`,note:'这些指令尚未回报完成'}];
 if(type==='receipts')return [{label:'有执行过程的指令',value:`${rows.length}条`},{label:'四个环节均有记录',value:`${rows.filter(r=>r.complete).length}条`,note:'下发、传输、执行回报、平台确认'}];
 if(type==='parameters'){const algorithm=payload.meta?.current?.algorithm||latestRecord(rows)?.algorithm;return [{label:'当前判定方法',value:algorithmLabel(algorithm),note:algorithm==='B'?'先平滑称重读数，再按不同放卡／取卡阈值持续确认':algorithm==='A'?'直接比较称重读数与固定阈值':'查看逐条判决记录'},{label:'参数冻结记录',value:payload.meta?.current?.frozenSha256?'已记录':'尚未记录',note:'固定参数版本，供重复实验与结果对照',tone:payload.meta?.current?.frozenSha256?'normal':'warn'}];}
 if(type==='business')return [{label:'本次展示',value:`${rows.length}条业务记录`,note:'课表、待办和系统设置分别列出'}];
 return [{label:'本次查询',value:`${rows.length}条事件`,note:'记录设备发生过的状态变化'}];
}

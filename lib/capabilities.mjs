import { history } from './transport.mjs';
import { assert } from './common.mjs';
/* 当前设备能力和传感器历史查询。有效期、权限和已知状态共同决定界面能宣布什么。 */
/* 根据实时报文生成传感器、摄像头、音箱与执行器能力表。 */ export function capabilities(store) {
  const s=store.snapshot(),d=s.devices.find(x=>x.id===s.settings.deviceId),fresh=!!d&&Date.now()-d.lastSeen<15000,state=d?.state||{};
  const cameraAvailable = fresh && state.camera?.available === true;
  return {
    deviceId:s.settings.deviceId,online:fresh,lastSeen:d?.lastSeen||null,
    sensors:Object.fromEntries(['climate','light','pir','card'].map(k=>[k,{...(state.sensors?.[k]||{quality:'unavailable'}),fresh}])),
    actuator:{...(state.actuator||{configured:false,available:false}),available:fresh&&state.actuator?.available===true},
    audio:{...(state.audio||{available:false}),available:fresh&&state.audio?.available===true},
    camera:{
      available:cameraAvailable,
      description:cameraAvailable?'唤醒后，可以用语音请求看当前镜前画面，镜面提示后拍一张。':'镜前摄像头暂不可用。',
    },
    tools:[
      {name:'read_context',title:'日程、课表、天气和传感器',readOnly:true},
      {name:'read_history',title:'云端传感器原始历史',readOnly:true},
      {name:'read_capabilities',title:'设备与真实可用能力',readOnly:true},
      {name:'web_search / read_webpage',title:'联网查资料与来源',readOnly:true},
      {name:'read_messages',title:'按明确要求读手机通知',readOnly:true},
      {name:'tasks / reminders / courses',title:'提醒、DDL、任务、调课与待确认学习计划',readOnly:false},
      {name:'control_mirror',title:'镜面休眠唤醒、音量、文字亮度、翻页',readOnly:false},
      {name:'play_sound',title:'音箱本地提示音、提醒音与告警音',readOnly:false,idempotent:true,available:fresh&&state.audio?.cues?.available===true},
      {name:'stop_sound',title:'停止指定编号的音箱提示音',readOnly:false,idempotent:true,available:fresh&&state.audio?.cues?.supported===true},
      {name:'pulse_actuator',title:'已配置 LED / 有源蜂鸣模块短脉冲',readOnly:false,idempotent:true,available:fresh&&state.actuator?.available===true}
    ],
    unavailable:['未登记的蜂鸣器与风扇不能自动识别或控制','安卓通知需要手机安装伴侣应用并授予通知访问权限',...(!cameraAvailable?['镜前摄像头暂不可用']:[])]
  };
}
/* 读取指定传感器的真实历史，并返回范围、质量和时间覆盖说明。 */
export function sensorHistory(store,args={}) {
  const sensor=args.sensor||'climate';assert(['climate','light','pir','card'].includes(sensor),'传感器类型无效');
  const minutes=args.minutes??30;assert(Number.isInteger(minutes)&&minutes>=1&&minutes<=1440,'历史范围为1–1440分钟');
  const deviceId=store.meta('settings').deviceId,now=Date.now();
  const limit=1800,frames=history(store,deviceId,{channel:'telemetry',after:now-minutes*60000,before:now+1,limit});
  const rows=frames.map(r=>({sampledAt:r.sampledAt,frameSampledAt:r.sampledAt,sensorSampledAt:r.data?.state?.sensors?.[sensor]?.at??null,sensorSampledAtLocal:Number.isFinite(r.data?.state?.sensors?.[sensor]?.at)?new Date(r.data.state.sensors[sensor].at+28800000).toISOString().slice(0,19).replace('T',' '):null,persistedAtLocal:new Date(r.persistedAt+28800000).toISOString().slice(0,19).replace('T',' '),receivedAt:r.receivedAt,persistedAt:r.persistedAt,seq:r.seq,value:r.data?.state?.sensors?.[sensor]??null}));
  // 先筛出 quality 为 ok 的传感器读数，极值和平均值只用这一组计算。
  // 缺测、失败和正常读数分别计数，回答时可以交代有多少采样支持结论。
  const valid=rows.filter(r=>r.value?.quality==='ok'),qualityCounts={};for(const r of rows){const q=r.value?.quality||'missing';qualityCounts[q]=(qualityCounts[q]||0)+1;}
  const numeric=values=>{const v=values.filter(Number.isFinite);return v.length?{min:Math.min(...v),max:Math.max(...v),mean:v.reduce((a,b)=>a+b,0)/v.length}:null;};
  const statistics=sensor==='climate'?{temperature:numeric(valid.map(r=>r.value.value?.temperature)),humidity:numeric(valid.map(r=>r.value.value?.humidity))}:sensor==='light'?numeric(valid.map(r=>r.value.value)):null;
  const local=t=>Number.isFinite(t)?new Date(t+28800000).toISOString().slice(0,19).replace('T',' '):'未记录';
  const latest=valid.at(-1),labels={climate:'温湿度',light:'光照',pir:'人体移动',card:'托盘'};
  const value=latest?.value?.value;
  const measurement=sensor==='climate'?`${value?.temperature}°C、${value?.humidity}%`:sensor==='light'?`${value} lx`:sensor==='pir'?(value?'检测到移动':'暂无移动'):({present:'卡在托盘',empty:'空托盘',removed:'卡已取走'}[value]||String(value));
  const range=(s,unit)=>s?`${s.min===s.max?s.min:`${s.min}–${s.max}`}${unit}`:'无有效数值';
  const rangeReply=sensor==='climate'&&statistics?.temperature&&statistics?.humidity?`本段记录范围：温度${range(statistics.temperature,'°C')}，湿度${range(statistics.humidity,'%')}。`:sensor==='light'&&statistics?`本段记录范围：光照${range(statistics,' lx')}。`:'';
  const factualReply=latest?`${labels[sensor]}最近有效读数：${measurement}。${rangeReply}\n设备采样：${local(latest.sensorSampledAt)}；云端落库：${local(latest.persistedAt)}。\n实际查询覆盖${local(rows[0]?.sampledAt)}至${local(rows.at(-1)?.sampledAt)}，共${rows.length}帧、${valid.length}帧有效${rows.length===limit?'，已达查询上限，历史被截断':''}。`:`这段时间没有${labels[sensor]}的有效读数，共查到${rows.length}帧。`;
  return {deviceId,sensor,factualReply,requestedFrom:now-minutes*60000,requestedTo:now,coverage:{firstAt:rows[0]?.sampledAt||null,lastAt:rows.at(-1)?.sampledAt||null,samples:rows.length,validSamples:valid.length,limit,truncated:rows.length===limit},qualityCounts,statistics,continuity:{maxFrameGapMs:rows.length>1?Math.max(...rows.slice(1).map((r,i)=>r.sampledAt-rows[i].sampledAt)):null,missingSamplesVerified:false},rows:rows.slice(-12),note:'这是云端数据库真实记录。统计只覆盖coverage给出的实际时间段；最多读取1800帧，返回最近12帧。无效读数不参与统计。sensorSampledAt是设备传感器采样时间，frameSampledAt是帧时间，persistedAt才是云端落库时间。未截断不代表没有采样缺口，不能宣称数据完整无丢失；数据不足不能声称覆盖完整请求范围。'};
}

/* 远程命令的参数入口。每种操作都只接收明确允许的参数，并返回设备可用的格式。 */ import { assert,text } from './common.mjs';
/* 先按动作分流，再校验模式、播放预设、目标编号或数值范围。 */ export function validateCommand(action,p){
 assert(p&&typeof p==='object'&&!Array.isArray(p),'设备参数无效');
 switch(action){
 case 'play_sound':assert(['notification','reminder','alert'].includes(p.sound),'请选择提示音、提醒音或告警音');return{sound:p.sound};
 case 'stop_sound':assert(typeof p.targetCommandId==='string'&&/^[A-Za-z0-9_-]{8,80}$/.test(p.targetCommandId),'待停止的声音编号无效');return{targetCommandId:p.targetCommandId};
 case 'pulse_actuator':assert(Number.isInteger(p.durationMs)&&p.durationMs>=100&&p.durationMs<=1000,'执行器动作须为100–1000毫秒');if(p.target!==undefined)assert(['led','active_buzzer'].includes(p.target),'执行器类型无效');return{durationMs:p.durationMs,...(p.target?{target:p.target}:{})};
 case 'mirror_interaction':assert(['click','scroll','answer_next','answer_previous','courses_down','courses_up','agenda_down','agenda_up','stop_speech'].includes(p.operation),'镜面操作无效');if(['click','scroll'].includes(p.operation)){assert(Number.isFinite(p.x)&&p.x>=0&&p.x<=1&&Number.isFinite(p.y)&&p.y>=0&&p.y<=1,'点击位置无效');if(p.operation==='scroll')assert(Number.isFinite(p.delta)&&Math.abs(p.delta)<=1,'滚动距离无效');return{operation:p.operation,x:p.x,y:p.y,...(p.operation==='scroll'?{delta:p.delta}:{})};}return{operation:p.operation};
 case 'set_display_mode':assert(['awake','sleep'].includes(p.mode),'镜面状态无效');return{mode:p.mode};
 case 'create_timer':assert(Number.isInteger(p.durationSeconds)&&p.durationSeconds>=1&&p.durationSeconds<=86400,'计时范围为1秒到24小时');if(p.due!==undefined)assert(Number.isFinite(p.due)&&p.due>Date.now()&&p.due<=Date.now()+86400000,'绝对提醒时间无效');return{title:text(p.title,'提醒事项',60),durationSeconds:p.durationSeconds,...(p.due!==undefined?{due:p.due}:{})};
 case 'extend_timer':assert(Number.isInteger(p.durationSeconds)&&p.durationSeconds>=1&&p.durationSeconds<=86400,'延长时间无效');return{timerId:text(p.timerId,'计时编号',80),durationSeconds:p.durationSeconds};
 case 'reschedule_timer':assert(Number.isFinite(p.due)&&p.due>Date.now()&&p.due<=Date.now()+86400000,'新提醒须为未来24小时内的时间');return{timerId:text(p.timerId,'计时编号',80),due:p.due};
 case 'complete_timer':
 case 'cancel_timer':return{timerId:text(p.timerId,'计时编号',80)};
 case 'set_quiet_until':assert(Number.isFinite(p.until)&&p.until>=Date.now()&&p.until<=Date.now()+86400000,'静音时间无效');return{until:p.until};
 case 'set_text_strength':assert([.7,.85,1].includes(p.value),'文字亮度无效');return{value:p.value};
 case 'set_volume':assert(Number.isInteger(p.value)&&p.value>=0&&p.value<=100,'音量无效');return{value:p.value};
 case 'change_volume':assert([-10,10].includes(p.delta),'音量步幅无效');return{delta:p.delta};
 case 'calibrate_card':assert(['empty','card'].includes(p.step),'校准步骤无效');return{step:p.step};
 default:assert(false,'不支持这个控制动作');
 }
}

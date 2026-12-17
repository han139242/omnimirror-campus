import { assert, dayLocal, localTime } from './common.mjs';
/* 解析中文数量、相对时长和绝对提醒时间，给日程、计时器和语音工具共用。 */
export function chineseNumber(raw) {
  if (/^\d+(\.\d+)?$/.test(raw)) return Number(raw);
  const digits={零:0,〇:0,一:1,二:2,两:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9};
  if ([...raw].every(c=>c in digits)&&!/[十百千]/.test(raw)) return Number([...raw].map(c=>digits[c]).join(''));
  let total=0,part=0; const units={十:10,百:100,千:1000};
  for(const c of raw){if(c in digits)part=digits[c];else if(c in units){total+=(part||1)*units[c];part=0;}else return NaN;}
  return total+part;
}
export function relativeSeconds(s){let seconds=0,found=false;for(const m of String(s).matchAll(/(半|[\d零〇一二两三四五六七八九十百千]+(?:\.\d+)?)\s*(?:个)?(半)?(小时|分钟|秒钟|秒)/g)){const n=(m[1]==='半'?.5:chineseNumber(m[1]))+(m[2]?.5:0);assert(Number.isFinite(n)&&n>0,'时间长度无效');seconds+=n*(m[3]==='小时'?3600:m[3]==='分钟'?60:1);found=true;}if(!found)return null;assert(seconds>=1&&seconds<=86400,'短时提醒范围是1秒到24小时');return seconds;}

// China-local wall time. Explicit dates never silently roll to tomorrow.
/* 把明早、今晚等自然语言时间与当前日期结合，形成设备可执行的时间点。 */ export function absoluteTime(raw,now=Date.now()) {
  const s=String(raw).replace(/今晚/g,'今天晚上').replace(/明晚/g,'明天晚上');
  const number='[\\d零〇一二两三四五六七八九十]+';
  const m=s.match(new RegExp(`(今天|明天|后天)?\\s*(凌晨|早上|上午|中午|下午|晚上)?\\s*(${number})\\s*(?:(?:点|时)\\s*(半|${number}(?:分)?)?|[:：.]\\s*(\\d{1,2}))`));
  if(!m)return null;
  assert(m[1],'请说清哪一天，例如“今天下午六点”。');
  let hour=chineseNumber(m[3]),minute=m[4]==='半'?30:m[4]?chineseNumber(m[4].replace(/分$/,'')):Number(m[5]||0);
  assert(m[2]||m[5]!==undefined||hour>12,'请说明上午还是下午，例如“明天早上六点”。');
  if(['下午','晚上'].includes(m[2])&&hour<12)hour+=12;
  if(m[2]==='凌晨'&&hour===12)hour=0;
  if(m[2]==='中午'&&hour<11)hour+=12;
  assert(Number.isInteger(hour)&&hour>=0&&hour<24&&Number.isInteger(minute)&&minute>=0&&minute<60,'时间无效');
  const due=localTime(`${dayLocal(now+({今天:0,明天:1,后天:2}[m[1]])*86400000)}T${String(hour).padStart(2,'0')}:${String(minute).padStart(2,'0')}`);
  assert(due>now,'这个时间已经过去，请指定一个未来时间。');
  return {due,matched:m[0],normalized:s};
}

"""Read-only cloud/device observation. No AI calls, GPIO writes, or stored PIN."""
import argparse,datetime,getpass,http.cookiejar,json,ssl,time,urllib.request
from pathlib import Path
# 读取验收时段内的记录，汇总有效样本及其到达节奏，供现场复核。
def summarize(rows,duration):  # 按时间范围和各类数据梳理可见结果；统计只覆盖提供的记录。
 gaps=[b['observedAt']-a['observedAt'] for a,b in zip(rows,rows[1:])]
 wallSpan=(rows[-1]['observedAt']-rows[0]['observedAt'])/1000 if len(rows)>1 else 0
 complete=all(type(r.get('elapsedSeconds')) in (float,int) and type(r.get('seq')) is int and r['seq']>0 and isinstance(r.get('bootId'),str) and bool(r['bootId']) for r in rows)
 elapsed=[r['elapsedSeconds'] for r in rows] if complete else []
 monoGaps=[b-a for a,b in zip(elapsed,elapsed[1:])];span=elapsed[-1]-elapsed[0] if len(elapsed)>1 else 0
 def invalid(r):
  return r.get('error') or not r.get('deviceFresh') or any(r.get('sensors',{}).get(k,{}).get('quality')!='ok' or type(r.get('sensors',{}).get(k,{}).get('at')) not in (int,float) or not -5000<=r['observedAt']-r['sensors'][k]['at']<=30000 for k in ['pir','card','climate','light'])
 errors=[{'at':r['observedAt'],'error':r.get('error') or '设备离线、采样过期或传感器无有效值'} for r in rows if invalid(r)]
 if not complete:errors.append({'error':'观察缺少启动身份、序号或单调时间，不能验收'})
 boots={r['bootId'] for r in rows if r.get('bootId')};seqs=[r['seq'] for r in rows if isinstance(r.get('seq'),int)]
 stalled=False
 if complete and rows:
  last=rows[0]['seq'];lastProgress=elapsed[0]
  for r in rows[1:]:
   if r['elapsedSeconds']-lastProgress>60:stalled=True
   if r['seq']>last:lastProgress=r['elapsedSeconds']
   last=r['seq']
 passed=duration>=7200 and span>=7200 and len(rows)>=121 and not errors and min(monoGaps,default=0)>0 and max(monoGaps,default=0)<=60 and min(gaps,default=0)>0 and max(gaps,default=0)<=60000 and len(boots)==1 and len(seqs)>1 and seqs[-1]>seqs[0] and all(b>=a for a,b in zip(seqs,seqs[1:])) and not stalled
 return {'scope':'真实云端接口定时观察；不证明LED肉眼效果、语音听感或独立算法准确率','requestedSeconds':duration,'observedSeconds':span,'wallClockSpanSeconds':wallSpan,'samples':len(rows),'maxObservationGapSeconds':max(monoGaps,default=0),'sequenceStalled':stalled,'errors':errors,'bootIds':sorted(boots),'firstSeq':seqs[0] if seqs else None,'lastSeq':seqs[-1] if seqs else None,'twoHourObservationVerified':passed}

def main():
 parser=argparse.ArgumentParser(description='小镜真实设备检查；默认读取一次，加 --minutes 120 做两小时观察')
 parser.add_argument('--base',default='https://mirror.example.invalid:443');parser.add_argument('--minutes',type=float,default=0);parser.add_argument('--interval',type=float,default=20)
 args=parser.parse_args();assert args.base.startswith('https://'),'只使用HTTPS正式平台';assert 0<=args.minutes<=180 and 1<=args.interval<=30,'时长为0到180分钟，间隔为1到30秒'
 root=Path(__file__).resolve().parents[1];stamp=datetime.datetime.now().strftime('%Y%m%d-%H%M%S');dest=root/'evidence'/('现场检查-'+stamp);dest.mkdir(parents=True,exist_ok=False)
 pin=getpass.getpass('输入网页配对码（不保存、不回显）：');jar=http.cookiejar.CookieJar()
 opener=urllib.request.build_opener(urllib.request.HTTPSHandler(context=ssl.create_default_context(cafile=str(root/'deploy/platform-ca.crt'))),urllib.request.HTTPCookieProcessor(jar),urllib.request.ProxyHandler({}))
 def request(path,data=None):
  body=json.dumps(data).encode() if data is not None else None
  with opener.open(urllib.request.Request(args.base.rstrip('/')+path,data=body,headers={'Content-Type':'application/json'} if body else {}),timeout=15) as r:return json.load(r)
 request('/api/login',{'pin':pin});pin=None;start=time.monotonic();rows=[];duration=args.minutes*60
 try:
  with (dest/'原始观察.jsonl').open('w',encoding='utf-8') as f:
   while True:
    observed=int(time.time()*1000);begin=time.monotonic()
    try:
     state=request('/api/state');view=state['view'];device=view.get('device') or {};entity=next((d for d in state['devices'] if d['id']==state['settings']['deviceId']),{})
     row={'observedAt':observed,'elapsedSeconds':time.monotonic()-start,'requestMs':(time.monotonic()-begin)*1000,'deviceFresh':view['deviceFresh'],'deviceId':entity.get('id'),'seq':entity.get('seq'),'bootId':entity.get('bootId'),'sensors':device.get('sensors',{}),'network':device.get('network',{}),'voice':device.get('voice',{}),'audio':device.get('audio',{})}
    except Exception as e:row={'observedAt':observed,'elapsedSeconds':time.monotonic()-start,'error':str(e)}
    rows.append(row);f.write(json.dumps(row,ensure_ascii=False)+'\n');f.flush()
    print('采样',len(rows),'在线' if row.get('deviceFresh') else '未确认在线',','.join(k+':'+v.get('quality','unknown') for k,v in row.get('sensors',{}).items()),flush=True)
    elapsed=time.monotonic()-start
    if elapsed>=duration:break
    time.sleep(min(args.interval,max(0,duration-elapsed)))
 except KeyboardInterrupt:print('已停止，保留真实观察；未完成两小时不会记为通过。')
 result=summarize(rows,duration);result['completedAt']=datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8))).isoformat()
 (dest/'检查结论.json').write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding='utf-8')
 print('证据目录：',dest);print('两小时观察：','通过' if result['twoHourObservationVerified'] else '未完成或有失败，查看检查结论')
 if result['errors']:raise SystemExit(1)
if __name__=='__main__':main()

"""Read real edge readings only; never open GPIO or write calibration/business data."""
import argparse,json,time,statistics,urllib.request,datetime
from pathlib import Path
from card_algorithm import adc_valid
# 在树莓派采集空盘或放卡原始样本，用于校准和后续复核。
def percentile(values,q):
    values=sorted(values);i=(len(values)-1)*q;lo=int(i);hi=min(lo+1,len(values)-1)
    return values[lo]+(values[hi]-values[lo])*(i-lo)

def summary(readings):
    numbers=[r['raw'] for r in readings];median=statistics.median(numbers)
    return {'count':len(numbers),'median':median,'mad':statistics.median(abs(v-median) for v in numbers),
            'min':min(numbers),'max':max(numbers),'p05':percentile(numbers,.05),'p95':percentile(numbers,.95)}
# 限定样本数和等待时间，写出带标签的实测数据及统计摘要。
def collect(label,out,count=200,timeout=180):
    out=Path(out);out.parent.mkdir(parents=True,exist_ok=True)
    readings,seen=[],set();deadline=time.monotonic()+timeout
    with out.open('x',encoding='utf-8') as f:
        f.write(json.dumps({'type':'session','label':label,'requested':count,'startedAt':datetime.datetime.now().astimezone().isoformat(),'source':'http://127.0.0.1:8770/state','simulation':False})+'\n');f.flush()
        while len(readings)<count and time.monotonic()<deadline:
            requested=int(time.time()*1000);captured=requested
            try:
                with urllib.request.urlopen('http://127.0.0.1:8770/state',timeout=2) as r:state=json.load(r)
                captured=int(time.time()*1000)
                sensor=state['device']['sensors']['card'];at=sensor.get('at');raw=sensor.get('raw')
                record={'type':'reading','label':label,'requestedAt':requested,'capturedAt':captured,'httpRttMs':captured-requested,**sensor}
                accepted=type(raw) is int and adc_valid(raw) and sensor.get('rawQuality','ok')=='ok' and type(at) is int and sensor.get('quality') in ('ok','uncalibrated','warming','unstable') and 0<=captured-at<2000 and at not in seen
                record['countedUnique']=accepted
                if accepted:seen.add(at);readings.append({'at':at,'raw':raw});print(f'{label}: {len(readings)}/{count}',flush=True)
            except Exception as e:record={'type':'error','requestedAt':requested,'capturedAt':int(time.time()*1000),'reason':str(e)}
            f.write(json.dumps(record,ensure_ascii=False)+'\n');f.flush();time.sleep(.04)
        report={'type':'summary','label':label,'complete':len(readings)==count,'count':len(readings),'simulation':False}
        if readings:report.update(summary(readings))
        f.write(json.dumps(report,ensure_ascii=False)+'\n')
    print(json.dumps(report,ensure_ascii=False));return report

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--label',choices=['empty','card'],required=True);p.add_argument('--out',required=True);p.add_argument('--count',type=int,default=200);p.add_argument('--timeout',type=int,default=180);a=p.parse_args()
    if a.count<200:p.error('验收采集每步至少200个真实唯一时间戳点')
    r=collect(a.label,a.out,a.count,a.timeout)
    raise SystemExit(0 if r['complete'] else 2)

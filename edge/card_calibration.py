"""Calibration statistics. Never substitute missing measurements with defaults."""
import math
import statistics
from card_algorithm import adc_valid
# 把空盘和放卡的真实采样变成可比较的参考值，同时检查噪声是否足以掩盖两种状态的差值。
def percentile(values,q):
    values=sorted(values);i=(len(values)-1)*q;lo=int(i);hi=min(lo+1,len(values)-1)
    return values[lo]+(values[hi]-values[lo])*(i-lo)
# 检查采样点数量和数值有效性，再计算中位数、分位数和中位绝对偏差 MAD。
def summarize(points):
    if len(points)<200:raise ValueError('每步需要至少200个有效读数，请保持稳定约25秒后重试')
    if any(type(p.get('raw')) is not int or not adc_valid(p['raw']) or type(p.get('at')) is not int for p in points):raise ValueError('读数饱和或采集时间无效')
    if len({p['at'] for p in points})!=len(points):raise ValueError('采集时间重复，不能计入200点')
    values=[p['raw'] for p in points];median=statistics.median(values)
    mad=statistics.median(abs(v-median) for v in values)
    return {'count':len(values),'median':median,'mad':mad,'min':min(values),'max':max(values),
            'p05':percentile(values,.05),'p95':percentile(values,.95),
            'firstAt':min(p['at'] for p in points),'lastAt':max(p['at'] for p in points)}
# 用两组噪声带和中位数距离决定校准能否使用。分布重叠时提示重新采集。
def separation(empty,card):
    if empty['count']<200 or card['count']<200:raise ValueError('校准证据不足200点')
    if card['firstAt']<=empty['lastAt']:raise ValueError('空盘与校园卡采集时间重叠，请重新采集校园卡')
    delta=card['median']-empty['median'];noise=max(1,empty['mad'],card['mad'])
    gap=max(card['p05']-empty['p95'],empty['p05']-card['p95'])
    if not math.isfinite(delta) or abs(delta)<max(100,noise*10) or gap<=0:
        raise ValueError('空盘与校园卡噪声带未分开，先检查托盘和称重片机械安装')
    return {'delta':delta,'noise':noise,'noiseBandGap':gap,'signalToMad':abs(delta)/noise,'separated':True}

"""One deterministic detector shared by GPIO sampling and raw-data replay.

at is a monotonic millisecond timeline. Calibration is always measured separately.
"""
import collections
import math
import statistics
import hashlib
from pathlib import Path
RUNTIME_SHA256=hashlib.sha256(Path(__file__).read_bytes()).hexdigest()

DEFAULTS={'window':9,'high':.65,'low':.30,'confirm_ms':800,'confirm_samples':4,
          'empty_hold_ms':5000,'baseline_tau_ms':60000,'baseline_limit_ratio':.15,
          'gap_ms':1500}

def adc_valid(raw):
    return type(raw) in (int,float) and math.isfinite(raw) and -8388608<raw<8388607

class CardDetector:
    def __init__(self, empty, card, noise=1, parameters=None, baseline=None):
        if not adc_valid(empty) or not adc_valid(card):raise ValueError('校准参考值饱和或超出ADC范围')
        if any(type(v) not in (int,float) or not math.isfinite(v) for v in (empty,card,noise)) or noise<0:
            raise ValueError('校准数据无效')
        self.empty=float(empty);self.span=float(card)-self.empty;self.noise=max(1,float(noise))
        if not all(math.isfinite(v) for v in (self.empty,self.span,self.noise)) or abs(self.span)<max(100,10*self.noise):
            raise ValueError('校园卡信号与噪声未可靠分离')
        self.p=dict(DEFAULTS,**(parameters or {}))
        if set(self.p)!=set(DEFAULTS):raise ValueError('算法参数字段无效')
        if any(type(v) not in (int,float) or not math.isfinite(v) for v in self.p.values()):raise ValueError('算法参数必须为有限数值')
        if any(type(self.p[k]) is not int for k in ('window','confirm_samples')):raise ValueError('窗口和确认点数必须为整数')
        if not 200<=self.p['gap_ms']<=5000:raise ValueError('采集间隙参数无效')
        if self.p['window'] not in (5,7,9,11,13) or not 0<=self.p['low']<self.p['high']<=1:
            raise ValueError('滤波或迟滞参数无效')
        if not 200<=self.p['confirm_ms']<=3000 or not 2<=self.p['confirm_samples']<=30:
            raise ValueError('确认参数无效')
        if self.p['empty_hold_ms']<3000 or self.p['baseline_tau_ms']<30000 or not 0<=self.p['baseline_limit_ratio']<=.2:
            raise ValueError('空盘慢更新参数无效')
        self.baseline=self.empty if baseline is None else float(baseline)
        limit=abs(self.span)*self.p['baseline_limit_ratio']
        if not math.isfinite(self.baseline) or not self.empty-limit<=self.baseline<=self.empty+limit:
            raise ValueError('保存的基线超出安全范围')
        self.window=collections.deque(maxlen=self.p['window']);self.stable=None
        self.candidate=None;self.candidate_at=None;self.count=0;self.last_at=None;self.empty_since=None

    def reset_pending(self):
        self.window.clear();self.candidate=None;self.candidate_at=None;self.count=0;self.empty_since=None

    def update(self, raw, at, quality='ok'):
        valid=adc_valid(raw) and type(at) in (int,float) and math.isfinite(at)
        if quality not in ('ok','uncalibrated','unstable') or not valid:
            self.reset_pending();return self.result('error',None,at,reason='无有效读数，暂停判定和基线更新')
        if self.last_at is not None and at<=self.last_at:
            self.reset_pending();return self.result('stale',None,at,reason='时间重复或倒退，本次不参与确认')
        elapsed=0 if self.last_at is None else at-self.last_at
        if elapsed>self.p['gap_ms']:self.reset_pending()
        self.last_at=at;self.window.append(float(raw))
        if len(self.window)<self.p['window']:return self.result('warming',None,at,reason='等待滤波窗口')
        median=statistics.median(self.window);mad=statistics.median(abs(v-median) for v in self.window)
        if mad>max(abs(self.span)*.2,self.noise*5):
            self.candidate=None;self.candidate_at=None;self.count=0;self.empty_since=None
            return self.result('unstable',None,at,median,mad,reason='托盘波动，暂停确认')
        ratio=(median-self.baseline)/self.span
        candidate='present' if ratio>self.p['high'] else 'empty' if ratio<self.p['low'] else self.stable
        if candidate is None:
            self.candidate=None;self.count=0;self.candidate_at=None
            return self.result('warming',None,at,median,mad,reason='读数处在迟滞区，尚无稳定判定')
        if candidate!=self.candidate:
            self.candidate=candidate;self.candidate_at=at;self.count=1
        else:self.count+=1
        confirmed=at-self.candidate_at>=self.p['confirm_ms'] and self.count>=self.p['confirm_samples']
        if confirmed:self.stable=candidate
        safe_empty=confirmed and self.stable==candidate=='empty' and abs(ratio)<.15 and mad<=self.noise*3 and all(abs(v-self.baseline)<abs(self.span)*.15 for v in self.window)
        if safe_empty:
            if self.empty_since is None:self.empty_since=at
            if at-self.empty_since>=self.p['empty_hold_ms']:
                alpha=1-math.exp(-min(elapsed,250)/self.p['baseline_tau_ms'])
                next_baseline=self.baseline+alpha*(median-self.baseline)
                limit=abs(self.span)*self.p['baseline_limit_ratio']
                self.baseline=max(self.empty-limit,min(self.empty+limit,next_baseline))
        else:self.empty_since=None
        return self.result('ok' if self.stable is not None else 'warming',self.stable,at,median,mad,
                           reason='持续确认完成' if confirmed else '等待持续确认')

    def result(self,quality,value,at,median=None,mad=None,reason=''):
        at=at if type(at) in (int,float) and math.isfinite(at) else None
        return {'quality':quality,'value':value,'decision':{'algorithm':'B','baseline':round(self.baseline,3),
          'referenceEmpty':self.empty,'span':self.span,'noise':self.noise,'filtered':median,'dispersion':mad,
          'highRaw':self.baseline+self.span*self.p['high'],'lowRaw':self.baseline+self.span*self.p['low'],
          'ratio':(median-self.baseline)/self.span if median is not None else None,'candidate':self.candidate,
          'confirmationCount':self.count,'requiredSamples':self.p['confirm_samples'],
          'confirmationMs':max(0,at-self.candidate_at) if at is not None and self.candidate_at is not None else 0,
          'requiredMs':self.p['confirm_ms'],'baselineUpdating':at is not None and self.empty_since is not None and at-self.empty_since>=self.p['empty_hold_ms'],
          'reason':reason}}

class FixedThreshold:
    def __init__(self,empty,card):
        if not adc_valid(empty) or not adc_valid(card):raise ValueError('校准参考值饱和或超出ADC范围')
        if any(type(v) not in (int,float) or not math.isfinite(v) for v in (empty,card)):raise ValueError('校准数据无效')
        self.empty=float(empty);self.span=float(card)-self.empty
        if not math.isfinite(self.span) or self.span==0:raise ValueError('校准跨度无效')
    def update(self,raw,at,quality='ok'):
        if not adc_valid(raw) or quality not in ('ok','uncalibrated','unstable'):
            return {'quality':'error','value':None}
        return {'quality':'ok','value':'present' if (raw-self.empty)/self.span>.5 else 'empty'}

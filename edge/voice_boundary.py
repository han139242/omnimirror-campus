"""Bounded local endpoint helper. It never dispatches partial recognition.

Quiet after a complete-looking phrase may finish the recognizer sooner; phrases
ending in a conjunction get extra thinking time. This is not acoustic echo
cancellation and does not establish far-field recognition quality.
"""
import array
import math
import re
from collections import deque
# 从 PCM 的电平与时间间隔识别语句边界，同时生成可上报的麦克风输入读数。
class InputMeter:  # 按监听阶段汇总音量和削波等指标，便于检查麦克风是否接通、输入是否太弱。
    """Bounded amplitude summaries; no recordings or recognized text."""
    def __init__(self, now):
        self.since=now
        self.groups={}
        self.recent=deque(maxlen=24)

    def feed(self, pcm, phase, now=None):
        if not pcm or len(pcm)%2:return
        values=array.array('h',pcm)
        # 把每个采样值平方，求平均再开方，得到这小段声音的有效幅度 RMS。
        # 直接平均会让正负振幅相互抵消，较强的声音也可能算得接近零。
        rms=math.sqrt(sum(x*x for x in values)/len(values))
        group=self.groups.setdefault(phase,{'levels':[],'peak':0,'samples':0,'clipped':0})
        group['levels'].append(round(rms,1));group['levels']=group['levels'][-160:]
        group['peak']=max(group['peak'],max(abs(x) for x in values))
        group['samples']+=len(values);group['clipped']+=sum(abs(x)>=32760 for x in values)
        if now is not None:
            self.recent.append((now,rms,max(abs(x) for x in values),len(values),sum(abs(x)>=32760 for x in values)))
            while self.recent and self.recent[0][0]<now-2:self.recent.popleft()
            # 在保留的最近两秒短帧内取最大 RMS，便于看到短促的声音输入。
            highest=max(r[1] for r in self.recent);samples=sum(r[3] for r in self.recent)
            # 32768 是 16 位采样的满幅参考，max(1, ...) 避免静音时对零取对数。
            # dBFS 越接近 0，数字输入越强。例如 -20 比 -40 强。
            # clippedPercent 表示接近满幅的采样占比，可用来排查输入过大。
            return {'rms':round(highest,1),'dbfs':round(20*math.log10(max(1,highest)/32768),1),
                    'peak':max(r[2] for r in self.recent),'clippedPercent':round(sum(r[4] for r in self.recent)/samples*100,3),
                    'windowMs':2000,'sampleRate':16000,'phase':phase}

    def take(self, now):
        if now-self.since<20:return None
        result={}
        for phase,g in self.groups.items():
            levels=sorted(g['levels'])
            result[phase]={'rmsP10':levels[len(levels)//10], 'rmsP50':levels[len(levels)//2],
                           'rmsP95':levels[min(len(levels)-1,len(levels)*95//100)],
                           'peak':g['peak'],'clippedPercent':round(g['clipped']/g['samples']*100,3)}
        self.since=now;self.groups={}
        return result

def microphone_snapshot(status, now):
    if not status:return {'quality':'unavailable','value':None,'at':None,'message':'尚未收到麦克风采样'}
    if now-status.get('at',0)>3000:return {**status,'quality':'stale','message':'麦克风采样已中断'}
    return dict(status)

# 用噪声基线、最新发声时间和当前转写判断一句话何时结束。
class SpeechBoundary:
    def __init__(self, silence=0.9):
        self.silence = max(0.7, min(1.8, float(silence)))
        self.noise_floor = 0.0
        self.reset()

    def set_noise_floor(self, rms):
        self.noise_floor = max(0.0, float(rms))

    def reset(self):
        self.last_voice = None
        self.voice_seconds = 0.0

    def feed(self, pcm, now):
        if not pcm or len(pcm) % 2:
            return
        values = array.array("h", pcm)
        rms = math.sqrt(sum(x*x for x in values) / len(values))
        if rms >= max(260, self.noise_floor*1.8):
            self.last_voice = now
            self.voice_seconds += len(values) / 16000.0

    def finished(self, now, partial):
        words = re.sub(r"\s", "", str(partial))
        if self.last_voice is None or self.voice_seconds < 0.18 or len(words) < 2:
            return False
        thinking = bool(re.search(r"(?:然后|因为|如果|我想|我要|帮我|还有|但是|比如|或者)$", words))
        return now - self.last_voice >= max(self.silence, 1.6 if thinking else 0)

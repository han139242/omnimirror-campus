"""Offline speech path: ALSA -> Vosk -> bounded intent; no raw audio uploads."""
import json
import re
import subprocess
import time
from difflib import SequenceMatcher
from pathlib import Path
from voice_boundary import SpeechBoundary, InputMeter
from voice_vision import (
    conflicts_with_visual_capture,
    has_visual_denial,
    is_affirmative_visual_request,
    is_semantic_vision_candidate,
    normalize as normalize_visual,
)


WAKE_UNIT = r"[小晓筱](?:镜|静|京|金|睛|精|敬|井|景|境|靓|婧|经)"
WAKE_WORD = re.compile(r"(?:" + WAKE_UNIT + r"[，,、\s]*){1,2}")
# 播报时只认连续两次唤醒，用来打断；一次"小镜"多半是自己的声音回授。
WAKE_DOUBLE = re.compile(r"(?:" + WAKE_UNIT + r"[，,、\s]*){2,}")
# 播报时这些话直接停下（自己的播报里不会出现，误触概率低）。
WAKE_STOP = re.compile(r"别说了|别念了|别播了|不用说了|不要说了|停止说话|停止播报|停止播放|停止朗读|停一下|停下|暂停|安静|闭嘴|^停$")


def conversation_exit(text):
    words = re.sub(r"[\s，,。.!！?？、：:；;]", "", fix_speech(str(text)))
    wake = WAKE_WORD.match(words)
    if wake:
        words = words[wake.end():]
    return words in {"再见", "拜拜", "结束对话", "退出对话", "停止对话"}


def trim_silence(pcm, threshold=80):
    """Trim quiet padding, retaining 200 ms before and 300 ms after speech."""
    import array
    samples=array.array('h');samples.frombytes(pcm[:len(pcm)//2*2])
    width=320  # 20 ms at 16 kHz; keep word onsets and quiet endings.
    frames=[(i,sum(abs(x) for x in samples[i:i+width])/len(samples[i:i+width]))
            for i in range(0,len(samples),width) if samples[i:i+width]]
    if not frames:return pcm
    levels=sorted(level for _,level in frames)
    # Only trim noise when there is strong acoustic contrast; preserve soft
    # speech and retain the original audio if no speech boundary is certain.
    cutoff=max(threshold,min(levels[len(levels)//5]*2.5,levels[-1]*.2))
    active=[i for i,level in frames if level>=cutoff]
    if not active:return pcm
    return samples[max(0,active[0]-3200):min(len(samples),active[-1]+width+4800)].tobytes()

def fast_read_query(text):
    words=re.sub(r"[\s，,。.!！?？、]", "", fix_speech(text))
    wake=WAKE_WORD.match(words)
    if wake:words=words[wake.end():]
    return bool(re.fullmatch(r"(?:现在|这会儿)?(?:几点了?|什么时间了?|报个?时)|(?:今天|现在)?(?:是)?(?:几号|什么日期|几月几号|星期几|周几)",words))


def select_final_transcript(draft, refined):
    if len(refined) < 2:
        return draft
    if draft == refined:
        return refined
    draft_visual = is_affirmative_visual_request(draft)
    refined_visual = is_affirmative_visual_request(refined)
    refined_candidate = is_semantic_vision_candidate(refined)
    if not (draft_visual or refined_visual or refined_candidate):
        return refined

    if conflicts_with_visual_capture(draft):
        return draft
    if not conflicts_with_visual_capture(refined) and draft_visual != refined_visual:
        agreement = SequenceMatcher(None, normalize_visual(draft), normalize_visual(refined), autojunk=False).ratio()
        # Promote a visual reading only when the other transcript closely supports it.
        if (draft_visual and agreement >= .8) or (refined_visual and agreement < .8):
            return draft
    if refined_visual or refined_candidate or has_visual_denial(refined):
        wake = WAKE_WORD.match(draft)
        if wake and not WAKE_WORD.match(refined):
            return wake.group() + refined
    return refined


# 识别近音纠错：Vosk 小模型把常见词听成同音字，统一在解析前纠正
SPEECH_FIXES = (
    ("和省", "喝水"), ("和上", "喝水"), ("和水", "喝水"), ("合上", "喝水"),
    ("小静", "小镜"), ("小金", "小镜"), ("小京", "小镜"), ("小经", "小镜"),
    ("小井", "小镜"), ("小景", "小镜"), ("小婧", "小镜"), ("小境", "小镜"),
    ("小靓", "小镜"), ("晓静", "小镜"), ("筱静", "小镜"),
)


def capture_device(cfg):
    """按当前实际存在的声卡挑采集设备。

    USB 声卡拔插后编号会变（插着音箱时麦克风是 Device_1，拔掉音箱后变成 Device），
    配置里写死的名字会失效。这里读 /proc/asound 按"哪张卡支持录音"重新定位。
    """
    want = str(cfg.get("capture_device") or "default")
    try:
        pcm = Path("/proc/asound/pcm").read_text(encoding="utf-8", errors="replace").splitlines()
        cards = Path("/proc/asound/cards").read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return want
    names = {}
    for line in cards:
        found = re.match(r"^\s*(\d+)\s+\[([^\]]+)\]", line)
        if found:
            names[found.group(1)] = found.group(2).strip()
    caps = []
    for line in pcm:
        found = re.match(r"^(\d+)-(\d+):\s*[^:]+:\s*[^:]+:(.*)$", line)
        if not found:
            continue
        caps_info = found.group(3)
        if "capture" not in caps_info:
            continue
        # /proc/asound/pcm 里卡号是补零的（03-00），cards 里是 3，统一成整数再比。
        caps.append((str(int(found.group(1))), str(int(found.group(2))), "playback" in caps_info))
    if not caps:
        return want
    # USB 音箱那路常带一个"能录但录不到声音"的假采集端（USB2.0 Device 同时有 playback 和
    # capture）。真麦克风是纯采集卡，优先选它，否则会把静音当成用户没说话。
    pure = [item for item in caps if not item[2]]
    if pure:
        card, dev, _ = pure[0]
        return "plughw:CARD=%s,DEV=%s" % (names.get(card, card), dev)
    match = re.search(r"CARD=([^,]+)", want)
    if match:
        base = re.sub(r"_\d+$", "", match.group(1).strip())
        for card, dev, _ in caps:
            if names.get(card) == base:
                return "plughw:CARD=%s,DEV=%s" % (names[card], dev)
    card, dev, _ = caps[0]
    return "plughw:CARD=%s,DEV=%s" % (names.get(card, card), dev)


def fix_speech(text):
    for bad, good in SPEECH_FIXES:
        text = text.replace(bad, good)
    return text

def number(raw):
    if raw.isdigit():
        return int(raw)
    digits = dict(zip("零〇一二两三四五六七八九", (0, 0, 1, 2, 2, 3, 4, 5, 6, 7, 8, 9)))
    total, part = 0, 0
    for c in raw:
        if c in digits:
            part = digits[c]
        elif c in "十百千":
            total += (part or 1)*{"十": 10, "百": 100, "千": 1000}[c]
            part = 0
        else:
            raise ValueError("时间数字无法理解")
    return total+part


def duration(text):
    total = 0
    for m in re.finditer(r"([\d零〇一二两三四五六七八九十百千]+)(小时|分钟|秒钟|秒)", text):
        total += number(m[1])*{"小时": 3600, "分钟": 60, "秒钟": 1, "秒": 1}[m[2]]
    if total and not 1 <= total <= 86400:
        raise ValueError("计时范围是一秒到二十四小时")
    return total or None


def local_intent(text, timers):
    text = fix_speech(WAKE_WORD.sub("", text, count=1).replace(" ", "").strip())
    if re.search(r"不要|别|不必|不用|不能|暂不", text):
        return None, None
    if re.search(r"请问|怎么|如何|能不能|可不可以|是否|会不会|我想了解|[吗么？?]$", text) and re.search(r"取消|延长|提醒|镜子|屏幕|静音|唤醒|调亮|调暗|音量|待机", text):
        return None, None
    norm = re.sub(r"(?<=[零〇一二两三四五六七八九十百\d])好(?=提醒)", "后", text)
    seconds = duration(norm)
    create = re.search(r"后(?:再)?提醒(.+)", norm) or re.search(r"提醒(.+)", norm)
    if seconds and create and not re.search(r"取消|延长", norm):
        title = re.sub(r"^[\s，,：:]*(?:我们|我)?[\s，,：:]*去?[\s，,：:]*", "", create[1]).strip(" \t\r\n，,。.!！？?：:；;、")[:60] or "计时提醒"
        return {"action": "create_timer", "params": {"title": title, "durationSeconds": seconds}}, None
    if re.search(r"(镜子|屏幕).*(休息|待机|睡眠)|^休息一下", text):
        return {"action": "set_display_mode", "params": {"mode": "sleep"}}, None
    if re.search(r"唤醒|亮屏|显示屏幕", text):
        return {"action": "set_display_mode", "params": {"mode": "awake"}}, None
    if "静音" in text or "安静" in text:
        return {"action": "set_quiet_until", "params": {"until": int(time.time()*1000)+(seconds or 1800)*1000}}, None
    if any(word in text for word in ("取消", "延长", "剩多久", "剩多少", "还有多久", "我拿好了", "提醒结束", "完成", "做完了")):
        active = [t for t in timers if t["status"] in ("active", "due", "overdue")]
        named = [t for t in active if t["title"] in text]
        if len(named) == 1:
            selected = named[0]
        elif len(active) == 1 and re.fullmatch(r"取消(?:提醒|计时)|延长[\d零〇一二两三四五六七八九十百千]+(?:分钟|小时|秒)|(?:还|)剩(?:多久|多少)|还有多久|我拿好了|提醒结束", text):
            selected = active[0]
        else:
            return None, None
        if "完成" in text or "做完了" in text or "拿好了" in text:
            return {"action": "complete_timer", "params": {"timerId": selected["id"]}}, None
        if "取消" in text or "提醒结束" in text:
            return {"action": "cancel_timer", "params": {"timerId": selected["id"]}}, None
        if "延长" in text:
            if not seconds:
                return None, "请说延长多久。"
            return {"action": "extend_timer", "params": {"timerId": selected["id"], "durationSeconds": seconds}}, None
        if selected.get("clockPending"):
            return None, "这条旧计时无法确定剩余时间，请取消后重新设置。" if selected.get("clockUnrecoverable") else "这条旧计时正在等待设备校时，暂时无法确定剩余时间。"
        remain = max(0, int((selected["due"]-time.time()*1000+59999)//60000))
        return None, f"{selected['title']}还剩{remain}分钟。"
    return None, None


class Voice:
    def __init__(self, edge):
        self.edge = edge

    def echo(self, text):
        # 自己刚说过的话会从音箱漏回麦克风，说完的头一秒尤其明显。
        # 只要这句和"正在念的"或"上一条回答"高度重合，就当回声丢掉，避免自问自答。
        def norm(value):
            return re.sub(r"[\s，,。！？!?、,.：:；;“”\"'（）()]", "", str(value or ""))

        spoken = norm(text)
        if len(spoken) < 2:
            return True
        sources=[]
        if getattr(self.edge,'speaking',False):sources.append(getattr(self.edge,'speaking_text',''))
        if time.monotonic()-getattr(self.edge,'speech_finished_at',float('-inf'))<1.5:
            sources.append(getattr(self.edge,'last_spoken',''))
        for source in sources:
            target = norm(source)
            if not target:
                continue
            if spoken in target or target in spoken:
                return True
            common = sum(1 for ch in spoken if ch in target)
            if common / len(spoken) >= 0.8:
                return True
        return False

    def repeated(self, text, window=8.0):
        # 同一句话在几秒内被重复触发，多半是回声或没人说话，直接忽略，免得自言自语。
        def norm(value):
            return re.sub(r"[\s，,。！？!?、,.：:；;]", "", str(value or ""))

        now = time.monotonic()
        key = norm(text)
        if len(key) < 2:
            return True
        last_key, last_at = getattr(self, "_last_instruction", ("", 0.0))
        if key == last_key and now - last_at < window:
            self._last_instruction = (key, now)
            return True
        self._last_instruction = (key, now)
        return False

    def beep(self):
        # 唤醒后一声短提示：确认"我在听"，比说一句"我在"快得多，也不打断后面的说话。
        cfg = self.edge.config.get("voice", {})
        if not cfg.get("wakeBeep", True):
            return
        if getattr(self.edge, "speech_private", False) or getattr(self.edge, "quiet", lambda: False)():
            return
        path = self.edge.root / "data" / "wake-soft.wav"
        try:
            if not path.exists():
                subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi",
                                "-i", "sine=frequency=880:duration=0.09",
                                "-af", "volume=0.25,afade=t=in:st=0:d=0.008,afade=t=out:st=0.07:d=0.02",
                                "-ar", "48000", "-ac", "2", str(path)],
                               timeout=10, check=True)
            self.edge.play_tone(path)
        except (OSError, ValueError, subprocess.SubprocessError):
            pass

    def acknowledge(self, text):
        # speak() takes ownership of playback and stops the old tone. Wait for
        # our short chime to finish so it is heard before the spoken prompt.
        self.beep()
        tone = getattr(self.edge, "tone_process", None)
        if tone is not None:
            try:
                tone.wait(timeout=.6)
            except (OSError, subprocess.TimeoutExpired):
                pass
        self.edge.speak(text)

    def refine(self, pcm):
        # Vosk 的小模型听同音字经常错，整句结束后用 Paraformer 再听一遍。
        # 模型没装或解码失败就返回空串，调用方继续用 Vosk 的结果。
        cfg = self.edge.config.get("voice", {})
        folder = cfg.get("refineModel")
        if not folder:
            return ""
        if getattr(self, "_asr", None) is None:
            try:
                from asr import Paraformer
                self._asr = Paraformer((self.edge.root / folder).resolve(),
                                       threads=int(cfg.get("refineThreads", 2)))
            except Exception as error:
                print('{"kind":"asr.refine.off","reason":%s}' % json.dumps(str(error)[:200], ensure_ascii=False), flush=True)
                self._asr = False
        if self._asr is False:
            return ""
        try:
            return self._asr.text(pcm)
        except Exception:
            return ""

    def run(self):
        # 服务刚重启时麦克风可能还被上一条 arecord 占着，这里退避重试，
        # 不要一次抢不到就把语音永久标成"不可用"。
        while not self.edge.stop.is_set():
            try:
                self.listen()
            except (ImportError, OSError, ValueError, subprocess.SubprocessError) as error:
                if self.edge.stop.is_set():
                    break
                self.edge.voice_status = {"status": "unavailable", "message": "语音模型或麦克风暂不可用"}
                print('{"kind":"voice.retry","reason":%s}' % json.dumps(str(error)[:200], ensure_ascii=False), flush=True)
                for _ in range(30):
                    if self.edge.stop.is_set():
                        return
                    time.sleep(0.2)

    def listen(self):
        try:
            from vosk import Model, KaldiRecognizer, SetLogLevel
            SetLogLevel(-1)
            cfg = self.edge.config["voice"]
            path = (self.edge.root / cfg["model"]).resolve()
            if not path.is_dir():
                raise ValueError("model missing")
            model = Model(str(path))
            rec = KaldiRecognizer(model, 16000)
            boundary = SpeechBoundary(cfg.get("endpointSilenceSeconds", 0.9))
            meter = InputMeter(time.monotonic())
            self.edge.voice_status = {"status":"loading","message":"语音正在准备"}
            self.refine(b"")  # Load before accepting commands, rather than on the first question.
            pcm = bytearray()
            limit = 16000*2*20
            device = capture_device(cfg)
            with subprocess.Popen(["arecord", "-q", "-D", device, "-t", "raw", "-f", "S16_LE", "-r", "16000", "-c", "1"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as audio:
                conv_seconds = float(cfg.get("conversationSeconds", 30))
                cmd_seconds = float(cfg.get("commandSeconds", 10))
                listening_until, conversation_until, heard_wake = 0, 0, False
                was_speaking = False
                barge_partial = False
                quiet_until = 0.0
                wake_reply = False
                timer_audio_epoch = getattr(self.edge, 'timer_audio_voice_epoch', 0)
                def finish_conversation(text, now, reason="command"):
                    nonlocal heard_wake, listening_until, conversation_until, was_speaking, barge_partial, quiet_until
                    output_was_active = self.edge.speaking
                    self.edge.cancel_turn()
                    heard_wake, listening_until, conversation_until = False, 0, 0
                    was_speaking, barge_partial = False, False
                    quiet_until = now + .4 if output_was_active else 0
                    rec.Reset()
                    boundary.reset()
                    pcm.clear()
                    self._last_instruction = ("", 0.0)
                    ended_at = int(time.time()*1000)
                    self.edge.store.put("speech_stop_at", ended_at)
                    self.edge.voice_status = {"status": "ready", "conversation": False,
                                             "message": "对话已结束", "transcript": text[:300],
                                             "at": ended_at}
                    self.acknowledge("再见")
                    print(json.dumps({"kind": "voice.conversation.closed", "at": ended_at, "reason": reason}, ensure_ascii=False), flush=True)
                self.edge.voice_status = {"status": "ready"}
                while not self.edge.stop.is_set():
                    data = audio.stdout.read(4000)
                    if not data:
                        raise ValueError("microphone stopped")
                    now = time.monotonic()
                    timer_audio = getattr(self.edge, 'timer_audio_active', None) is not None
                    timer_epoch = getattr(self.edge, 'timer_audio_voice_epoch', 0)
                    if timer_epoch != timer_audio_epoch:
                        timer_audio_epoch = timer_epoch
                        heard_wake, listening_until, conversation_until = False, 0, 0
                        was_speaking = barge_partial = wake_reply = False
                        quiet_until = 0 if timer_audio else now + .4
                        rec.Reset()
                        boundary.reset()
                        pcm.clear()
                    input_level=meter.feed(data, "output" if self.edge.speaking or timer_audio else "listening" if heard_wake or now<conversation_until else "idle", now)
                    if input_level is not None:
                        self.edge.microphone_status={"quality":"ok","value":input_level,"at":int(time.time()*1000),"source":"ALSA PCM S16_LE"}
                    levels=meter.take(now)
                    if levels is not None:
                        if "idle" in levels:
                            boundary.set_noise_floor(levels["idle"]["rmsP10"])
                        print(json.dumps({"kind":"voice.input","at":int(time.time()*1000),"levels":levels},ensure_ascii=False),flush=True)
                    if timer_audio and not self.edge.speaking:
                        # Own the microphone during the cue/TTS handoff as well as playback.
                        continue
                    # 窗口超时必须在每一轮都判一次：Vosk 只在说完一句时才回 complete，
                    # 一直没人说话就永远进不到下面的超时分支，状态会卡在 listening。
                    # Pending answers and output own the floor. After playback the
                    # transition below restarts the full follow-up window first.
                    if (not self.edge.speaking and not was_speaking
                            and self.edge.voice_status.get("status") not in ("thinking", "recognizing")):
                        if heard_wake and listening_until and now > listening_until:
                            heard_wake, listening_until = False, 0
                            if conversation_until and now <= conversation_until:
                                self.edge.voice_status = {"status": "listening", "conversation": True}
                            else:
                                finish_conversation("", now, reason="inactivity")
                                continue
                            rec.Reset()
                        elif not heard_wake and conversation_until and now > conversation_until:
                            finish_conversation("", now, reason="inactivity")
                            continue
                    if now < quiet_until:
                        rec.Reset()
                        boundary.reset()
                        pcm.clear()
                        continue
                    if self.edge.speaking:
                        # 播报时照样听：连续两次唤醒才打断，避免把自己的声音当成指令。
                        was_speaking = True
                        complete = rec.AcceptWaveform(data)
                        chunk = json.loads(rec.Result() if complete else rec.PartialResult())
                        heard = chunk.get("text" if complete else "partial", "").replace(" ", "")
                        if complete and conversation_exit(heard) and not self.echo(heard):
                            if timer_audio:
                                self.edge.cancel_turn()
                                rec.Reset()
                            else:
                                finish_conversation(heard, now)
                            continue
                        double = WAKE_DOUBLE.search(heard)
                        single = WAKE_WORD.search(heard)
                        hit = double or single
                        stop = WAKE_STOP.search(heard)
                        # 自己播报的声音会漏进麦克风，命中自己正在念的原句就不算插话。
                        rest = heard[hit.end():].strip() if hit else ""
                        echo = bool(rest) and rest.replace(" ", "") in (getattr(self.edge, "speaking_text", "") or "").replace(" ", "")
                        if stop and not double and not self.echo(heard):
                            self.edge.cancel_turn()
                            self.edge.voice_status = {"status": "ready"}
                            rec.Reset()
                            heard_wake, listening_until = False, 0
                            conversation_until = 0 if timer_audio else now+conv_seconds
                            continue
                        if hit and stop and not self.echo(heard):
                            self.edge.cancel_turn()
                            self.edge.voice_status = {"status": "ready"}
                            rec.Reset()
                            heard_wake, listening_until = False, 0
                            conversation_until = 0 if timer_audio else now+conv_seconds
                            continue
                        if timer_audio:
                            # During reminders only explicit stop commands may interrupt audio.
                            continue
                        if hit and not echo and (double and not rest or not self.echo(rest)) and (double or len(rest) >= 2):
                            self.edge.cancel_turn()
                            conversation_until = now+conv_seconds
                            listening_until = now+cmd_seconds
                            self.edge.voice_status = {"status": "listening", "conversation": True}
                            self.edge.manual_awake_until = now+20
                            if not complete:
                                # Interrupt audio now, but keep the recognizer's partial
                                # sentence. Tool execution waits for the final utterance.
                                heard_wake = True
                                was_speaking = False
                                barge_partial = True
                                pcm.clear()
                                boundary.reset()
                                continue
                            rec.Reset()
                            if len(rest) >= 2 and not self.repeated(rest, window=3.0):
                                wake_reply = False
                                try:
                                    getattr(self.edge, "submit_assist", self.edge.assist)(rest)
                                except ValueError as exc:
                                    self.edge.show_answer(str(exc))
                            elif not rest:
                                wake_reply = True
                                self.acknowledge("我在")
                            conversation_until = time.monotonic()+conv_seconds
                            heard_wake, listening_until = False, 0
                        continue
                    if was_speaking:
                        # 播报刚结束：从这一刻重新计窗口，用户不用边听边赶时间。
                        was_speaking = False
                        pcm.clear()
                        if conversation_until:
                            conversation_until = now+conv_seconds
                        rec.Reset()
                        # 音箱余音还会漏进来半秒多，这段直接丢弃，不然它会对着自己的尾巴答话。
                        quiet_until = now+(.2 if wake_reply else 1.0)
                        wake_reply = False
                        if conversation_until:
                            self.edge.voice_status = {"status": "listening", "conversation": True}
                        else:
                            # A farewell is output only; it must not reopen follow-up.
                            self.edge.voice_status = {**self.edge.voice_status, "status": "ready", "conversation": False}
                        continue
                    boundary.feed(data, now)
                    complete = rec.AcceptWaveform(data)
                    if not self.edge.speaking:
                        pcm.extend(data)
                        if len(pcm) > limit:
                            del pcm[:len(pcm)-limit]
                    result = json.loads(rec.Result() if complete else rec.PartialResult())
                    text = result.get("text" if complete else "partial", "").replace(" ", "")
                    engaged = heard_wake or now < conversation_until or bool(WAKE_WORD.search(text))
                    if complete and engaged and conversation_exit(text) and not self.echo(text):
                        finish_conversation(text, now)
                        continue
                    if not engaged:
                        boundary.reset()
                    if (not complete and engaged and cfg.get("adaptiveEndpoint", True)
                            and boundary.finished(now, text)):
                        final = json.loads(rec.FinalResult())
                        text = final.get("text", "").replace(" ", "")
                        complete = True
                    if complete:
                        boundary.reset()
                    # The adaptive endpoint can turn a partial into a complete exit.
                    # Handle it before the second recognizer can replace the command.
                    if complete and engaged and conversation_exit(text) and not self.echo(text):
                        finish_conversation(text, now)
                        continue
                    if complete and pcm:
                        # Ignore idle background segments; never send incomplete partials to tools.
                        engaged=heard_wake or now<conversation_until or bool(WAKE_WORD.search(text))
                        better=""
                        if (engaged and len(text)>=2 and not self.echo(text) and not barge_partial
                                and not WAKE_WORD.fullmatch(text) and not fast_read_query(text)):
                            self.edge.voice_status={"status":"recognizing","transcript":text[:300],"at":int(time.time()*1000)}
                            began=time.monotonic();raw=bytes(pcm);trimmed=trim_silence(raw)
                            better = self.refine(trimmed).replace(" ", "")
                            if timer_audio_epoch != getattr(self.edge, 'timer_audio_voice_epoch', 0):
                                continue
                            print(json.dumps({"kind":"voice.recognition","at":int(time.time()*1000),"refineMs":round((time.monotonic()-began)*1000),"inputMs":len(raw)//32,"trimmedMs":len(trimmed)//32,"refined":bool(better)},ensure_ascii=False),flush=True)
                        pcm.clear()
                        barge_partial = False
                        text = select_final_transcript(text, better)
                    if (complete and (heard_wake or now < conversation_until or WAKE_WORD.search(text))
                            and conversation_exit(text) and not self.echo(text)):
                        finish_conversation(text, now)
                        continue
                    match = WAKE_WORD.search(text)
                    if match and not heard_wake:
                        heard_wake = True
                        listening_until = now+cmd_seconds
                        conversation_until = now+conv_seconds
                        self.edge.voice_status = {"status": "listening", "conversation": True}
                        self.edge.display_mode = "awake"
                        self.edge.manual_sleep = False
                        self.edge.manual_awake_until = now+20
                    elif (complete and not heard_wake and now < conversation_until
                          and len(text) >= 2 and not self.echo(text)):
                        # 对话窗口内直接接话，不必再叫一次"小镜小镜"。
                        # 去重只在下面的最终派发处做一次；这里提前登记会把本句自己丢掉。
                        heard_wake = True
                        listening_until = now+cmd_seconds
                        match = None
                    if heard_wake:
                        partial = text[match.end():] if match else text
                        self.edge.voice_status = {"status": "listening", "conversation": True, "transcript": partial[:300], "at": int(time.time()*1000)}
                    if complete and heard_wake:
                        instruction = text[match.end():] if match else text
                        heard_wake, listening_until = False, 0
                        if instruction and self.repeated(instruction, window=3.0):
                            instruction = ""
                        if instruction:
                            wake_reply = False
                            conversation_until = time.monotonic()+conv_seconds
                            try:
                                getattr(self.edge, "submit_assist", self.edge.assist)(instruction)
                            except ValueError as exc:
                                self.edge.show_answer(str(exc))
                        elif match:
                            # A standalone wake gets one acknowledgement. A wake
                            # with a question goes straight to its answer instead.
                            self.edge.voice_status = {"status": "listening", "conversation": True}
                            wake_reply = True
                            self.acknowledge("我在")
                        rec.Reset()
                audio.terminate()
        except (ImportError, OSError, ValueError, subprocess.SubprocessError) as error:
            self.edge.voice_status = {"status": "unavailable", "message": "语音模型或麦克风暂不可用"}
            raise error

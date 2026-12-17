"""Pi edge service: persistent timers, sensor quality, command receipts and local voice."""
import argparse
import datetime as dt
import json
import os
import re
import sqlite3
import subprocess
import threading
import time
import urllib.request
import wave
from urllib.error import HTTPError
import uuid
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from sensors import Sensors
from outbox import Outbox, is_sensor_history
from actuator import Actuator
from sound_output import SoundOutput
from camera import VisionCapture
from voice_vision import VoiceVision, is_potential_visual_transcript, is_visual_request
from departure import departure_brief
from audio_devices import resolve_playback
from voice_prompts import prompt_path
from voice_boundary import microphone_snapshot

ZONE = dt.timezone(dt.timedelta(hours=8))
now_ms = lambda: int(time.time()*1000)


# 朗读前把不适合念出来的写法换成口语：房间号逐位念、字母后面加停顿，
# 否则小音箱播出去像一坨，人耳和识别都容易听成别的词。
_READ_RULES = (
    (re.compile(r"([A-Za-z])(?=\d)"), lambda m: m[1] + " "),
    (re.compile(r"(?<=\d)([A-Za-z])(?!\d)"), lambda m: " " + m[1] + " "),
    (re.compile(r"(?<!\d)(\d{3,4})(?!\d)"), lambda m: " ".join(m[1])),
)


def read_aloud(text):
    out = str(text)
    for pattern, repl in _READ_RULES:
        out = pattern.sub(repl, out)
    return re.sub(r"\s{2,}", " ", out).strip()


class Storage:
    def __init__(self, path):
        self.lock = threading.RLock()
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY,v TEXT NOT NULL)")
        self.db.commit()
        self.depth = 0

    @contextmanager
    def transaction(self):
        with self.lock:
            if self.depth:
                # Re-entrant callers join the existing transaction. The outer
                # context owns commit/rollback and still holds the RLock.
                self.depth += 1
                try:
                    yield
                finally:
                    self.depth -= 1
                return
            self.db.execute("BEGIN IMMEDIATE")
            self.depth += 1
            try:
                yield
                self.db.commit()
            except Exception:
                self.db.rollback()
                raise
            finally:
                self.depth -= 1

    def get(self, key, default=None):
        with self.lock:
            row = self.db.execute("SELECT v FROM kv WHERE k=?", (key,)).fetchone()
            return json.loads(row[0]) if row else default

    def put(self, key, value):
        with self.lock:
            self.db.execute("INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", (key, json.dumps(value, ensure_ascii=False)))
            if self.depth == 0:
                self.db.commit()


class VisionRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Edge:
    _sensor_upload_after = 0

    def __init__(self, config, root):
        self.config, self.root = config, root
        (root / "data").mkdir(exist_ok=True)
        self.store = Storage(root / "data" / "edge.sqlite")
        self.lock = threading.RLock()
        self.sensors = Sensors({**config,'diagnostics_fault_dir':str(root/'data/driver-faults')}, self.store)
        self.actuator = Actuator(config,root)
        self.stop = threading.Event()
        self.last_https_sync = None
        self.vision_capture = VisionCapture(self, config.get('camera', {}))
        self.voice_vision = VoiceVision(self)
        self.boot_id = str(uuid.uuid4())
        self.seq, self.last_sync = 0, 0
        self.sync_error_at = 0
        self.outbox = Outbox(root / "data" / "uplink.sqlite", config["device_id"])
        self.display_mode = self.store.get("display_mode", "awake")
        self.manual_sleep, self.manual_awake_until = False, time.monotonic()+15
        self.pir_last = False
        self.voice_status = {"status": "unavailable"}
        self.monotonic_due = {}
        self.timer_audio_pending = {}
        self.timer_audio_active = None
        self.timer_audio_voice_epoch = 0
        self.mqtt, self.mqtt_connected = None, False
        self.mqtt_connections, self.mqtt_disconnects = 0, 0
        self.audio_lock = threading.Lock()
        self.audio_process_lock = threading.RLock()
        self.audio_process = None
        self.tone_process = None
        self.output_error = False
        self.audio_generation = 0
        self.speech_pending = None
        self.tts_lock = threading.Lock()
        self.tts_voice = None
        self.speech_private = bool(self.store.get("plan", {}).get("settings", {}).get("privacy"))
        self.speaking = False
        self.speaking_text = ""
        self.last_spoken = ""
        self.assist_epoch = 0
        self.interactions = []
        self.display_feedback = {}
        self.auto_strength, self.strength_candidate, self.strength_at = 1, 1, time.monotonic()
        self.clock_valid = self.clock_check()
        self.sound_output = SoundOutput(self)
        if config.get("speech", {}).get("enabled") and config.get("speech", {}).get("mixer_control"):
            try:
                self.apply_volume(int(self.store.get("volume", 20)))
            except (ValueError, OSError, subprocess.SubprocessError):
                pass
        for t in self.store.get("timers", []):
            if t["status"] == "active" and self.clock_valid and t.get("clockTrusted", True):
                self.monotonic_due[t["id"]] = time.monotonic()+max(0, (t["due"]-now_ms())/1000)
        threading.Thread(target=self.loop, daemon=True).start()
        threading.Thread(target=self.sample_loop, daemon=True).start()
        threading.Thread(target=self.network_loop, daemon=True).start()
        threading.Thread(target=self.sensor_retention_loop, daemon=True).start()
        self.start_mqtt()
        if config.get("voice", {}).get("enabled"):
            from voice import Voice
            self.voice = Voice(self)
            threading.Thread(target=self.voice.run, daemon=True).start()
            threading.Thread(target=self.warm_voice, daemon=True).start()

    def apply_volume(self, value, route=None):
        cfg = self.config.get("speech", {})
        control = cfg.get("mixer_control")
        if not control:
            raise ValueError("还未配置可控制音量的输出设备。")
        if not isinstance(value, int) or not 0 <= value <= 100:
            raise ValueError("音量参数无效。")
        route = route or self.playback_route(force=True)
        if not route.get("available"):
            raise ValueError(route.get("reason") or "音频输出暂不可用。")
        with self.lock:
            result = subprocess.run(["amixer", "-c", route["card"], "sset", control, f"{value}%"], capture_output=True, timeout=3)
            if result.returncode:
                raise ValueError("输出设备没有执行音量设置。")
            self.store.put("volume", value)
        return value

    def clock_check(self):
        try:
            r = subprocess.run(["timedatectl", "show", "-p", "NTPSynchronized", "--value"], capture_output=True, text=True, timeout=3)
            return r.stdout.strip() == "yes"
        except (OSError, subprocess.SubprocessError):
            return False

    def request(self, path, payload=None, *, method=None):
        url = self.config["platform_url"].rstrip("/")+"/api/device/"+path
        req = urllib.request.Request(url, data=None if payload is None else json.dumps(payload).encode(), headers={"Authorization": "Bearer "+self.config["device_token"], "Content-Type": "application/json"}, method=method)
        kwargs = {}
        ca = self.config.get("platform_ca")
        if url.startswith("https://") and ca:
            import ssl
            kwargs["context"] = ssl.create_default_context(cafile=ca)
        if path.startswith('vision/'):
            if not url.startswith('https://'):
                raise ValueError('拍摄需要 HTTPS 连接。')
            opener = urllib.request.build_opener(VisionRedirectHandler(), urllib.request.HTTPSHandler(**kwargs))
            timeout = 45 if path.endswith('/answer') else {'vision/intent': 9, 'vision/conversation': 25}.get(path, 5)
            with opener.open(req, timeout=timeout) as response:
                return json.loads(response.read(2200000))
        with urllib.request.urlopen(req, timeout=90 if path == 'assistant' else 5, **kwargs) as response:
            return json.loads(response.read(2200000))

    def start_mqtt(self):
        cfg = self.config.get("mqtt", {})
        if not cfg.get("enabled"):
            return
        try:
            import paho.mqtt.client as mqtt
            transport = cfg.get("transport") or "tcp"
            client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=self.config["device_id"]+"-edge", protocol=mqtt.MQTTv311, transport=transport)
            client.username_pw_set(self.config["device_id"], self.config["device_token"])
            prefix = "campus/"+self.config["device_id"]+"/"
            def connect(c, userdata, flags, reason, props):
                self.mqtt_connected = not reason.is_failure
                if self.mqtt_connected:
                    self.mqtt_connections += 1
                    c.subscribe([(prefix+"acks", 1), (prefix+"commands", 1)])
            def message(c, userdata, msg):
                try:
                    if len(msg.payload) > 2000000:
                        return
                    data = json.loads(msg.payload)
                    if msg.topic == prefix+"acks":
                        if data.get("kind") == "persisted":
                            self.outbox.confirm(data)
                        elif data.get("kind") == "rejected":
                            self.outbox.reject(data)
                    elif msg.topic == prefix+"commands":
                        self.log_command('command.transport', data.get('id'), transport='mqtt', topic=msg.topic)
                        self.execute(data)
                except Exception:
                    pass
            def disconnect(c, userdata, flags, reason, props):
                self.mqtt_disconnects += 1
                self.mqtt_connected = False
            tls_cfg = cfg.get("tls") or {}
            if tls_cfg.get("enabled") or tls_cfg.get("ca"):
                import ssl
                client.tls_set(
                    ca_certs=tls_cfg.get("ca") or None,
                    certfile=tls_cfg.get("cert") or None,
                    keyfile=tls_cfg.get("key") or None,
                    tls_version=ssl.PROTOCOL_TLS_CLIENT,
                )
                client.tls_insecure_set(bool(tls_cfg.get("insecure")))
            if transport == "websockets":
                client.ws_set_options(path=cfg.get("ws_path") or "/mqtt")
            client.on_connect, client.on_message, client.on_disconnect = connect, message, disconnect
            client.reconnect_delay_set(1, 20)
            default_port = 8883 if (tls_cfg.get("enabled") or tls_cfg.get("ca")) else 18883
            client.connect_async(cfg.get("host", "127.0.0.1"), cfg.get("port", default_port), keepalive=30)
            client.loop_start()
            self.mqtt = client
        except (ImportError, OSError, ValueError):
            self.mqtt_connected = False

    def save_plan(self, plan):
        if not isinstance(plan, dict) or not isinstance(plan.get("version"), int):
            return
        # Serialize HTTP and MQTT plan commits through the audio privacy update.
        with self.lock:
            accepted = False
            with self.store.transaction():
                old = self.store.get("plan", {})
                if plan["version"] >= old.get("version", 0):
                    accepted = True
                    self.store.put("plan", plan)
                    self.last_sync = now_ms()
                    answer = plan.get('lastAnswer') or {}
                    if answer.get('at', 0) > (old.get('lastAnswer') or {}).get('at', 0) and now_ms()-answer.get('at', 0) < 600000 and not self.manual_sleep:
                        self.manual_awake_until = max(self.manual_awake_until, time.monotonic()+min(600, max(120, len(str(answer.get('text', ''))))))
            if accepted:
                with self.audio_process_lock:
                    self.speech_private = bool(plan.get("settings", {}).get("privacy"))
                    if self.speech_private:
                        if getattr(self, 'vision_capture', None):
                            self.vision_capture.revoke()
                        if getattr(self, 'voice_vision', None):
                            self.voice_vision.cancel()
                        self.stop_audio()

    def state(self):
        with self.lock:
            for event in self.interactions[:]:
                if event['expires'] < now_ms():
                    result = {'ok': False, 'reply': '镜面未确认操作，请检查显示服务。', 'at': now_ms()}
                    self.store.put('command:'+event['id'], result)
                    self.receipt(event['id'], result)
                    self.interactions.remove(event)
            sensors = self.sensors.snapshot()
            manual_strength = self.store.get("text_strength")
            light = sensors.get("light", {})
            if manual_strength is None and light.get("quality") == "ok":
                target = .7 if light["value"] < 10 else .85 if light["value"] < 150 else 1
                if target != self.strength_candidate:
                    self.strength_candidate, self.strength_at = target, time.monotonic()
                if time.monotonic()-self.strength_at >= 3:
                    self.auto_strength = target
            elif light.get("quality") != "ok":
                self.auto_strength = 1
            stamp, mono = now_ms(), time.monotonic()
            timers = []
            for t in self.store.get("timers", []):
                active = t["status"] == "active"
                due = self.monotonic_due.get(t["id"])
                timers.append({**t, "due": stamp+round(max(0, due-mono)*1000) if active and due is not None and not t.get("absolute", False) else t["due"],
                               "clockPending": active and due is None,
                               "clockUnrecoverable": active and due is None and self.clock_valid and not t.get("clockTrusted", True)})
            voice = {**self.voice_status, "outputError": getattr(self, "output_error", False)}
            transcript = voice.get('transcript', '')
            if is_visual_request(transcript) or (
                    voice.get('status') in ('listening', 'recognizing') and is_potential_visual_transcript(transcript)):
                voice.pop('transcript', None)
            return {"sensors": sensors, "microphone": microphone_snapshot(getattr(self,"microphone_status",None),stamp), "timers": timers,
                    "interactions": list(self.interactions), "display": dict(self.display_feedback),
                    "displayMode": self.display_mode, "textStrength": manual_strength if manual_strength is not None else self.auto_strength,
                    "voice": voice, "lastAnswer": self.store.get("last_answer"),
                    "clockValid": self.clock_valid, "network": {"lastSync": self.last_sync, "mqtt": self.mqtt_connected,
                    "mqttConnections": getattr(self,'mqtt_connections',0), "mqttDisconnects": getattr(self,'mqtt_disconnects',0)},
                    "speechStopAt": self.store.get("speech_stop_at", 0),
                    "actuator": self.actuator.status() if getattr(self,'actuator',None) else {"configured":False,"available":False},
                    "camera": self.vision_capture.status() if getattr(self, 'vision_capture', None) else {"available": False, "notice": None},
                    "audio": self.audio_status()}

    def receipt(self, cid, result):
        self.store.put("ack:"+cid, {"id": cid, "result": result})
        self.log_command('ack.queued',cid,result=result)

    def log_command(self,kind,cid,**fields):
        if not getattr(self,'root',None):return
        row={'kind':kind,'commandId':cid,'at':now_ms(),**fields}
        with self.lock:
            with (self.root/'data/commands.jsonl').open('a',encoding='utf-8') as stream:
                stream.write(json.dumps(row,ensure_ascii=False)+'\n');stream.flush()

    def execute(self, command, report=True):
        cid = command.get("id")
        if not isinstance(cid, str) or not (1 <= len(cid) <= 80):
            return {"ok": False, "reply": "指令编号无效。"}
        self.log_command('command.received',cid,action=command.get('action'),expiresAt=command.get('expiresAt',command.get('expires')))
        if command.get('action') == 'capture_vision':
            return self.vision_capture.start(command, report)
        if command.get('action') in ('play_sound', 'stop_sound'):
            return self.sound_output.request(command, report)
        with self.lock, self.store.transaction():
            if any(e['id'] == cid for e in self.interactions):
                return {'ok': True, 'pending': True, 'reply': '等待镜面确认。', 'at': now_ms()}
            # MQTT 推送和 HTTPS 同步可能送来同一个编号。
            # 如果之前已经执行，直接回传保存的结果，避免镜面或硬件再次动作。
            saved = self.store.get("command:"+cid)
            if saved:
                self.log_command('command.duplicate',cid,result=saved)
                if report:
                    self.receipt(cid, saved)
                return saved
            try:
                if command.get("expiresAt",command.get("expires",0)) < now_ms():
                    result={'ok':False,'code':'expired','reply':'指令已过期，未执行。','at':now_ms()}
                    self.store.put('command:'+cid,result)
                    if report:self.receipt(cid,result)
                    return result
                action, p = command.get("action"), command.get("params", {})
                if action=='pulse_actuator':
                    result=self.actuator.execute(command)
                    self.store.put('command:'+cid,result)
                    if report:self.receipt(cid,result)
                    self.show_answer(result['reply'])
                    return result
                timers = self.store.get("timers", [])
                if action == 'mirror_interaction':
                    if self.manual_sleep and p.get('operation') != 'stop_speech':
                        raise ValueError('镜面正在待机，请先点“唤醒镜面”。')
                    if len(self.interactions) >= 20:
                        raise ValueError('镜面操作过快，请稍后再试。')
                    if p.get('operation') not in ('click', 'scroll', 'answer_next', 'answer_previous', 'courses_down', 'courses_up', 'agenda_down', 'agenda_up', 'stop_speech'):
                        raise ValueError('镜面操作无效。')
                    if p['operation'] in ('click', 'scroll') and not all(isinstance(p.get(k), (int, float)) and 0 <= p[k] <= 1 for k in ('x', 'y')):
                        raise ValueError('点击位置无效。')
                    if p['operation'] == 'scroll' and not isinstance(p.get('delta'), (int, float)):
                        raise ValueError('滚动参数无效。')
                    self.manual_awake_until = max(self.manual_awake_until, time.monotonic()+120)
                    if p['operation'] == 'stop_speech':
                        self.stop_audio()
                        self.store.put('speech_stop_at', now_ms())
                    self.interactions.append({'id': cid, 'params': p, 'expires': command['expires']})
                    return {'ok': True, 'pending': True, 'reply': '等待镜面确认。', 'at': now_ms()}
                elif action == "create_timer":
                    seconds, title = p.get("durationSeconds"), p.get("title")
                    if not isinstance(seconds, int) or not 1 <= seconds <= 86400 or not isinstance(title, str) or not 1 <= len(title) <= 60:
                        raise ValueError("计时参数无效。")
                    absolute_due = p.get("due")
                    if absolute_due is not None:
                        if not self.clock_valid or not isinstance(absolute_due, (int, float)) or not now_ms() < absolute_due <= now_ms()+86400000:
                            raise ValueError("提醒时间已过或设备尚未校时，未建立计时。")
                        seconds = (absolute_due-now_ms())/1000
                    if sum(t["status"] == "active" for t in timers) >= 20:
                        raise ValueError("最多同时设置20个计时。")
                    t = {"id": cid, "title": title, "due": absolute_due if absolute_due is not None else now_ms()+seconds*1000, "absolute": absolute_due is not None, "status": "active", "created": now_ms(), "clockTrusted": self.clock_valid, "soundRevision": 0}
                    timers.append(t)
                    live = [x for x in timers if x["status"] in ("active", "due", "overdue")]
                    history = [x for x in timers if x["status"] not in ("active", "due", "overdue")][-80:]
                    self.store.put("timers", history+live)
                    self.monotonic_due[cid] = time.monotonic()+seconds
                    if absolute_due is not None:
                        reply = "已记下，"+dt.datetime.fromtimestamp(absolute_due/1000, ZONE).strftime("%H:%M")+"提醒你"+title+"。"
                    else:
                        reply = f"已记下，{seconds//60}分钟后提醒你{title}。" if seconds >= 60 else f"已记下，{seconds}秒后提醒你{title}。"
                elif action in ("complete_timer", "cancel_timer", "extend_timer", "reschedule_timer"):
                    t = next((t for t in timers if t["id"] == p.get("timerId") and t["status"] in ("active", "due", "overdue")), None)
                    if not t:
                        raise ValueError("这条计时已经结束。")
                    if action in ("cancel_timer", "complete_timer"):
                        t["status"] = "completed" if action == "complete_timer" else "cancelled"
                        t["closedAt"] = now_ms()
                        self.monotonic_due.pop(t["id"], None)
                        reply = "已完成，提醒已收起。" if action == "complete_timer" else "提醒已取消并收起。"
                    elif action == "reschedule_timer":
                        due = p.get("due")
                        if not self.clock_valid or not isinstance(due, (int, float)) or not now_ms() < due <= now_ms()+86400000:
                            raise ValueError("新提醒时间无效，请指定未来24小时内的时间。")
                        self.monotonic_due[t["id"]] = time.monotonic()+(due-now_ms())/1000
                        t.update(due=due, absolute=True, status="active", clockTrusted=True)
                        reply = "已改为"+dt.datetime.fromtimestamp(due/1000, ZONE).strftime("%H:%M")+"提醒你"+t["title"]+"。"
                    else:
                        seconds = p.get("durationSeconds")
                        if not isinstance(seconds, int) or not 1 <= seconds <= 86400:
                            raise ValueError("延长时间无效。")
                        mono = self.monotonic_due.get(t["id"])
                        if mono is None and t["status"] == "active":
                            raise ValueError("正在等待可信时钟，暂不能延期这条旧计时。")
                        remaining = max(0, (mono or time.monotonic())-time.monotonic())
                        self.monotonic_due[t["id"]] = time.monotonic()+remaining+seconds
                        t.update(due=now_ms()+round((remaining+seconds)*1000), absolute=False, status="active", clockTrusted=self.clock_valid)
                        reply = f"已延长{seconds//60}分钟。" if seconds >= 60 else f"已延长{seconds}秒。"
                    if action in ('extend_timer', 'reschedule_timer'):
                        t['soundRevision'] = t.get('soundRevision', 0) + 1
                    self.store.put("timers", timers)
                elif action == "set_display_mode":
                    mode = p.get("mode")
                    if mode not in ("sleep", "awake"):
                        raise ValueError("镜面状态无效。")
                    self.display_mode = mode
                    self.manual_sleep = mode == "sleep"
                    self.manual_awake_until = time.monotonic()+600 if mode == "awake" else 0
                    self.store.put("display_mode", mode)
                    reply = "镜面已唤醒。" if mode == "awake" else "镜面已进入待机。"
                elif action == "set_quiet_until":
                    until = p.get("until", 0)
                    if not isinstance(until, (int, float)) or not now_ms() <= until <= now_ms()+86400000:
                        raise ValueError("安静时段无效。")
                    self.store.put("quiet_until", until)
                    reply = "已进入安静模式，提醒仍会显示。"
                elif action == "set_text_strength":
                    if p.get("value") not in (.7, .85, 1):
                        raise ValueError("文字亮度无效。")
                    self.store.put("text_strength", p["value"])
                    reply = "文字显示已调整。"
                elif action == "calibrate_card":
                    if p.get("step") not in ("empty", "card"):
                        raise ValueError("校准步骤无效。")
                    reply = self.sensors.calibrate(p["step"])
                elif action in ("set_volume", "change_volume"):
                    value = p.get("value") if action == "set_volume" else min(100, max(0, self.store.get("volume", 20)+p.get("delta", 0)))
                    value = self.apply_volume(value)
                    reply = f"音量已设置为{value}%。"
                else:
                    raise ValueError("不支持这个操作。")
                result = {"ok": True, "reply": reply, "at": now_ms()}
            except (ValueError, TypeError, OSError, subprocess.SubprocessError) as exc:
                result = {"ok": False, "reply": str(exc)[:100], "at": now_ms()}
            self.store.put("command:"+cid, result)
            if report:
                self.receipt(cid, result)
            self.show_answer(result["reply"])
            return result

    def feedback(self, payload):
        if not isinstance(payload, dict):
            raise ValueError('镜面反馈无效。')
        with self.lock:
            if 'cameraNoticeId' in payload and getattr(self, 'vision_capture', None):
                self.vision_capture.confirm_notice(payload['cameraNoticeId'])
            if payload.get('heartbeat'):
                w, h = payload.get('width'), payload.get('height')
                if isinstance(w, int) and isinstance(h, int) and 200 <= w <= 8000 and 200 <= h <= 8000:
                    ends = payload.get('answerEnds', [])
                    valid_ends = isinstance(ends, list) and len(ends) <= 128 and all(type(n) is int and 0 < n <= 5000 and (i == 0 or n > ends[i - 1]) for i, n in enumerate(ends))
                    self.display_feedback.update(width=w, height=h, seenAt=now_ms(), answerAt=payload.get('answerAt', 0), answerIndex=payload.get('answerIndex', 0), answerEnds=ends if valid_ends else [], messageId=str(payload.get('messageId', ''))[:80])
            event = next((e for e in self.interactions if e['id'] == payload.get('id')), None)
            if not event:
                return
            result = {'ok': payload.get('ok') is True, 'reply': str(payload.get('reply', '镜面操作失败。'))[:120], 'at': now_ms()}
            if event['expires'] < now_ms():
                result.update(ok=False, reply='镜面操作已过期。')
            self.interactions.remove(event)
            self.store.put('command:'+event['id'], result)
            self.receipt(event['id'], result)
            self.display_feedback.update(lastInteraction=event['id'], lastResult=result)

    def show_answer(self, text, sources=None):
        shown = str(text)[:4096]
        self.store.put("last_answer", {"text": shown, "at": now_ms(), "sources": sources or []})
        if not self.manual_sleep:
            self.manual_awake_until = max(self.manual_awake_until, time.monotonic()+min(600, max(120, len(shown))))

    def submit_assist(self, utterance):
        # Capture remains live. Keep the newest sentence while cancelling an old turn.
        with self.lock:
            if getattr(self, 'timer_audio_active', None) is not None:
                return
            self.cancel_turn(keep_vision=True)
        vision = getattr(self, 'voice_vision', None)
        if vision is not None and vision.handle(utterance):
            return
        with self.lock:
            self.pending_assist = (utterance, self.assist_epoch)
            if getattr(self, "assist_worker_running", False):
                return
            self.assist_worker_running = True
        threading.Thread(target=self.assist_worker, daemon=True).start()

    def assist_worker(self):
        while True:
            with self.lock:
                pending = getattr(self, "pending_assist", None)
                self.pending_assist = None
                if pending is None:
                    self.assist_worker_running = False
                    return
            utterance, epoch = pending
            try:
                vision = getattr(self, 'voice_vision', None)
                if vision is not None and vision.maybe_handle_semantic(utterance, epoch):
                    continue
                self.assist(utterance, epoch)
            except Exception:
                if epoch == self.assist_epoch:
                    self.show_answer("这句话暂未完成，请查看手机处理记录。")

    def agent_answer(self, utterance, epoch):
        payload = {"text": utterance, "requestId": str(uuid.uuid4()), "draftId": self.store.get("agent_draft") if utterance.strip() in ("确认", "确定", "保存") else None}
        stop_wait = time.monotonic()+90
        while True:
            if epoch != self.assist_epoch:
                return None
            try:
                run = self.request("agent/turn", payload)
                break
            except HTTPError as exc:
                if exc.code != 409 or time.monotonic() >= stop_wait:
                    raise
                message = json.loads(exc.read(2000)).get("error", "")
                if "上一句" not in message:
                    raise ValueError(message)
                self.voice_status = {"status": "thinking", "transcript": utterance, "at": now_ms(), "progress": "正在结束上一句话，这句话已保留"}
                time.sleep(.5)
        run_id = run["id"]
        self.active_agent_run = run_id
        deadline = time.monotonic()+160
        try:
            while run.get("status") in ("queued", "running"):
                if epoch != self.assist_epoch:
                    self.request("agent/runs/"+run_id+"/cancel", {})
                    return None
                if time.monotonic() > deadline:
                    return {"reply": "仍在处理，请到手机的处理记录查看，不必重复提交。"}
                steps = run.get("steps", [])
                current = next((s for s in steps if s.get("status") in ("running", "waiting_receipt")), None)
                if current:
                    self.voice_status = {"status": "thinking", "transcript": utterance, "at": now_ms(), "agentRunId": run_id, "progress": str(current.get("clause", ""))[:100]}
                time.sleep(.5)
                run = self.request("agent/runs/"+run_id)
            draft = next((step.get("draft") for step in run.get("steps", []) if step.get("draft")), None)
            if draft:
                self.store.put("agent_draft", draft.get("id"))
            return {"reply": run.get("reply", "处理完成，请查看手机记录。"), "sources": run.get("sources", [])}
        finally:
            if getattr(self, "active_agent_run", None) == run_id:
                self.active_agent_run = None

    def assist(self, utterance, expected_epoch=None):
        from voice import local_intent
        if expected_epoch is not None and expected_epoch != self.assist_epoch:
            return
        utterance_at = now_ms()
        transcript = str(utterance)[:300]
        self.voice_status = {"status": "thinking", "transcript": transcript, "at": utterance_at}
        epoch = self.assist_epoch
        self.ack()
        try:
            sources = []
            if re.search(r"然后|并且|再帮我|同时|历史|过去|趋势|统计|联网|搜索|数据库", str(utterance)):
                if epoch != self.assist_epoch:
                    return
                answer = self.agent_answer(utterance, epoch)
                if answer is not None and epoch == self.assist_epoch:
                    self.show_answer(answer["reply"], answer.get("sources", []))
                    self.speak(answer["reply"])
                return
            quick = re.sub(r"[，,。！？!?\s]", "", str(utterance))
            for bad, good in (("身体", "声音"), ("声因", "声音"), ("生音", "声音"), ("声音音", "声音"),
                              ("音亮", "音量"), ("阴量", "音量"), ("喇叭音", "音量")):
                quick = quick.replace(bad, good)
            if re.fullmatch(r"(?:小镜)?(?:请)?(?:停一下|停下|别说了|别念了|不用说了|不要说了|停止说话|安静|闭嘴|暂停)", quick):
                self.cancel_turn()
                self.show_answer("好，停下了。")
                return
            last = self.store.get("last_answer", {}) or {}
            if re.search(r"再说一遍|再说一次|没听清|重复一下|刚才说什么", quick) and last.get("text") and "停下了" not in str(last.get("text")):
                self.show_answer(last["text"])
                self.speak(last["text"])
                return
            volume = re.search(r"(?:声音|音量|喇叭).*(大|响|高)一?点|大点声|大声点", quick)
            lower = re.search(r"(?:声音|音量|喇叭).*(小|低)一?点|小点声|小声点", quick)
            if volume or lower:
                with self.lock:
                    if epoch != self.assist_epoch:
                        return
                    value = self.apply_volume(min(100, max(5, self.store.get("volume", 25)+(5 if volume else -5))))
                    self.show_answer(f"音量已调到{value}%。")
                return
            instant = self.quick_answer(quick, utterance)
            if instant:
                self.show_answer(instant)
                self.speak(instant)
                return
            local_command, reply = local_intent(utterance, self.state()["timers"])
            if local_command:
                local_command.update(id=str(uuid.uuid4()), expires=now_ms()+30000)
                with self.lock:
                    if epoch != self.assist_epoch:
                        return
                    result = self.execute(local_command, report=False)
                reply = result["reply"]
            elif not reply:
                answer = self.agent_answer(utterance, epoch)
                if answer is None or epoch != self.assist_epoch:
                    return
                sources = answer.get('sources', [])
                reply = self.execute(answer["command"])["reply"] if answer.get("command") else answer["reply"]
            if epoch != self.assist_epoch:
                return
            self.show_answer(reply, sources)
            self.speak(reply)
        except HTTPError as exc:
            try:
                message = json.loads(exc.read(2000)).get("error", "这条指令暂未执行，请稍后再试。")
            except Exception:
                message = "这条指令暂未执行，请稍后再试。"
            if epoch == self.assist_epoch:
                self.show_answer(message)
                self.speak(message)
        except Exception:
            if epoch == self.assist_epoch:
                self.show_answer("平台暂未连接。计时功能仍可使用，长期安排请稍后保存。")
        finally:
            # 播报是另一个线程，正在说话时不要把状态刷回 ready，否则镜面上看不到"正在回答"。
            if epoch == self.assist_epoch and not self.speaking:
                self.voice_status = {"status": "ready", "transcript": transcript, "at": utterance_at}

    def quick_answer(self, quick, raw):
        # 市面上的语音助手对"几点、几号、温度、卡放好没"这类问题都是本地秒答的。
        # 这里同样不走网络：答案就在设备自己的状态里，延迟从两三秒压到零。
        sensors = self.state()["sensors"]
        card = sensors.get("card", {})
        climate = sensors.get("climate", {})
        light = sensors.get("light", {})
        if re.fullmatch(r"(?:现在|这会儿)?(?:几点了?|什么时间了?|报个?时)", quick):
            return "现在是" + dt.datetime.now(ZONE).strftime("%H点%M分") + "。"
        if re.fullmatch(r"(?:今天|现在)?(?:是)?(?:几号|什么日期|几月几号)", quick):
            now = dt.datetime.now(ZONE)
            return f"今天{now.month}月{now.day}日，星期{'一二三四五六日'[now.weekday()]}。"
        if re.fullmatch(r"(?:今天|现在)?(?:是)?(?:星期几|周几)", quick):
            return "今天星期" + "一二三四五六日"[dt.datetime.now(ZONE).weekday()] + "。"
        if re.search(r"(?:校园卡|卡)(?:放好|放了|放上|在不在|在吗|拿|带)|(?:我)?(?:拿好|带了)(?:校园)?卡", quick):
            if card.get("quality") != "ok":
                return "称重还没读到稳定数值，卡在不在暂时说不准。"
            return "校园卡放好了。" if card.get("value") == "present" else "托盘上没有校园卡。"
        if re.search(r"(?:多少度|几度|温度|湿度|冷不冷|热不热)", quick) and not re.search(r"水温|体温", quick):
            if climate.get("quality") == "ok":
                value = climate.get("value") or {}
                return f"室内{value.get('temperature')}度，湿度{value.get('humidity')}%。"
            return "温湿度刚读失败，稍等一下再看。"
        if re.search(r"(?:光线|亮度|够不够亮|暗不暗)", quick):
            if light.get("quality") == "ok":
                return f"现在光照{round(float(light.get('value') or 0))}勒克斯。"
            return "光照模块暂时没读数。"
        return None

    def quiet(self):
        if self.store.get("quiet_until", 0) > now_ms():
            return True
        settings = self.store.get("plan", {}).get("settings", {})
        t = dt.datetime.now(ZONE).strftime("%H:%M")
        a, b = settings.get("quietStart", "23:00"), settings.get("quietEnd", "07:00")
        return a <= t < b if a < b else t >= a or t < b

    def cancel_turn(self, *, keep_vision=False):
        # 用户打断：作废还在生成中的回答，并立刻停止当前播放。
        with self.lock:
            self.assist_epoch += 1
            if not keep_vision and getattr(self, 'voice_vision', None):
                self.voice_vision.cancel()
            return self.stop_audio()

    def cancel_voice_vision_capture(self, capture_id):
        return self.request('vision/voice-captures/' + capture_id, method='DELETE')

    def stop_audio(self):
        # Terminate only our currently owned synthesis/playback child, including
        # queued speech via the generation marker. Never kill unrelated audio.
        with self.audio_process_lock:
            self.audio_generation += 1
            self.speech_pending = None
            process = self.audio_process
            for process in (process, getattr(self, "tone_process", None)):
                if process is not None and process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=1)
                    except subprocess.TimeoutExpired:
                        process.kill()
            self.tone_process = None
            self.speaking = False
            self.voice_status = {**self.voice_status, "status": "ready"}
            return self.audio_generation

    def playback_route(self, force=False):
        cfg = self.config.get("speech", {})
        key = (cfg.get("playback_device"), cfg.get("playback_identity"), cfg.get("mixer_card"))
        now = time.monotonic()
        if (not force and key == getattr(self, "_playback_key", None)
                and now - getattr(self, "_playback_at", 0) < .5):
            return self._playback_route
        route = resolve_playback(self.config)
        self._playback_key, self._playback_at, self._playback_route = key, now, route
        return route

    def output_ready(self):
        # Presence means a matched playback PCM, not merely any existing card.
        return self.playback_route()["available"]

    def audio_status(self):
        route = self.playback_route()
        enabled = bool(self.config.get("speech", {}).get("enabled"))
        error = getattr(self, "output_error", False)
        return {"configured": bool(self.config.get("speech", {}).get("playback_device")),
                "enabled": enabled, "volume": self.store.get("volume", 20),
                "present": route["available"], "available": enabled and route["available"] and not error,
                "playbackDevice": route["device"],
                "reason": ("语音播报已关闭，答案在镜面显示" if not enabled else route["reason"] if not route["available"]
                           else "最近一次播放失败，文字已显示；可重试" if error else None),
                "cues": self.sound_output.status() if getattr(self, 'sound_output', None) else {"supported": False}}

    def prepare_playback(self):
        route = self.playback_route(force=True)
        if not route["available"]:
            raise ValueError(route["reason"])
        if self.config.get("speech", {}).get("mixer_control"):
            with self.lock:
                self.apply_volume(int(self.store.get("volume", 20)), route=route)
        return route

    def play_tone(self, path):
        with self.lock, self.audio_process_lock:
            if (not self.config.get("speech", {}).get("enabled") or getattr(self, "speech_private", False)
                    or self.quiet() or getattr(self, 'timer_audio_active', None) is not None):
                return
            old = getattr(self, "tone_process", None)
            if old is not None and old.poll() is None:
                return
            route = self.prepare_playback()
            self.tone_process = subprocess.Popen(["aplay", "-q", "-D", route["device"], str(path)],
                                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def voice_model(self):
        with self.tts_lock:
            if self.tts_voice is None:
                from piper.voice import PiperVoice
                model = (self.root / self.config["speech"]["model"]).resolve()
                self.tts_voice = PiperVoice.load(str(model))
            return self.tts_voice

    def warm_voice(self):
        try:
            self.voice_model()
        except Exception:
            pass

    def open_player(self, rate, generation, channels=1):
        cfg = self.config.get("speech", {})
        with self.lock, self.audio_process_lock:
            if generation != self.audio_generation or getattr(self, "speech_private", False):
                return None
            player = None
            for attempt in range(2):
                route = self.prepare_playback()
                player = subprocess.Popen(
                    ["aplay", "-q", "-D", route["device"],
                     "-t", "raw", "-f", "S16_LE", "-r", str(int(rate)), "-c", str(int(channels))],
                    stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                time.sleep(0.25)
                if player.poll() is None:
                    break
                # 设备被自己的提示音或上一句占着：等一会儿再试，别把整句话丢掉。
                player = None
                time.sleep(0.5*(attempt+1))
            if player is None:
                return None
            self.audio_process = player
            return player

    def speak_cached_prompt(self, spoken, generation):
        if spoken not in ("我在", "再见"):
            return False
        path = prompt_path(self.root, self.config, spoken)
        if path is None or not path.is_file():
            return False
        try:
            with wave.open(str(path), "rb") as source:
                if source.getsampwidth() != 2 or source.getnchannels() not in (1, 2) or not 8000 <= source.getframerate() <= 48000:
                    return False
                player = self.open_player(source.getframerate(), generation, source.getnchannels())
                if player is None:
                    return False
                written = 0
                while True:
                    data = source.readframes(4096)
                    if not data:
                        return written > 0
                    with self.audio_process_lock:
                        if generation != self.audio_generation or self.audio_process is not player:
                            return False
                        player.stdin.write(data)
                        player.stdin.flush()
                        written += len(data)
        except (OSError, ValueError, EOFError, wave.Error):
            return False

    def speak_piper(self, spoken, generation):
        # Offline path: local neural voice, used when the cloud voice is unreachable.
        voice = self.voice_model()
        rate = int(getattr(voice.config, "sample_rate", 22050))
        player = self.open_player(rate, generation)
        if player is None:
            return False
        started = time.monotonic()
        written = 0
        try:
            for chunk in voice.synthesize(spoken):
                with self.audio_process_lock:
                    if generation != self.audio_generation or self.audio_process is not player:
                        return False
                audio = chunk.audio_int16_bytes
                if audio:
                    player.stdin.write(audio)
                    player.stdin.flush()
                    written += len(audio)
                if time.monotonic() - started > 180:
                    return False
            return written > 0
        except (BrokenPipeError, ValueError, OSError):
            return False

    def speak_edge(self, spoken, cfg, generation):
        # Natural cloud voice: MP3 stream -> ffmpeg -> raw PCM -> aplay.
        import asyncio
        import socket
        import aiohttp
        import edge_tts

        rate = str(cfg.get("rate") or "-5%")
        pitch = str(cfg.get("pitch") or "+0Hz")
        voice = str(cfg.get("voice") or "zh-CN-XiaoxiaoNeural")
        sample_rate = int(cfg.get("sample_rate", 48000))
        channels = int(cfg.get("channels", 2))
        # 按声卡输出格式流式解码；限幅不自动抬高音量，也不等待响度分析窗口。
        tone = str(cfg.get("filter") or "highpass=f=90,treble=g=1.5:f=3200:w=0.6,alimiter=limit=0.9:level=0")
        player = self.open_player(sample_rate, generation, channels)
        if player is None:
            return False
        decoder = subprocess.Popen(
            ["ffmpeg", "-v", "error", "-f", "mp3", "-probesize", "32768", "-analyzeduration", "0", "-i", "pipe:0", "-af", tone, "-f", "s16le",
             "-ar", str(sample_rate), "-ac", str(channels), "pipe:1"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)

        output = {"bytes": 0, "failed": False}
        def pump():
            try:
                while True:
                    data = decoder.stdout.read(4096)
                    if not data:
                        break
                    player.stdin.write(data)
                    player.stdin.flush()
                    output["bytes"] += len(data)
            except (OSError, ValueError):
                output["failed"] = True

        pumping = threading.Thread(target=pump, daemon=True)
        pumping.start()

        async def feed():
            for family in (socket.AF_UNSPEC, socket.AF_INET):
                with self.audio_process_lock:
                    if generation != self.audio_generation or self.audio_process is not player:
                        return False
                forwarded_audio = False
                try:
                    async with aiohttp.TCPConnector(family=family) as connector:
                        async for chunk in edge_tts.Communicate(
                            spoken, voice, rate=rate, pitch=pitch, connector=connector,
                            connect_timeout=4, receive_timeout=6,
                        ).stream():
                            if chunk.get("type") != "audio":
                                continue
                            with self.audio_process_lock:
                                if generation != self.audio_generation or self.audio_process is not player:
                                    return False
                            decoder.stdin.write(chunk["data"])
                            decoder.stdin.flush()
                            forwarded_audio = True
                    return True
                except aiohttp.ClientConnectionError:
                    # Retry a connection reset without repeating any spoken audio.
                    if forwarded_audio or family == socket.AF_INET:
                        return False
                except (BrokenPipeError, ValueError):
                    return False
            return False

        ok = False
        try:
            ok = asyncio.run(feed())
        except Exception:
            ok = False
        finally:
            try:
                decoder.stdin.close()
            except Exception:
                pass
            pumping.join(timeout=30)
            try:
                if decoder.wait(timeout=10) != 0:
                    ok = False
            except Exception:
                ok = False
                if decoder.poll() is None:
                    decoder.kill()
            if pumping.is_alive():
                ok = False
                if decoder.poll() is None:
                    decoder.kill()
                pumping.join(timeout=1)
        return ok and output["bytes"] > 0 and not output["failed"] and not pumping.is_alive()

    def ack(self):
        # 收到指令后 0.1 秒内给一声轻提示，用户知道"它听见了"，不用白等网络。
        cfg = self.config.get("speech", {})
        if not cfg.get("enabled") or not cfg.get("ackBeep", True) or self.quiet() or self.speaking or getattr(self, "speech_private", False):
            return
        if not self.output_ready():
            return
        path = self.root / "data" / "ack.wav"
        try:
            if not path.exists():
                subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi",
                                "-i", "sine=frequency=1180:duration=0.05",
                                "-ar", "48000", "-ac", "2", str(path)],
                               timeout=10, check=True)
            self.play_tone(path)
        except (OSError, ValueError, subprocess.SubprocessError):
            pass

    def speak(self, text, *, on_complete=None, timer_priority=False):
        # Reminders speak with the natural cloud voice; if the network is down the
        # local Piper model still answers, so silence never means a lost reminder.
        cfg = self.config.get("speech", {})
        if not cfg.get("enabled") or self.quiet() or getattr(self, "speech_private", False):
            if on_complete:
                on_complete(False)
            return
        if not self.output_ready():
            # 没有音箱时不出声，答案仍然写进 last_answer，镜面和网页照常显示。
            self.last_spoken = read_aloud(str(text))[:4096]
            if on_complete:
                on_complete(False)
            return
        with self.audio_process_lock:
            if getattr(self, 'timer_audio_active', None) is not None and not timer_priority:
                generation = None
            else:
                generation = self.stop_audio()
                self.speech_pending = generation
        if generation is None:
            if on_complete:
                on_complete(False)
            return
        spoken = read_aloud(str(text))[:4096]
        self.speaking_text = spoken
        self.last_spoken = spoken

        def deliver():
            with self.audio_lock:
                with self.audio_process_lock:
                    if generation != self.audio_generation or getattr(self, "speech_private", False):
                        return False
                    self.speaking = True
                    self.voice_status = {**self.voice_status, "status": "speaking"}
                success = False
                began = time.monotonic()
                cached = False
                try:
                    cached = self.speak_cached_prompt(spoken, generation)
                    ok = cached
                    if not ok and str(cfg.get("engine") or "edge").lower() != "local":
                        ok = self.speak_edge(spoken, cfg, generation)
                    if not ok:
                        with self.audio_process_lock:
                            stale = self.audio_process
                            self.audio_process = None
                        if stale is not None:
                            try:
                                stale.stdin.close()
                            except Exception:
                                pass
                            if stale.poll() is None:
                                stale.kill()
                        ok = self.speak_piper(spoken, generation)
                    if not ok:
                        raise ValueError("speech failed")
                    success = True
                except Exception:
                    with self.audio_process_lock:
                        if generation == self.audio_generation:
                            self.output_error = True
                            self.voice_status = {**self.voice_status, "status": "ready"}
                finally:
                    with self.audio_process_lock:
                        player = self.audio_process
                        self.audio_process = None
                    if player is not None:
                        try:
                            player.stdin.close()
                        except Exception:
                            pass
                        try:
                            code = player.wait(timeout=60)
                            success = success and code == 0
                        except Exception:
                            if player.poll() is None:
                                player.kill()
                            success = False
                    with self.audio_process_lock:
                        current = generation == self.audio_generation
                        if current:
                            self.speech_pending = None
                            self.output_error = not success
                            self.speaking = False
                            self.speech_finished_at = time.monotonic()
                            self.voice_status["status"] = "ready"
                            if spoken in ("我在", "再见"):
                                print(json.dumps({"kind": "voice.prompt", "at": now_ms(), "prompt": spoken,
                                                  "cacheHit": cached, "success": success,
                                                  "elapsedMs": round((time.monotonic()-began)*1000)}, ensure_ascii=False), flush=True)
                return success and current

        def play():
            completed = False
            try:
                completed = deliver()
            finally:
                if on_complete:
                    on_complete(completed)

        threading.Thread(target=play, daemon=True).start()

    def alerts(self):
        with self.lock:
            timers = self.store.get("timers", [])
            changed = False
            due_messages = []
            for t in timers:
                if t["status"] != "active":
                    continue
                mono = self.monotonic_due.get(t["id"])
                if mono is None:
                    continue  # Rebooted timers wait for a trustworthy clock.
                if mono <= time.monotonic():
                    t["status"] = "overdue" if now_ms()-t["due"] > 60000 else "due"
                    changed = True
                    title = "私人提醒" if self.store.get("plan", {}).get("settings", {}).get("privacy") else t["title"]
                    if dt.datetime.fromtimestamp(t["due"]/1000, ZONE).date() == dt.datetime.now(ZONE).date():
                        due_messages.append(("时间到了，"+title+"。", t))
            if changed:
                self.store.put("timers", timers)
            for message, timer in due_messages:
                self.show_answer(message)
                self.display_mode = "awake"
                self.manual_awake_until = time.monotonic()+60
                # Do not produce fresh audio for old timeouts recovered after startup.
                window = 8 - max(0, now_ms()-timer['due'])/1000
                if window > 0:
                    key = (timer['id'], timer.get('soundRevision', 0))
                    self.timer_audio_pending[key] = (message, time.monotonic()+window)
            if self.timer_audio_pending:
                self.drain_timer_audio(timers)
        plan = self.store.get("plan", {})
        if not self.clock_valid or plan.get("validUntil", 0) < now_ms():
            return
        for t in plan.get("tasks", []):
            if t.get("done"):
                continue
            target = t.get("start") if t.get("kind") == "event" else t["due"]
            targets = [target-t.get("reminderMinutes", 30)*60000, target]
            if t.get("snoozeUntil", 0):
                targets = [max(t["snoozeUntil"], when) for when in targets]
            for when in set(targets):
                key = f"alert:{t['id']}:{when}"
                if 0 <= now_ms()-when < 120000 and not self.store.get(key):
                    self.store.put(key, True)
                    title = "有一项安排需要处理" if plan.get("settings", {}).get("privacy") or t.get("private") else t["title"]
                    self.show_answer(title+"，到提醒时间了。")
                    self.display_mode = "awake"
                    self.manual_awake_until = time.monotonic()+30
                    self.announce(title+"，到提醒时间了。", key)

    def announce(self, message, cause_id):
        output = getattr(self, 'sound_output', None)
        if output is None:
            self.speak(message)
            return
        generation = self.audio_generation
        def after(result):
            if (self.audio_generation == generation and not self.stop.is_set()
                    and result.get('code') not in ('stopped', 'audio_interrupted', 'audio_busy', 'expired', 'execution_uncertain')):
                self.speak(message)
        output.local('reminder', cause_id, callback=after)

    @staticmethod
    def is_due_timer_audio(timer, key):
        return (timer['status'] in ('due', 'overdue') and
                (timer['id'], timer.get('soundRevision', 0)) == key)

    def drain_timer_audio(self, timers):
        pending = self.timer_audio_pending
        now = time.monotonic()
        due = {(t['id'], t.get('soundRevision', 0)) for t in timers if t['status'] in ('due', 'overdue')}
        for key, (_, deadline) in list(pending.items()):
            if key not in due or now >= deadline:
                pending.pop(key)
        if self.timer_audio_active is not None or not pending or self.stop.is_set():
            return

        key = next(iter(pending))
        message, deadline = pending[key]
        cause = f'timer:{key[0]}:{key[1]}'
        output = self.sound_output
        code, _ = output.readiness()
        if code not in (None, 'audio_busy'):
            pending.pop(key)
            output.local('reminder', cause)
            return
        if output.job:
            return

        self.timer_audio_active = key
        self.timer_audio_voice_epoch += 1
        players = (self.audio_process, self.tone_process)
        if code == 'audio_busy' or any(player is not None and player.poll() is None for player in players):
            self.cancel_turn()
            if any(player is not None and player.poll() is None for player in players):
                # Do not start a second player while the old process exits.
                self.timer_audio_active = None
                return
        generation = self.audio_generation

        def done(_):
            with self.lock:
                if self.timer_audio_active == key:
                    self.timer_audio_active = None

        def can_start():
            return generation == self.audio_generation and time.monotonic() < deadline and any(
                self.is_due_timer_audio(timer, key) for timer in self.store.get('timers', []))

        def after_tone(result):
            with self.lock:
                if result.get('deferred'):
                    done(False)
                    return
                if key not in pending or self.stop.is_set() or not can_start():
                    pending.pop(key, None)
                    done(False)
                    return
                pending.pop(key)
                if generation != self.audio_generation or result.get('code') not in ('played', 'audio_failed', 'audio_timeout'):
                    done(False)
                    return
                try:
                    self.speak(message, on_complete=done, timer_priority=True)
                except Exception:
                    done(False)
                    raise

        result = output.local('reminder', cause, callback=after_tone, defer_busy=True, can_start=can_start,
                              timer_priority=True)
        if result.get('deferred'):
            done(False)
        elif not result.get('pending') and key in pending:
            # A durable cached result does not invoke the callback or repeat playback.
            pending.pop(key)
            done(False)

    def loop(self):
        while not self.stop.is_set():
            self.alerts()
            pir = self.sensors.snapshot().get("pir", {})
            # 镜面只用有效的 PIR 读数更新自动待机状态，预热或旧数据会跳过。
            if pir.get("quality") == "ok":
                # 信号从未触发变成触发时，取消手动待机，让新一次移动能唤醒镜面。
                if pir["value"] and not self.pir_last:
                    self.manual_sleep = False
                self.pir_last = pir["value"]
                if not self.manual_sleep:
                    # 空闲足够久且手动唤醒保护时间已结束，才切到待机。
                    idle = time.monotonic()-self.sensors.motion_at > self.config.get("display_idle_seconds", 90)
                    self.display_mode = "sleep" if idle and time.monotonic() > self.manual_awake_until else "awake"
            self.stop.wait(.1)

    def queue_receipts(self):
        # Read only committed ACKs, then durably stage independently of HTTP.
        with self.store.lock:
            rows = self.store.db.execute("SELECT k,v FROM kv WHERE k LIKE 'ack:%'").fetchall()
        for key, raw in rows:
            ack = json.loads(raw)
            if ack:
                self.outbox.append("acks", {"commandId": ack["id"], "result": ack["result"]}, "ok" if ack["result"].get("ok") else "error", source_key=key)
                # Outbox COMMIT precedes source clearing; sourceKey dedups crash retries.
                self.store.put(key, None)

    @staticmethod
    def sensor_signature(key, reading):
        return (reading.get("quality"), reading.get("value") if key in ("pir", "card") else None)

    def sensor_upload_paused(self):
        return time.monotonic() < self._sensor_upload_after

    def publish_mqtt(self, channel, frame):
        if is_sensor_history(channel, frame) and self.sensor_upload_paused():
            return
        client = self.mqtt
        if self.mqtt_connected and client is not None:
            client.publish("campus/"+self.config["device_id"]+"/"+channel,
                           json.dumps(frame, ensure_ascii=False), qos=1, retain=False)

    def stage_sample(self, channel, fields, quality="ok"):
        # 先在本地发送队列保存采样并分配序号，断网时仍有记录可补传。
        frame = self.outbox.append(channel, fields, quality)
        # 正常推送仍要等云端回执，回执确认入库后才清除这条待发记录。
        self.publish_mqtt(channel, frame)

    def sample_loop(self):
        """Persist samples before sending, without waiting for HTTPS synchronization."""
        next_heartbeat = next_snapshot = 0
        last_attempt = float("-inf")
        previous, previous_mode = {}, None
        while not self.stop.is_set():
            now = time.monotonic()
            if now - last_attempt < .35:
                self.stop.wait(.1)
                continue
            try:
                readings = self.sensors.snapshot()
                changed = self.display_mode != previous_mode or any(
                    previous.get(key) != self.sensor_signature(key, reading)
                    for key, reading in readings.items()
                )
                if now >= next_snapshot or changed:
                    last_attempt, next_snapshot = now, now + 1
                    if self.outbox.can_record_sensors():
                        state = self.state()
                        self.stage_sample("telemetry", {"bootId": self.boot_id,
                            "planVersion": self.store.get("plan", {}).get("version", 0), "state": state})
                        previous_mode = state["displayMode"]
                        for key, reading in state["sensors"].items():
                            signature = self.sensor_signature(key, reading)
                            if previous.get(key) != signature:
                                self.stage_sample("events", {"type": "sensor.changed", "sensor": key,
                                    "reading": reading}, reading.get("quality", "error"))
                                previous[key] = signature
                if now >= next_heartbeat:
                    next_heartbeat = now + 10
                    self.stage_sample("status", {"bootId": self.boot_id, "online": True, "cache": self.outbox.counts(),
                        "sensorHistoryPaused": self.outbox.sensor_history_paused})
            except Exception as error:
                last_attempt = now
                print(json.dumps({"kind": "sample.error", "at": now_ms(), "reason": str(error)}, ensure_ascii=False), flush=True)
            self.stop.wait(.1)

    def sensor_retention_loop(self):
        prepared = False
        delay, deleted = 30, 0
        while not self.stop.wait(delay):
            delay = 900
            if not self.clock_valid:
                delay = 60
                continue
            try:
                if not prepared:
                    self.outbox.prepare_sensor_retention()
                    prepared = True
                removed = self.outbox.prune_confirmed_sensors(now_ms() - 7 * 86400000)
                deleted += removed
                if removed >= 300:
                    delay = .25
                elif deleted:
                    print(json.dumps({'kind': 'sensor.retention', 'deleted': deleted}), flush=True)
                    deleted = 0
            except sqlite3.Error as error:
                print(json.dumps({'kind': 'sensor.retention.error', 'error': str(error)}), flush=True)
                delay = 60

    def network_loop(self):
        last_clock_check = 0
        while not self.stop.is_set():
            if time.monotonic()-last_clock_check > 30:
                last_clock_check = time.monotonic()
                self.clock_valid = self.clock_check()
                if self.clock_valid:
                    with self.lock, self.store.transaction():
                        timers = self.store.get("timers", [])
                        stamp, mono = now_ms(), time.monotonic()
                        for t in timers:
                            if t["status"] != "active":
                                continue
                            if t["id"] not in self.monotonic_due and t.get("clockTrusted", True):
                                self.monotonic_due[t["id"]] = mono+max(0, (t["due"]-stamp)/1000)
                            if t.get("absolute", False):
                                self.monotonic_due[t["id"]] = mono+max(0, (t["due"]-stamp)/1000)
                                t["clockTrusted"] = True
                            elif t["id"] in self.monotonic_due:
                                t.update(due=stamp+round(max(0, self.monotonic_due[t["id"]]-mono)*1000), clockTrusted=True)
                        self.store.put("timers", timers)
            try:
                self.queue_receipts()
            except Exception as error:
                print(json.dumps({"kind": "receipt.queue.error", "at": now_ms(), "reason": str(error)}), flush=True)
            if self.mqtt_connected:
                for channel, payload in self.outbox.pending(include_sensor_history=not self.sensor_upload_paused()):
                    self.publish_mqtt(channel, payload)
            try:
                response = self.request("sync")
                self._sensor_upload_after = time.monotonic() + 15 if response.get('sensorHistoryPaused') is True else 0
                self.save_plan(response["plan"])
                if self.config['platform_url'].startswith('https://'):
                    self.last_https_sync = time.monotonic()
                for command in response["commands"]:
                    self.log_command('command.transport', command.get('id'), transport='https-sync' if self.config['platform_url'].startswith('https:') else 'http-sync')
                    self.execute(command)
                for channel, payload in self.outbox.pending(include_sensor_history=not self.sensor_upload_paused()):
                    if is_sensor_history(channel, payload) and self.sensor_upload_paused():
                        continue
                    self.publish_mqtt(channel, payload)
                    try:
                        receipt = self.request("ack" if channel == "acks" else channel, payload)
                        if receipt.get('reason') == 'storage_low':
                            self._sensor_upload_after = time.monotonic() + 15
                        else:
                            self.outbox.confirm(receipt)
                    except HTTPError as error:
                        if error.code in (400,404,409,413):
                            self.outbox.reject({"deviceId": payload["deviceId"], "ackSeq": payload["seq"], "code": error.code, "reason": str(error)})
                        else:
                            raise
            except Exception as error:
                # 网络异常必须留痕：过去这里静默吞掉，切云端失败时完全看不到原因。
                stamp = now_ms()
                if stamp-getattr(self, "sync_error_at", 0) > 15000:
                    self.sync_error_at = stamp
                    print(json.dumps({"kind": "sync.error", "at": stamp,
                                      "reason": type(error).__name__+": "+str(error)[:300]}, ensure_ascii=False), flush=True)
            self.stop.wait(1)

    def view(self):
        plan = self.store.get("plan", {})
        settings = plan.get("settings", {})
        now, courses = now_ms(), []
        semester = settings.get("semesterStart")
        for c in plan.get("courses", []):
            if c.get("source") == "ics":
                courses.append({**c, "instanceId": c["id"]})
            elif semester:
                base = int(dt.datetime.fromisoformat(semester).replace(tzinfo=ZONE).timestamp()*1000)
                for week in c["weeks"]:
                    start = base+((week-1)*7+c["weekday"]-1)*86400000+c["start"]*60000
                    courses.append({**c, "startAt": start, "endAt": start+(c["end"]-c["start"])*60000, "instanceId": f"{c['id']}:{week}"})
        changes = {o["id"]: o for o in plan.get("overrides", [])}
        courses = [{**c, **changes.get(c["instanceId"], {})} for c in courses]
        courses = [c for c in courses if not c.get("cancelled")]
        begin = int(dt.datetime.now(ZONE).replace(hour=0, minute=0, second=0, microsecond=0).timestamp()*1000)
        end = begin+86400000
        today_courses = sorted([{**c, "status": "ended" if c["endAt"] <= now else "ongoing" if c["startAt"] <= now else "upcoming"} for c in courses if begin <= c["startAt"] < end], key=lambda c:c["startAt"])
        today_agenda = []
        for t in plan.get("tasks", []):
            include = t.get("start", 0) < end and t["due"] > begin if t.get("kind") == "event" else begin <= t["due"] < end
            if include:
                if t.get("done"):
                    status = "done"
                elif t.get("kind") == "event":
                    status = "ended" if t["due"] <= now else "ongoing" if t["start"] <= now else "upcoming"
                else:
                    status = "overdue" if t["due"] < now else "upcoming"
                today_agenda.append({**t, "title": "私人安排" if settings.get("privacy") or t.get("private") else t["title"], "status": status})
        today_agenda.sort(key=lambda t:t.get("start") or t["due"])
        upcoming = min((c for c in courses if now <= c["startAt"] < now+7*86400000), key=lambda c:c["startAt"], default=None)
        if upcoming:
            upcoming = {**upcoming, "departure": upcoming["startAt"]-(settings.get("walkMinutes", 10)+settings.get("bufferMinutes", 5))*60000}
        deadlines = sorted([t for t in plan.get("tasks", []) if not t.get("done") and t.get("kind") == "task"], key=lambda t:t["due"])[:2]
        deadlines = [{**t, "title": "私人待办" if settings.get("privacy") or t.get("private") else t["title"]} for t in deadlines]
        state, reminders = self.state(), []
        earlier_agenda = sorted([{**t, "title": "私人安排" if settings.get("privacy") or t.get("private") else t["title"], "status": "overdue"} for t in plan.get("tasks", []) if not t.get("done") and t["due"] < begin], key=lambda t:t["due"])
        live_timers = sorted([t for t in state["timers"] if t["status"] in ("active", "due", "overdue")], key=lambda t:t["due"])
        completed_today = [{**t, "title": "私人安排" if settings.get("privacy") or t.get("private") else t["title"], "status": "done"} for t in plan.get("tasks", []) if t.get("done") and not t.get("cancelled") and begin <= (t.get("completedAt") or t["due"]) < end]
        grouped_timers = {"todayTimers": [t for t in live_timers if begin <= t["due"] < end], "earlierTimers": [t for t in live_timers if t["due"] < begin], "futureTimers": [t for t in live_timers if t["due"] >= end], "timerHistory": sorted([t for t in state["timers"] if t["status"] in ("completed", "cancelled")], key=lambda t:t.get("closedAt", t["due"]), reverse=True)[:80]}
        if settings.get("privacy"):
            grouped_timers = {k:[{**t, "title": "私人提醒"} for t in v] for k,v in grouped_timers.items()}
        brief = departure_brief(upcoming, settings, state, plan.get("weather"), now, plan.get("departureDismissed"))
        if brief:
            reminders.append({"text": brief["text"], "reason": "出门前检查"})
        if settings.get("privacy"):
            state["timers"] = [{**t, "title": "私人提醒"} for t in state["timers"]]
        weather = plan.get("weather")
        if weather and now-weather["at"] > 1800000:
            weather = None
        messages = [m for m in plan.get("messages", []) if not m.get("read") and m.get("expires", 0) > now]
        digest = plan.get("notificationDigest") or {}
        digest_at = digest.get("at", 0)
        visible_ids = {m["id"] for m in messages}
        events = []
        if not settings.get("privacy") and isinstance(digest_at, (float, int)) and 0 <= now - digest_at < 45 * 60000:
            events = [event for event in digest.get("events", [])
                      if event.get("sourceIds") and visible_ids.issuperset(event["sourceIds"])]
        notification_digest = {"at": digest_at, "events": events} if events else None
        return {"departure": brief, "now": now, "version": plan.get("version", 0), "settings": settings, "next": upcoming, "todayCourses": today_courses, "todayAgenda": today_agenda, "earlierAgenda": earlier_agenda, "completedToday": completed_today, **grouped_timers, "deadlines": deadlines, "deviceFresh": True, "device": state, "reminders": reminders[:2], "weather": weather, "answer": plan.get("lastAnswer"), "messages": messages, "notificationDigest": notification_digest}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", default="config.json")
    args = parser.parse_args()
    root = Path(__file__).resolve().parent
    config = json.loads(Path(args.config).read_text(encoding="utf-8"))
    if len(config.get("device_token", "")) != 64:
        raise SystemExit("设备凭据尚未配置；未启动GPIO和录音")
    service = Edge(config, root)
    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            if self.path != '/display-feedback' or self.headers.get('Origin'):
                self.send_error(403)
                return
            try:
                n = int(self.headers.get('Content-Length', '0'))
                if not 1 <= n <= 2000:
                    raise ValueError()
                service.feedback(json.loads(self.rfile.read(n)))
                self.send_response(204)
                self.end_headers()
            except (ValueError, TypeError):
                self.send_error(400)
        def do_GET(self):
            if self.path != "/state":
                self.send_error(404)
                return
            data = json.dumps(service.view(), ensure_ascii=False).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        def log_message(self, *args):
            pass
    server = ThreadingHTTPServer(("127.0.0.1", config.get("local_port", 8770)), Handler)
    try:
        print("小镜设备服务已启动；设备凭据不输出；本地镜面接口仅监听回环地址", flush=True)
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        service.stop.set()
        service.sound_output.close()
        service.voice_vision.cancel()
        service.vision_capture.close()
        service.sensors.close()
        service.actuator.close_gpio()
        if service.mqtt:
            service.mqtt.disconnect()
            service.mqtt.loop_stop()
        server.server_close()


if __name__ == "__main__":
    main()

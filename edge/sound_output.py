"""Local speaker cues, with durable at-most-once playback and completion receipts."""
import array
import hashlib
import json
import math
import os
import re
import subprocess
import sys
import threading
import time
import wave


RATE = 48000
PRESETS = {
    'notification': ((880, .10), (0, .06), (1174, .14)),
    'reminder': ((660, .16), (0, .07), (880, .16), (0, .12), (1046, .20)),
    'alert': ((1046, .18), (0, .09), (784, .18), (0, .09)) * 4,
}
LABELS = {'notification': '提示音', 'reminder': '提醒音', 'alert': '告警音'}


def now_ms():
    return time.time_ns() // 1_000_000


def cue_file(root, name):
    """Render only known presets; no network, shell, or user-supplied file paths."""
    notes = PRESETS[name]
    folder = root / 'data' / 'sound-cues'
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / ('v1-' + name + '.wav')
    frames = sum(round(RATE * duration) for _, duration in notes)
    if path.exists():
        try:
            with wave.open(str(path), 'rb') as stream:
                if (stream.getnchannels(), stream.getsampwidth(), stream.getframerate(), stream.getnframes()) == (2, 2, RATE, frames):
                    return path
        except (OSError, EOFError, wave.Error):
            pass
    pcm = array.array('h')
    for frequency, duration in notes:
        count = round(RATE * duration)
        for index in range(count):
            envelope = min(1., index / (RATE * .008), (count - 1 - index) / (RATE * .015))
            sample = round(32767 * .23 * envelope * math.sin(2 * math.pi * frequency * index / RATE)) if frequency else 0
            pcm.extend((sample, sample))
    if sys.byteorder != 'little':
        pcm.byteswap()
    temporary = path.with_suffix('.tmp')
    with wave.open(str(temporary), 'wb') as stream:
        stream.setnchannels(2)
        stream.setsampwidth(2)
        stream.setframerate(RATE)
        stream.writeframes(pcm.tobytes())
    os.replace(temporary, path)
    return path


class SoundOutput:
    def __init__(self, edge):
        self.edge = edge
        self.job = None
        self.worker = None
        self.last = edge.store.get('sound:last')

    def readiness(self, *, timer_priority=False):
        edge = self.edge
        if not edge.config.get('speech', {}).get('enabled'):
            return 'audio_disabled', '音箱播报已关闭。'
        if not edge.output_ready():
            return 'audio_unavailable', '没有匹配的音箱播放通道。'
        if getattr(edge, 'speech_private', False):
            return 'audio_privacy', '隐私模式下未播放，提醒仍会显示。'
        if edge.quiet():
            return 'audio_quiet', '勿扰时段内未播放，提醒仍会显示。'
        if edge.store.get('volume', 20) == 0:
            return 'audio_muted', '音量为0，未播放。'
        if not timer_priority and getattr(edge, 'timer_audio_active', None) is not None:
            return 'audio_busy', '正在播报计时提醒，请稍后播放。'
        own_playback = self.job and self.job.get('process') is not None and self.job['process'] is edge.tone_process
        if ((edge.speaking and not own_playback) or getattr(edge, 'speech_pending', None) is not None
                or (not timer_priority and edge.voice_status.get('status') in ('listening', 'recognizing', 'thinking'))):
            return 'audio_busy', '正在进行语音对话，请稍后播放。'
        return None, None

    def status(self):
        with self.edge.lock:
            if self.job and self.job.get('cleanup_failed') and self.job['process'].poll() is not None:
                self.release(self.job, self.job['process'])
            code, reason = self.readiness()
            hardware = self.edge.config.get('speech', {}).get('enabled') and self.edge.output_ready()
            job = self.job
            return {'supported': True, 'available': bool(hardware), 'playing': bool(job),
                    'commandId': job['id'] if job else None, 'sound': job['sound'] if job else None,
                    'blockedCode': code, 'blockedReason': reason, 'lastResult': self.last,
                    'presets': list(PRESETS)}

    def result(self, cid, ok, code, reply, **fields):
        return {'ok': ok, 'code': code, 'reply': reply, 'commandId': cid, 'at': now_ms(), **fields}

    def finish(self, command, digest, result, report, callback=None):
        edge, cid = self.edge, command['id']
        with edge.lock, edge.store.transaction():
            edge.store.put('sound:' + cid, {'digest': digest, 'result': result})
            if report:
                edge.store.put('command:' + cid, result)
                edge.receipt(cid, result)
            else:
                edge.outbox.append('events', {'type': 'sound', 'causeId': command.get('causeId'),
                                             'soundId': cid, 'result': result},
                                   'ok' if result['ok'] else 'error', source_key='sound:' + cid)
            self.last = result
            edge.store.put('sound:last', result)
            edge.log_command('sound.finished', cid, result=result)
        if callback:
            try:
                callback(result)
            except Exception as error:
                edge.log_command('sound.announcement_failed', cid, errorType=type(error).__name__)
        return result

    def request(self, command, report=True, callback=None, *, defer_busy=False, can_start=None, timer_priority=False):
        edge, cid = self.edge, command.get('id')
        action, params = command.get('action'), command.get('params')
        if (not isinstance(cid, str) or not re.fullmatch(r'[A-Za-z0-9_-]{8,80}', cid)
                or action not in ('play_sound', 'stop_sound') or not isinstance(params, dict)):
            return self.result(cid, False, 'audio_invalid', '声音指令格式无效。')
        if ((action == 'play_sound' and (set(params) != {'sound'} or params.get('sound') not in PRESETS))
                or (action == 'stop_sound' and (set(params) != {'targetCommandId'}
                    or not isinstance(params.get('targetCommandId'), str)
                    or not re.fullmatch(r'[A-Za-z0-9_-]{8,80}', params['targetCommandId'])))):
            return self.result(cid, False, 'audio_invalid', '声音指令参数无效。')
        digest = hashlib.sha256(json.dumps({'action': action, 'params': params}, sort_keys=True).encode()).hexdigest()
        with edge.lock:
            previous = edge.store.get('sound:' + cid)
            if previous:
                if previous['digest'] != digest:
                    return self.result(cid, False, 'command_conflict', '同一编号不能更换声音操作。')
                if previous.get('result'):
                    if report:
                        edge.receipt(cid, previous['result'])
                    return previous['result']
                pending = self.job and (self.job['id'] == cid or any(c['id'] == cid for c, _ in self.job['stops']))
                if pending:
                    return {'ok': True, 'pending': True, 'commandId': cid}
                return self.finish(command, digest, self.result(cid, False, 'execution_uncertain',
                                   '设备重启，前次声音结果未确认，未重复播放。'), report)
            expires = command.get('expiresAt', command.get('expires'))
            readiness = None
            if defer_busy and action == 'play_sound' and type(expires) is int and expires > now_ms() and edge.clock_valid:
                readiness = self.readiness(timer_priority=timer_priority)
                code, _ = readiness
                if (code == 'audio_busy' or (not code and self.job)) and not edge.store.get('sound-cancel:' + cid):
                    return {'ok': False, 'deferred': True, 'code': 'audio_busy', 'commandId': cid}
            edge.store.put('sound:' + cid, {'digest': digest, 'started': True})
            if type(expires) is not int or expires <= now_ms() or not edge.clock_valid:
                return self.finish(command, digest, self.result(cid, False, 'expired', '指令已过期或设备尚未校时，未播放。'), report, callback)
            if action == 'stop_sound':
                target = params['targetCommandId']
                # A stop delivered before its play permanently cancels that ID.
                edge.store.put('sound-cancel:' + target, True)
                if not self.job or self.job['id'] != target:
                    return self.finish(command, digest, self.result(cid, True, 'stopped',
                                       '指定声音已结束或已取消，不会延迟播放。', stoppedCommandId=target), report)
                self.job['stops'].append((command, digest))
                self.job['cancel'].set()
                if self.job.get('cleanup_failed') and not self.job.get('retrying_stop'):
                    self.job['retrying_stop'] = True
                    self.worker = threading.Thread(target=self.retry_stop, args=(self.job,), daemon=True)
                    self.worker.start()
                return {'ok': True, 'pending': True, 'commandId': cid}
            if edge.store.get('sound-cancel:' + cid):
                return self.finish(command, digest, self.result(cid, False, 'stopped', '这次声音已被取消，未播放。'), report, callback)
            code, reason = self.readiness() if readiness is None else readiness
            if code or self.job:
                return self.finish(command, digest, self.result(cid, False, code or 'audio_busy', reason or '已有声音正在播放。'), report, callback)
            self.job = {'id': cid, 'sound': params['sound'], 'expires': expires, 'cancel': threading.Event(),
                        'stops': [], 'process': None, 'generation': edge.audio_generation,
                        'defer_busy': defer_busy, 'can_start': can_start, 'timer_priority': timer_priority}
            self.worker = threading.Thread(target=self.run, args=(self.job, command, digest, report, callback), daemon=True)
            self.worker.start()
            return {'ok': True, 'pending': True, 'commandId': cid}

    @staticmethod
    def terminate(process):
        if process is None or process.poll() is not None:
            return
        process.terminate()
        try:
            process.wait(timeout=.4)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=.4)

    def release(self, job, process):
        # Called under edge.lock. Never release ownership of a still-running child.
        if process is not None and process.poll() is None:
            job['cleanup_failed'] = True
            return False
        with self.edge.audio_process_lock:
            if process is not None and self.edge.tone_process is process:
                self.edge.tone_process = None
                if self.edge.audio_generation == job['generation']:
                    self.edge.speaking = False
                self.edge.speech_finished_at = time.monotonic()
            if self.job is job:
                self.job = None
        return True

    def retry_stop(self, job):
        try:
            self.terminate(job['process'])
        except (OSError, subprocess.SubprocessError):
            pass
        with self.edge.lock:
            stopped = job['process'].poll() is not None
            job['retrying_stop'] = False
            stops = list(job['stops'])
            job['stops'].clear()
            for command, digest in stops:
                self.finish(command, digest, self.result(command['id'], stopped, 'stopped' if stopped else 'audio_stop_failed',
                            '指定声音已停止。' if stopped else '播放器未能停止，请重试停止或检查设备。', stoppedCommandId=job['id']), True)
            self.release(job, job['process'])

    def run(self, job, command, digest, report, callback):
        edge, process, began = self.edge, None, None
        result = None
        try:
            path = cue_file(edge.root, job['sound'])
            with edge.lock, edge.audio_process_lock:
                code, reason = self.readiness(timer_priority=job['timer_priority'])
                if job['cancel'].is_set() or (job['can_start'] and not job['can_start']()):
                    result = self.result(job['id'], False, 'stopped', '声音已停止。')
                elif edge.stop.is_set() or now_ms() >= job['expires']:
                    result = self.result(job['id'], False, 'expired', '声音已过期，未播放。')
                elif code:
                    result = self.result(job['id'], False, code, reason)
                elif edge.tone_process is not None and edge.tone_process.poll() is None:
                    result = self.result(job['id'], False, 'audio_busy', '另一段提示音正在播放。')
                else:
                    route = edge.prepare_playback()
                    process = subprocess.Popen(['aplay', '-q', '-D', route['device'], str(path)],
                                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    job['process'] = edge.tone_process = process
                    edge.speaking = True
                    began = now_ms()
                    edge.log_command('sound.started', job['id'], sound=job['sound'], playbackDevice=route['device'])
            deadline = time.monotonic() + 5
            while result is None:
                with edge.lock:
                    code, reason = self.readiness(timer_priority=job['timer_priority'])
                    interrupted = (edge.audio_generation != job['generation'] or edge.stop.is_set())
                if job['cancel'].is_set() or interrupted or code or now_ms() >= job['expires']:
                    self.terminate(process)
                    result = self.result(job['id'], False, 'stopped' if job['cancel'].is_set() else code or 'audio_interrupted',
                                         '声音已停止。' if job['cancel'].is_set() else reason or '播放被中断，未确认完整播完。')
                elif time.monotonic() >= deadline:
                    self.terminate(process)
                    result = self.result(job['id'], False, 'audio_timeout', '播放器超时，已停止本次声音。')
                else:
                    try:
                        code = process.wait(timeout=.03)
                        result = self.result(job['id'], code == 0, 'played' if code == 0 else 'audio_failed',
                                             LABELS[job['sound']] + '已播放完成。' if code == 0 else '播放器未正常完成，未确认出声。')
                    except subprocess.TimeoutExpired:
                        pass
        except (OSError, ValueError, subprocess.SubprocessError, wave.Error) as error:
            result = self.result(job['id'], False, 'audio_failed', '声音播放失败，请检查音箱连接。', errorType=type(error).__name__)
        finally:
            try:
                self.terminate(process)
            except (OSError, subprocess.SubprocessError):
                result = self.result(job['id'], False, 'audio_failed', '播放器停止失败，请检查设备。')
            with edge.lock, edge.audio_process_lock:
                stopped = process is None or process.poll() is not None
                stops = list(job['stops'])
                job['stops'].clear()
                if result is None:
                    result = self.result(job['id'], False, 'audio_failed', '本次声音结果未确认。')
                result.update(sound=job['sound'], startedAt=began, finishedAt=now_ms(),
                              durationMs=round(sum(d for _, d in PRESETS[job['sound']]) * 1000))
                if result['code'] in ('played', 'audio_failed', 'audio_timeout'):
                    edge.output_error = not result['ok']
                if job['defer_busy'] and began is None and result['code'] == 'audio_busy':
                    # The voice can become busy after reserving the worker but before playback.
                    edge.store.put('sound:' + job['id'], None)
                    result['deferred'] = True
                else:
                    # Commit terminal results before making the job unavailable to retries.
                    self.finish(command, digest, result, report)
                for stop, stop_digest in stops:
                    self.finish(stop, stop_digest, self.result(stop['id'], stopped, 'stopped' if stopped else 'audio_stop_failed',
                                '指定声音已停止。' if stopped else '播放器未能停止，请重试停止或检查设备。', stoppedCommandId=job['id']), True)
                self.release(job, process)
            if callback:
                try:
                    callback(result)
                except Exception as error:
                    edge.log_command('sound.announcement_failed', job['id'], errorType=type(error).__name__)

    def local(self, sound, cause_id, callback=None, *, defer_busy=False, can_start=None, timer_priority=False):
        cid = 'sound-local-' + hashlib.sha256(cause_id.encode()).hexdigest()[:24]
        return self.request({'id': cid, 'action': 'play_sound', 'params': {'sound': sound},
                             'expiresAt': now_ms() + 5000, 'causeId': cause_id},
                            report=False, callback=callback, defer_busy=defer_busy, can_start=can_start,
                            timer_priority=timer_priority)

    def close(self):
        with self.edge.lock:
            if self.job:
                self.job['cancel'].set()
            worker = self.worker
        if worker:
            worker.join(timeout=2)

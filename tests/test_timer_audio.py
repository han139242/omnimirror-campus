"""Verify timer speech arbitration with the real edge store and sound player logic."""
import hashlib
import json
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'edge'))
from edge_service import Edge, Storage, now_ms
from sound_output import SoundOutput
from voice import Voice


class TimerAudioTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        edge = self.edge = Edge.__new__(Edge)
        edge.root = Path(directory.name)
        edge.store = Storage(edge.root / 'edge.sqlite')
        self.addCleanup(edge.store.db.close)
        edge.lock = threading.RLock()
        edge.audio_process_lock = threading.RLock()
        edge.stop = threading.Event()
        edge.timer_audio_pending = {}
        edge.timer_audio_active = None
        edge.timer_audio_voice_epoch = 0
        edge.monotonic_due = {}
        edge.audio_generation = 0
        edge.assist_epoch = 0
        edge.speech_pending = None
        edge.speaking = edge.speech_private = False
        edge.clock_valid = True
        edge.voice_status = {'status': 'ready'}
        edge.tone_process = None
        edge.audio_process = None
        edge.config = {'speech': {'enabled': True}}
        edge.quiet = lambda: False
        edge.output_ready = lambda: True
        edge.prepare_playback = lambda: {'device': 'speaker-fixture'}
        self.shown, self.spoken, self.events = [], [], []
        edge.show_answer = self.shown.append
        edge.speak = lambda message, *, on_complete, timer_priority=False: self.spoken.append((message, on_complete))
        edge.log_command = lambda *args, **kwargs: None
        edge.outbox = SimpleNamespace(append=lambda channel, data, *args, **kwargs: self.events.append((channel, data)))
        edge.sound_output = SoundOutput(edge)
        self.addCleanup(edge.sound_output.close)
        player = SimpleNamespace(poll=lambda: 0, wait=lambda **_: 0)
        self.popen = self.enterContext(patch('sound_output.subprocess.Popen', return_value=player))

    def timer(self, timer_id='timer-one', *, due=None):
        timer = {'id': timer_id, 'title': timer_id, 'status': 'active',
                 'due': now_ms() if due is None else due, 'soundRevision': 0}
        self.edge.store.put('timers', self.edge.store.get('timers', []) + [timer])
        self.edge.monotonic_due[timer_id] = time.monotonic() - 1

    def finish_tone(self):
        worker = self.edge.sound_output.worker
        self.assertIsNotNone(worker)
        worker.join(2)
        self.assertFalse(worker.is_alive())

    def result(self, timer_id):
        cause = f'timer:{timer_id}:0'
        key = 'sound:sound-local-' + hashlib.sha256(cause.encode()).hexdigest()[:24]
        return self.edge.store.get(key)

    def test_listening_timer_interrupts_immediately_and_plays_only_once(self):
        edge = self.edge
        self.timer()
        edge.voice_status = {'status': 'listening'}
        edge.alerts()
        self.assertEqual(self.shown, ['时间到了，timer-one。'])
        self.assertEqual(edge.store.get('timers')[0]['status'], 'due')
        self.assertEqual(edge.voice_status['status'], 'ready')
        self.assertEqual(edge.assist_epoch, 1)
        self.assertEqual(edge.timer_audio_voice_epoch, 1)
        self.finish_tone()
        self.assertEqual(self.result('timer-one')['result']['code'], 'played')
        self.assertEqual(len(self.spoken), 1)
        self.assertEqual(self.spoken[0][0], '时间到了，timer-one。')
        self.spoken[0][1](True)
        edge.alerts()
        self.popen.assert_called_once()
        self.assertEqual(len(self.spoken), 1)

    def test_current_speech_player_exits_before_timer_beep(self):
        edge = self.edge
        self.timer()
        order = []
        edge.speaking = True
        edge.audio_process = SimpleNamespace(poll=lambda: -15 if order else None,
                                             terminate=lambda: order.append('stop speech'),
                                             wait=lambda **_: order.append('speech exited'))
        original = self.popen.return_value
        self.popen.side_effect = lambda *_, **__: (order.append('start timer beep'), original)[1]
        edge.alerts()
        self.finish_tone()
        self.assertEqual(order, ['stop speech', 'speech exited', 'start timer beep'])
        self.assertEqual([message for message, _ in self.spoken], ['时间到了，timer-one。'])

    def test_two_due_timers_wait_for_previous_speech(self):
        edge = self.edge
        self.timer('first')
        self.timer('second')
        edge.alerts()
        self.finish_tone()
        edge.alerts()
        self.popen.assert_called_once()
        self.assertEqual([message for message, _ in self.spoken], ['时间到了，first。'])
        self.spoken[0][1](True)
        edge.alerts()
        self.finish_tone()
        self.assertEqual(self.popen.call_count, 2)
        self.assertEqual([message for message, _ in self.spoken], ['时间到了，first。', '时间到了，second。'])

    def test_completed_cancelled_and_expired_timers_do_not_play_after_busy(self):
        edge = self.edge
        edge.sound_output.job = {'id': 'existing-remote-tone'}
        for timer_id in ('completed', 'cancelled', 'expired'):
            self.timer(timer_id)
        edge.alerts()
        timers = edge.store.get('timers')
        timers[0]['status'], timers[1]['status'] = 'completed', 'cancelled'
        edge.store.put('timers', timers)
        key = ('expired', 0)
        message, _ = edge.timer_audio_pending[key]
        edge.timer_audio_pending[key] = (message, time.monotonic() - 1)
        edge.sound_output.job = None
        edge.alerts()
        self.assertEqual(edge.timer_audio_pending, {})
        self.assertEqual(self.spoken, [])
        self.popen.assert_not_called()

    def test_privacy_and_quiet_never_defer_into_a_later_audible_reminder(self):
        edge = self.edge
        edge.voice_status = {'status': 'listening'}
        edge.speech_private = True
        self.timer('private')
        edge.alerts()
        self.assertEqual(self.result('private')['result']['code'], 'audio_privacy')
        self.assertEqual(edge.assist_epoch, 0)
        edge.speech_private = False
        edge.quiet = lambda: True
        self.timer('quiet')
        edge.alerts()
        self.assertEqual(self.result('quiet')['result']['code'], 'audio_quiet')
        self.assertEqual(edge.assist_epoch, 0)
        edge.quiet = lambda: False
        edge.voice_status = {'status': 'ready'}
        edge.alerts()
        self.assertEqual(edge.timer_audio_pending, {})
        self.assertEqual(self.spoken, [])
        self.popen.assert_not_called()

    def test_worker_start_race_does_not_cache_busy_or_replay_audio(self):
        edge = self.edge
        self.timer()
        with patch.object(edge.sound_output, 'readiness', side_effect=[(None, None), (None, None), ('audio_busy', '音箱切换中')]):
            edge.alerts()
            self.finish_tone()
        self.assertEqual(edge.timer_audio_active, None)
        self.assertIsNone(self.result('timer-one'))
        self.assertEqual(self.events, [])
        self.popen.assert_not_called()

        edge.alerts()
        self.finish_tone()
        self.popen.assert_called_once()
        self.assertEqual(len(self.spoken), 1)

    def test_cancel_after_worker_reserves_timer_but_before_launch(self):
        edge = self.edge
        self.timer()
        preparing, released = threading.Event(), threading.Event()

        def wait_before_start(*_):
            preparing.set()
            released.wait(2)
            return edge.root / 'fixture.wav'

        with patch('sound_output.cue_file', side_effect=wait_before_start):
            edge.alerts()
            self.assertTrue(preparing.wait(2))
            try:
                timers = edge.store.get('timers')
                timers[0]['status'] = 'cancelled'
                edge.store.put('timers', timers)
            finally:
                released.set()
            self.finish_tone()
        self.popen.assert_not_called()
        self.assertEqual(self.spoken, [])
        self.assertEqual(self.result('timer-one')['result']['code'], 'stopped')

    def test_overdue_timer_recovery_does_not_make_a_stale_sound(self):
        self.timer(due=now_ms() - 61_000)
        self.edge.alerts()
        self.assertEqual(self.edge.store.get('timers')[0]['status'], 'overdue')
        self.popen.assert_not_called()

    def test_microphone_discards_old_followup_and_timer_echo_but_allows_explicit_stop(self):
        edge = self.edge
        edge.config['voice'] = {'model': '.', 'wakeBeep': False}
        current = {'at': 100, 'text': ''}
        emitted, stopped = [], []
        edge.submit_assist = edge.assist = emitted.append
        edge.cancel_turn = lambda: stopped.append(current['text'])
        frames = iter([
            (0, False, False, '小镜小镜现在几点'),
            (1, True, False, '小镜小镜打开微信'),
            (1, True, True, '小镜小镜打开微信'),
            (1, True, True, '停一下'),
            (1, False, False, ''),
            (2, False, False, '今天天气怎么样'),
            (2, False, False, '小镜小镜现在几点'),
        ])

        class Audio:
            def __enter__(self):
                return self

            def __exit__(self, *_):
                return None

            def read(self, _):
                frame = next(frames, None)
                if frame is None:
                    edge.stop.set()
                    current['text'] = ''
                else:
                    elapsed, active, edge.speaking, current['text'] = frame
                    current['at'] += elapsed
                    if active and edge.timer_audio_active is None:
                        edge.timer_audio_voice_epoch += 1
                    edge.timer_audio_active = ('timer-one', 0) if active else None
                return bytes(4000)

            def terminate(self):
                pass

        audio = Audio()
        audio.stdout = audio
        asr = SimpleNamespace(AcceptWaveform=lambda _: True, Reset=lambda: None,
                              Result=lambda: json.dumps({'text': current['text']}))
        vosk = SimpleNamespace(Model=lambda _: object(), KaldiRecognizer=lambda *_: asr, SetLogLevel=lambda _: None)
        voice = Voice(edge)
        voice.refine = lambda _: ''
        with (patch.dict(sys.modules, {'vosk': vosk}), patch('voice.capture_device', return_value='fixture'),
              patch('voice.subprocess.Popen', return_value=audio), patch('voice.time.monotonic', side_effect=lambda: current['at'])):
            voice.listen()
        self.assertEqual(emitted, ['现在几点', '现在几点'])
        self.assertEqual(stopped, ['停一下'])

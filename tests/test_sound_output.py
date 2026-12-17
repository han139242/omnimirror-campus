"""Real PCM/cache/storage, isolated playback children; not physical acoustic acceptance."""
import array
import hashlib
import json
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'edge'))
from edge_service import Edge, Storage
from sound_output import SoundOutput, cue_file, PRESETS, RATE


class Player:
    def __init__(self):
        self.done = threading.Event()
        self.started = threading.Event()
        self.code = 0
        self.calls = []

    def launch(self, args, **kwargs):
        self.calls.append(args)
        self.started.set()
        return self

    def poll(self):
        return self.code if self.done.is_set() else None

    def wait(self, timeout=None):
        if not self.done.wait(timeout):
            raise subprocess.TimeoutExpired('fixture-player', timeout)
        return self.code

    def terminate(self):
        self.code = -15
        self.done.set()

    def kill(self):
        self.code = -9
        self.done.set()


class SoundTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        e = self.edge = Edge.__new__(Edge)
        e.root = Path(self.folder.name)
        (e.root / 'data').mkdir()
        e.store = Storage(e.root / 'data/edge.sqlite')
        self.addCleanup(e.store.db.close)
        e.lock = threading.RLock()
        e.audio_process_lock = threading.RLock()
        e.audio_generation = 0
        e.tone_process = None
        e.speaking = e.speech_private = False
        e.output_error = False
        e.clock_valid = True
        e.stop = threading.Event()
        e.config = {'speech': {'enabled': True}}
        e.voice_status = {'status': 'ready'}
        e.quiet = lambda: False
        e.output_ready = lambda: True
        e.prepare_playback = lambda: {'device': 'plughw:CARD=Speaker,DEV=0'}
        self.logs, self.acks, self.events = [], [], []
        e.log_command = lambda *args, **kwargs: self.logs.append((args, kwargs))
        e.receipt = lambda cid, result: self.acks.append((cid, result))
        e.outbox = type('Outbox', (), {'append': lambda _, *args, **kwargs: self.events.append((args, kwargs))})()
        e.sound_output = SoundOutput(e)
        self.addCleanup(e.sound_output.close)

    def command(self, cid='sound-fixture-001', sound='notification'):
        return {'id': cid, 'action': 'play_sound', 'params': {'sound': sound}, 'expiresAt': int(time.time()*1000)+30000}

    def finish(self):
        self.edge.sound_output.worker.join(timeout=2)
        self.assertFalse(self.edge.sound_output.worker.is_alive())

    def test_pcm_presets_are_local_bounded_and_faded(self):
        for name, notes in PRESETS.items():
            path = cue_file(self.edge.root, name)
            with wave.open(str(path), 'rb') as stream:
                self.assertEqual((stream.getnchannels(), stream.getsampwidth(), stream.getframerate()), (2, 2, RATE))
                self.assertLessEqual(stream.getnframes()/RATE, 2.2)
                pcm = array.array('h', stream.readframes(stream.getnframes()))
            self.assertEqual((pcm[0], pcm[-1]), (0, 0))
            self.assertLess(max(map(abs, pcm)), 7600)
            self.assertEqual(path, cue_file(self.edge.root, name))

    def test_receipt_waits_for_player_and_duplicate_never_replays(self):
        player = Player()
        with patch('sound_output.subprocess.Popen', side_effect=player.launch):
            command = self.command()
            self.assertTrue(self.edge.execute(command)['pending'])
            self.assertTrue(player.started.wait(2))
            self.assertEqual(self.acks, [])
            self.assertTrue(self.edge.execute(command)['pending'])
            self.assertEqual(len(player.calls), 1)
            self.assertTrue(self.edge.speaking)
            player.done.set()
            self.finish()
            self.assertEqual(self.acks[-1][0], command['id'])
            self.assertEqual(self.acks[-1][1]['code'], 'played')
            self.assertEqual(self.edge.execute(command), self.acks[-1][1])
            self.assertEqual(len(player.calls), 1)
            self.assertFalse(self.edge.speaking)

    def test_changed_payload_same_id_is_rejected(self):
        command = self.command()
        self.edge.store.put('sound:' + command['id'], {'digest': 'different', 'started': True})
        with patch('sound_output.subprocess.Popen') as launch:
            self.assertEqual(self.edge.execute(command)['code'], 'command_conflict')
            launch.assert_not_called()
        self.assertEqual(self.acks, [])

    def test_interrupted_attempt_after_restart_is_not_replayed(self):
        command = self.command()
        digest = hashlib.sha256(json.dumps({'action': command['action'], 'params': command['params']}, sort_keys=True).encode()).hexdigest()
        self.edge.store.put('sound:' + command['id'], {'digest': digest, 'started': True})
        with patch('sound_output.subprocess.Popen') as launch:
            self.assertEqual(self.edge.execute(command)['code'], 'execution_uncertain')
            launch.assert_not_called()

    def test_privacy_quiet_mute_offline_output_and_active_conversation_are_honest(self):
        cases = [('privacy', 'audio_privacy'), ('quiet', 'audio_quiet'), ('mute', 'audio_muted'),
                 ('missing', 'audio_unavailable'), ('disabled', 'audio_disabled'), ('conversation', 'audio_busy')]
        for index, (case, expected) in enumerate(cases):
            self.edge.speech_private = case == 'privacy'
            self.edge.quiet = lambda: case == 'quiet'
            self.edge.store.put('volume', 0 if case == 'mute' else 20)
            self.edge.output_ready = lambda: case != 'missing'
            self.edge.config['speech']['enabled'] = case != 'disabled'
            self.edge.voice_status['status'] = 'listening' if case == 'conversation' else 'ready'
            with patch('sound_output.subprocess.Popen') as launch:
                result = self.edge.execute(self.command('sound-blocked-' + str(index)))
                self.assertFalse(result['ok'])
                self.assertEqual(result['code'], expected)
                launch.assert_not_called()

    def test_expired_or_untrusted_clock_never_plays(self):
        for index, expires in enumerate((1, float('nan'), True)):
            command = self.command('sound-expired-' + str(index))
            command['expiresAt'] = expires
            with patch('sound_output.subprocess.Popen') as launch:
                self.assertEqual(self.edge.execute(command)['code'], 'expired')
                launch.assert_not_called()

    def test_stop_is_targeted_and_waits_for_the_original_player_to_exit(self):
        player = Player()
        command = self.command(sound='alert')
        with patch('sound_output.subprocess.Popen', side_effect=player.launch):
            self.edge.execute(command)
            self.assertTrue(player.started.wait(2))
            stop = {'id': 'sound-stop-0001', 'action': 'stop_sound', 'params': {'targetCommandId': command['id']}, 'expiresAt': command['expiresAt']}
            self.assertTrue(self.edge.execute(stop)['pending'])
            self.finish()
            self.assertIsNotNone(player.poll())
            receipts = dict(self.acks)
            self.assertEqual(receipts[command['id']]['code'], 'stopped')
            self.assertEqual(receipts[stop['id']]['stoppedCommandId'], command['id'])
            self.assertTrue(receipts[stop['id']]['ok'])

    def test_stop_delivered_before_play_cancels_the_delayed_play(self):
        command = self.command()
        stop = {'id': 'sound-early-stop-01', 'action': 'stop_sound', 'params': {'targetCommandId': command['id']}, 'expiresAt': command['expiresAt']}
        self.assertTrue(self.edge.execute(stop)['ok'])
        with patch('sound_output.subprocess.Popen') as launch:
            self.assertEqual(self.edge.execute(command)['code'], 'stopped')
            launch.assert_not_called()

    def test_failed_player_is_not_reported_as_success(self):
        player = Player()
        player.code = 1
        player.done.set()
        with patch('sound_output.subprocess.Popen', side_effect=player.launch):
            self.edge.execute(self.command())
            self.finish()
        self.assertFalse(self.acks[-1][1]['ok'])
        self.assertEqual(self.acks[-1][1]['code'], 'audio_failed')

    def test_local_reminder_records_an_event_not_a_fake_cloud_receipt(self):
        player = Player()
        player.done.set()
        callbacks = []
        with patch('sound_output.subprocess.Popen', side_effect=player.launch):
            self.edge.sound_output.local('reminder', 'timer:fixture', callback=callbacks.append)
            self.finish()
        self.assertEqual(self.acks, [])
        self.assertEqual(len(self.events), 1)
        self.assertEqual(self.events[0][0][1]['causeId'], 'timer:fixture')
        self.assertEqual(callbacks[0]['code'], 'played')

    def test_new_privacy_setting_interrupts_only_the_owned_player(self):
        player = Player()
        with patch('sound_output.subprocess.Popen', side_effect=player.launch):
            self.edge.execute(self.command())
            self.assertTrue(player.started.wait(2))
            self.edge.speech_private = True
            self.finish()
        self.assertIsNotNone(player.poll())
        self.assertEqual(self.acks[-1][1]['code'], 'audio_privacy')

    def test_failed_stop_keeps_ownership_and_a_new_stop_can_recover(self):
        player = Player()
        command = self.command(sound='alert')
        def denied():
            raise OSError('fixture refuses termination')
        player.terminate = denied
        with patch('sound_output.subprocess.Popen', side_effect=player.launch):
            self.edge.execute(command)
            self.assertTrue(player.started.wait(2))
            stop = {'id': 'sound-failed-stop-01', 'action': 'stop_sound', 'params': {'targetCommandId': command['id']}, 'expiresAt': command['expiresAt']}
            self.edge.execute(stop)
            self.finish()
            self.assertFalse(dict(self.acks)[stop['id']]['ok'])
            self.assertEqual(dict(self.acks)[stop['id']]['code'], 'audio_stop_failed')
            self.assertIsNone(player.poll())
            self.assertIs(self.edge.tone_process, player)
            self.assertTrue(self.edge.sound_output.status()['playing'])
            self.assertEqual(self.edge.execute(self.command('sound-blocked-by-child'))['code'], 'audio_busy')
            player.terminate = Player.terminate.__get__(player)
            stop['id'] = 'sound-retry-stop-02'
            self.edge.execute(stop)
            self.finish()
            self.assertTrue(dict(self.acks)[stop['id']]['ok'])
            self.assertIsNone(self.edge.tone_process)
            self.assertFalse(self.edge.sound_output.status()['playing'])

    def test_completion_commit_is_atomic_with_releasing_the_playback_slot(self):
        player = Player()
        player.done.set()
        command = self.command()
        entered, release, retried = threading.Event(), threading.Event(), threading.Event()
        finish = self.edge.sound_output.finish
        replies = []
        def gated(*args, **kwargs):
            if args[2].get('code') == 'played':
                entered.set()
                release.wait(2)
            return finish(*args, **kwargs)
        def retry():
            replies.append(self.edge.execute(command))
            retried.set()
        with patch('sound_output.subprocess.Popen', side_effect=player.launch), patch.object(self.edge.sound_output, 'finish', side_effect=gated):
            self.edge.execute(command)
            self.assertTrue(entered.wait(2))
            duplicate = threading.Thread(target=retry)
            duplicate.start()
            self.assertFalse(retried.wait(.03))
            release.set()
            self.finish()
            duplicate.join(2)
        self.assertEqual(replies[0]['code'], 'played')
        self.assertNotIn('execution_uncertain', [r['code'] for _, r in self.acks])
        self.assertEqual(len(player.calls), 1)


if __name__ == '__main__':
    unittest.main()

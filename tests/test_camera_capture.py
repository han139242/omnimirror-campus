import json
from http.client import IncompleteRead
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'edge'))
from camera import Camera, CaptureError, MAX_JPEG_BYTES, VisionCapture, now_ms
from edge_service import Edge, Storage


JPEG = b'\xff\xd8\xff' + bytes(32) + b'\xff\xd9'


class CaptureTests(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch('camera.NOTICE_SECONDS', .1))
        self.enterContext(patch('camera.NOTICE_WAIT_SECONDS', .4))
        self.edge = edge = Edge.__new__(Edge)
        edge.lock = threading.RLock()
        edge.store = Storage(Path(directory) / 'edge.sqlite')
        self.addCleanup(edge.store.db.close)
        edge.store.put('plan', {'version': 1, 'settings': {'privacy': False}})
        edge.stop = threading.Event()
        edge.clock_valid = True
        edge.last_https_sync = time.monotonic()
        edge.display_mode = 'awake'
        edge.interactions = []
        edge.audio_process_lock = threading.RLock()
        edge.stop_audio = Mock()
        edge.request = Mock(return_value={'ok': True})
        self.vision = edge.vision_capture = VisionCapture(edge, {'enabled': False})
        self.vision.camera.enabled = True
        self.vision.camera.program = 'test-camera'
        self.vision.camera.capture = Mock(return_value=JPEG)
        self.addCleanup(self.vision.close)
        self.addCleanup(edge.stop.set)
        self.command_id = 'camera_notice_fixture'
        self.command = {'id': self.command_id, 'action': 'capture_vision',
                        'params': {}, 'expiresAt': now_ms() + 5000}

    def finish(self):
        self.vision.worker.join(2)
        self.assertFalse(self.vision.worker.is_alive())
        self.assertIsNone(self.vision.status()['notice'])
        return self.edge.store.get('command:' + self.command_id)

    def confirm(self):
        self.edge.feedback({'cameraNoticeId': self.command_id})

    def test_single_frame_waits_for_the_matching_notice_then_uploads(self):
        self.assertTrue(self.edge.execute(self.command)['pending'])
        self.assertTrue(self.edge.execute(self.command)['pending'])
        self.assertEqual(self.vision.status()['notice']['id'], self.command_id)
        self.edge.feedback({'cameraNoticeId': 'different_notice'})
        self.assertIsNone(self.vision.job['noticedAt'])
        confirmed_at = time.monotonic()
        self.confirm()
        result = self.finish()
        self.assertTrue(result['ok'])
        self.assertGreaterEqual(time.monotonic() - confirmed_at, .1)
        self.vision.camera.capture.assert_called_once()
        lookup, upload = self.edge.request.call_args_list
        self.assertEqual(lookup.args, ('vision/captures/' + self.command_id,))
        self.assertEqual(upload.args[1]['capturedAt'], result['capturedAt'])
        self.assertTrue(upload.args[1]['image'].startswith('data:image/jpeg;base64,'))
        self.assertNotIn('image', json.dumps(self.edge.store.get('ack:' + self.command_id)))
        self.assertEqual(self.edge.execute(self.command), result)
        self.vision.camera.capture.assert_called_once()

    def test_missing_notice_times_out_without_opening_camera_or_calling_cloud(self):
        self.edge.execute(self.command)
        self.assertEqual(self.finish()['code'], 'camera_notice_timeout')
        self.edge.request.assert_not_called()
        self.vision.camera.capture.assert_not_called()

    def test_cloud_denial_after_notice_prevents_opening_camera(self):
        self.edge.request.return_value = {'ok': False}
        self.edge.execute(self.command)
        self.confirm()
        self.assertEqual(self.finish()['code'], 'camera_not_authorized')
        self.edge.request.assert_called_once_with('vision/captures/' + self.command_id)
        self.vision.camera.capture.assert_not_called()

    def test_privacy_revokes_a_pending_notice_even_if_turned_off_again(self):
        self.edge.execute(self.command)
        self.confirm()
        self.edge.save_plan({'version': 2, 'settings': {'privacy': True}})
        self.edge.save_plan({'version': 3, 'settings': {'privacy': False}})
        self.assertEqual(self.finish()['code'], 'camera_privacy')
        self.edge.request.assert_not_called()
        self.vision.camera.capture.assert_not_called()

    def test_timeout_retries_upload_with_same_jpeg_and_time(self):
        self.edge.request.side_effect = [{'ok': True}, TimeoutError(), {'ok': True}]
        self.edge.execute(self.command)
        self.confirm()
        self.assertTrue(self.finish()['ok'])
        self.vision.camera.capture.assert_called_once()
        _, upload, retry = self.edge.request.call_args_list
        self.assertEqual(upload, retry)

    def test_upload_denied_does_not_retry(self):
        self.edge.request.side_effect = [{'ok': True}, HTTPError('', 403, '', {}, None)]
        self.edge.execute(self.command)
        self.confirm()
        self.assertEqual(self.finish()['code'], 'camera_upload_failed')
        self.assertEqual(self.edge.request.call_count, 2)
        self.vision.camera.capture.assert_called_once()

    def test_truncated_preflight_fails_closed_and_releases_job(self):
        self.edge.request.side_effect = IncompleteRead(b'{"ok"', 6)
        self.edge.execute(self.command)
        self.confirm()
        self.assertEqual(self.finish()['code'], 'camera_not_authorized')
        self.vision.camera.capture.assert_not_called()

    def test_truncated_upload_retries_the_same_frame(self):
        self.edge.request.side_effect = [{'ok': True}, IncompleteRead(b'{"ok"', 6), {'ok': True}]
        self.edge.execute(self.command)
        self.confirm()
        self.assertTrue(self.finish()['ok'])
        self.vision.camera.capture.assert_called_once()
        _, upload, retry = self.edge.request.call_args_list
        self.assertEqual(upload, retry)

    def test_persisted_inflight_marker_cannot_reopen_camera(self):
        self.edge.store.put('command:' + self.command_id, {'cameraStarted': True})
        self.assertEqual(self.edge.execute(self.command)['code'], 'camera_interrupted')
        self.assertEqual(self.edge.execute(self.command)['code'], 'camera_interrupted')
        self.vision.camera.capture.assert_not_called()
        self.edge.request.assert_not_called()

    def test_expired_offline_and_sleeping_start_closed(self):
        for index, code in enumerate(('expired', 'camera_offline', 'camera_sleep')):
            with self.subTest(code=code):
                command = {**self.command, 'id': f'{self.command_id}_{index}'}
                if index == 0:
                    command['expiresAt'] = 1
                if index == 1:
                    self.edge.last_https_sync = None
                if index == 2:
                    self.edge.last_https_sync = time.monotonic()
                    self.edge.display_mode = 'sleep'
                self.assertEqual(self.edge.execute(command)['code'], code)
        self.vision.camera.capture.assert_not_called()
        self.edge.request.assert_not_called()

    def test_sync_applies_privacy_before_marking_https_and_delivering_command(self):
        edge = self.edge
        edge.config = {'platform_url': 'https://example.invalid'}
        edge.clock_check = lambda: False
        edge.mqtt_connected = False
        edge.queue_receipts = Mock()
        edge.outbox = Mock()
        edge.outbox.pending.return_value = []
        edge.last_https_sync = None
        edge.request.return_value = {'plan': {'version': 2, 'settings': {'privacy': True}},
                                     'commands': [self.command]}
        apply = edge.save_plan

        def save_plan(plan):
            self.assertIsNone(edge.last_https_sync)
            apply(plan)

        def execute(command):
            self.assertEqual(command, self.command)
            self.assertTrue(edge.store.get('plan')['settings']['privacy'])
            self.assertIsNotNone(edge.last_https_sync)
            edge.stop.set()

        edge.save_plan = Mock(side_effect=save_plan)
        edge.execute = Mock(side_effect=execute)
        thread = threading.Thread(target=edge.network_loop, daemon=True)
        thread.start()
        thread.join(2)
        self.assertFalse(thread.is_alive())
        edge.execute.assert_called_once_with(self.command)


class CameraDriverTests(unittest.TestCase):
    def test_default_disabled_does_not_enumerate_a_camera(self):
        with patch('camera.shutil.which') as which:
            camera = Camera({})
            camera.probe()
        self.assertFalse(camera.available)
        which.assert_not_called()

    def test_device_does_not_send_vision_over_http(self):
        edge = Edge.__new__(Edge)
        edge.config = {'platform_url': 'http://example.invalid', 'device_token': 'fixture'}
        with self.assertRaisesRegex(ValueError, 'HTTPS'):
            edge.request('vision/captures/camera_fixture')

    def test_probe_requires_a_detected_camera_and_falls_back_to_legacy_app(self):
        responses = [Mock(stdout=b'No cameras available!'), Mock(stdout=b'Available cameras\n0 : ov5647 [2592x1944]')]
        with patch('camera.shutil.which', side_effect=lambda name: name), patch('camera.subprocess.run', side_effect=responses) as run:
            camera = Camera({'enabled': True})
            camera.probe()
        self.assertEqual(camera.program, 'libcamera-jpeg')
        self.assertEqual([call.args[0] for call in run.call_args_list],
                         [['rpicam-jpeg', '--list-cameras'], ['libcamera-jpeg', '--list-cameras']])

    def test_late_camera_is_detected_without_restarting_service(self):
        edge = Mock()
        edge.stop.is_set.return_value = False
        edge.stop.wait.return_value = False
        responses = [Mock(stdout=b'No cameras available!'), Mock(stdout=b'0 : ov5647 [2592x1944]')]
        with patch('camera.threading.Thread') as thread, \
                patch('camera.shutil.which', side_effect=lambda name: 'rpicam-jpeg' if name == 'rpicam-jpeg' else None), \
                patch('camera.subprocess.run', side_effect=responses) as enumerate_cameras:
            vision = VisionCapture(edge, {'enabled': True})
            self.assertFalse(vision.status()['available'])
            thread.call_args.kwargs['target']()
        self.assertTrue(vision.status()['available'])
        self.assertEqual(enumerate_cameras.call_count, 2)
        edge.stop.wait.assert_called_once()

    def test_rejects_large_image_and_does_not_write_a_file(self):
        camera = Camera({'enabled': True})
        camera.program = 'test-camera'
        process = Mock(returncode=0)
        process.poll.return_value = 0
        process.communicate.return_value = (JPEG + bytes(MAX_JPEG_BYTES), None)
        with patch('camera.subprocess.Popen') as popen:
            popen.return_value.__enter__.return_value = process
            with self.assertRaisesRegex(CaptureError, 'JPEG'):
                camera.capture(lambda: None)
        self.assertEqual(popen.call_args.args[0][-2:], ['--output', '-'])


if __name__ == '__main__':
    unittest.main()

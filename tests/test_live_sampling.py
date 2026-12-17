"""Isolated timing checks for edge telemetry. GPIO and MQTT are fixtures."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "edge"))
import edge_service
from card_algorithm import CardDetector
from outbox import Outbox


class OutboxStatusTests(unittest.TestCase):
    def test_disk_reserve_pause_and_recovery_keep_pending_data(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        outbox = Outbox(Path(directory) / 'fixture.sqlite', 'fixture')
        self.addCleanup(outbox.db.close)
        raw = outbox.append('telemetry', {'state': {}})
        event = outbox.append('events', {'type': 'sensor.changed'})
        status = outbox.append('status', {'online': True})
        ack = outbox.append('acks', {'result': {'ok': True}})
        with patch('outbox.shutil.disk_usage') as disk, patch('outbox.time.monotonic') as clock:
            gib = 2 ** 30
            for at, free, expected in [(0, 4*gib, True), (5, 4*gib-1, False),
                                       (10, 5*gib-1, False), (15, 5*gib, True)]:
                clock.return_value = at
                disk.return_value.free = free
                self.assertEqual(outbox.can_record_sensors(), expected)
        self.assertEqual(outbox.pending(include_sensor_history=False), [('status', status), ('acks', ack)])
        self.assertEqual(outbox.pending(), [('status', status), ('acks', ack), ('telemetry', raw), ('events', event)])

    def test_retention_preserves_pending_frames_and_commands(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        outbox = Outbox(Path(directory) / "fixture.sqlite", "fixture")
        self.addCleanup(outbox.db.close)
        outbox.prepare_sensor_retention()
        with patch('outbox.time.time', return_value=.999):
            telemetry = outbox.append('telemetry', {'state': {}})
            sensor = outbox.append('events', {'type': 'sensor.changed'})
            pending = outbox.append('telemetry', {'state': {}})
            failed = outbox.append('telemetry', {'state': {}})
            sound = outbox.append('events', {'type': 'sound'})
            ack = outbox.append('acks', {'result': {'ok': True}})
        with patch('outbox.time.time', return_value=1):
            fresh = outbox.append('telemetry', {'state': {}})
        for frame in (telemetry, sensor, sound, ack, fresh):
            outbox.confirm({'deviceId': 'fixture', 'seq': frame['seq'], 'persistedAt': 1050})
        outbox.reject({'deviceId': 'fixture', 'ackSeq': failed['seq'], 'code': 409})
        self.assertEqual(outbox.prune_confirmed_sensors(1000, limit=1), 1)
        self.assertEqual(outbox.prune_confirmed_sensors(1000), 1)
        self.assertEqual(outbox.prune_confirmed_sensors(1000), 0)
        self.assertEqual(outbox.pending(), [('telemetry', pending)])
        self.assertEqual(outbox.counts(), {'total': 5, 'pending': 1, 'rejected': 1})

    def test_saved_tray_baseline_can_reload_at_its_allowed_limit(self):
        detector = CardDetector(50434, 52855, noise=38.5, baseline=50070.85)
        self.assertEqual(detector.baseline, 50070.85)
        with self.assertRaisesRegex(ValueError, '基线超出安全范围'):
            CardDetector(50434, 52855, noise=38.5, baseline=50070.84)

    def test_rejected_frames_remain_in_storage_but_are_removed_from_pending_count(self):
        with tempfile.TemporaryDirectory() as directory:
            outbox = Outbox(Path(directory) / "fixture.sqlite", "fixture")
            try:
                rejected = outbox.append("telemetry", {"state": {}})
                pending = outbox.append("status", {"online": True})
                outbox.reject({"deviceId": "fixture", "ackSeq": rejected["seq"], "code": 409})
                self.assertEqual(outbox.counts(), {"total": 2, "pending": 1, "rejected": 1})
                self.assertEqual(outbox.pending(), [("status", pending)])
                outbox.confirm({"deviceId": "fixture", "ackSeq": pending["seq"], "persistedAt": 1000})
                self.assertEqual(outbox.counts(), {"total": 2, "pending": 0, "rejected": 1})
            finally:
                outbox.db.close()


class Clock:
    value = 0

    def is_set(self):
        return self.value >= 3.5

    def wait(self, seconds):
        self.value = round(self.value + seconds, 4)

    def snapshot(self):
        return {
            "pir": {"quality": "ok", "value": 0.7 <= self.value < 1.3},
            "light": {"quality": "ok", "value": int(self.value * 10)},
        }


class LiveSamplingTests(unittest.TestCase):
    def test_pir_edges_are_staged_and_sent_before_periodic_poll(self):
        clock = Clock()
        edge = edge_service.Edge.__new__(edge_service.Edge)
        edge.stop = edge.sensors = clock
        edge.display_mode = "awake"
        edge.config, edge.boot_id, edge.store = {"device_id": "fixture"}, "fixture-boot", {}
        edge.state = lambda: {"sensors": clock.snapshot(), "displayMode": edge.display_mode}

        class Broker:
            def publish(self, topic, payload, *, qos, retain):
                message = json.loads(payload)
                self.assert_staged(topic, message, qos, retain)

        samples = []
        with tempfile.TemporaryDirectory() as directory:
            edge.outbox = Outbox(Path(directory) / "fixture.sqlite", "fixture")
            edge.mqtt, edge.mqtt_connected = Broker(), True

            def assert_staged(topic, frame, qos, retain):
                channel = topic.rsplit("/", 1)[1]
                self.assertIn((channel, frame), edge.outbox.pending())
                self.assertEqual((qos, retain), (1, False))
                if channel == "telemetry":
                    samples.append((clock.value, frame["state"]["sensors"]["pir"]["value"]))

            edge.mqtt.assert_staged = assert_staged
            try:
                with patch.object(edge_service.time, "monotonic", lambda: clock.value):
                    edge.sample_loop()
                self.assertEqual(samples, [(0, False), (0.7, True), (1.3, False), (2.3, False), (3.3, False)])
                self.assertTrue(any(channel == "status" for channel, _ in edge.outbox.pending()))
            finally:
                edge.outbox.db.close()


if __name__ == "__main__":
    unittest.main()

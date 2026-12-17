"""Isolated fixtures only. These tests are never physical algorithm evidence."""
import json
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'edge'))
from history_replay import load_calibration, load_points, replay
from card_algorithm import DEFAULTS
from experiment_io import PLANS, REQUIRED, TRUTH, code_hash
from replay_experiment import analyze


class ReplayEvidenceChecks(unittest.TestCase):
    def test_unlabelled_transition_is_not_a_false_removal(self):
        settings = {'phase': 'pilot', 'parameters': DEFAULTS, 'calibration': {
            'empty': {'summary': {'median': 1000}},
            'card': {'summary': {'median': 5000}},
            'separation': {'noise': 1},
        }}

        def reading(at, raw):
            return {'type': 'reading', 'countedUnique': True, 'at': at, 'raw': raw, 'rawQuality': 'ok'}

        groups = [
            {'round': 1, 'kind': 'touch', 'labels': [{'at': 10000, 'truth': 'present', 'action': 'touch'}],
             'records': [reading(10000, 5000)]},
            {'round': 2, 'kind': 'touch', 'labels': [{'at': 11000, 'truth': 'present', 'action': 'touch'}],
             'records': [reading(10500, 1000), reading(11000, 5000), reading(11200, 1000)]},
        ]
        with patch('replay_experiment.validate_capture', return_value=(settings, groups, [])):
            report, _ = analyze([])
        failures = report['metrics']['A']['failureCases']
        self.assertEqual([r['at'] for r in failures if r['type'] == 'false-removal'], [11200])

    def test_reject_hand_entered_calibration_without_original_points(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'calibration.json'
            path.write_text(json.dumps({'empty': 1000, 'card': 5000, 'noise': 1}), encoding='utf-8')
            with self.assertRaises(ValueError):
                load_calibration(path)

    def test_calibration_values_must_match_original_points(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'calibration.json'
            data = {'empty': 1000, 'card': 5000, 'noise': 1, 'proof': {
                name: {'source': 'HX711 GPIO采集', 'simulation': False,
                       'points': [{'at': start + i, 'raw': value} for i in range(200)]}
                for name, value, start in [('empty', 1000, 10000), ('card', 5000, 20000)]}}
            path.write_text(json.dumps(data), encoding='utf-8')
            actual = load_calibration(path)
            self.assertEqual(actual['validAfter'], 20199)
            self.assertEqual(actual['card'], 5000)
            data['card'] = 8000
            path.write_text(json.dumps(data), encoding='utf-8')
            with self.assertRaises(ValueError):
                load_calibration(path)

    def test_query_uses_device_calibration_window_and_excludes_marked_test_data(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'history.sqlite'
            db = sqlite3.connect(path)
            db.execute('CREATE TABLE uplink(deviceId TEXT,channel TEXT,sampledAt INTEGER,data TEXT)')
            for device, at, source in [('real', 100, ''), ('real', 300, ''), ('real', 400, 'pi-ws-test'), ('other', 500, '')]:
                data = {'state': {'source': source, 'sensors': {'card': {'raw': 1000, 'at': at, 'rawQuality': 'ok'}}}}
                db.execute('INSERT INTO uplink VALUES(?,?,?,?)', (device, 'telemetry', at, json.dumps(data)))
            db.commit(); db.close()
            points, excluded = load_points(path, 'real', 200, 600)
            self.assertEqual(points, [(300, 1000)])
            self.assertEqual(excluded['testFrames'], 1)

    def test_default_gap_cannot_be_misreported_as_high_quality_stability(self):
        points = [(10000 + i * 2000, 5000) for i in range(30)]
        metrics, _ = replay([points], DEFAULTS, {'empty': 1000, 'card': 5000, 'noise': 1})
        self.assertEqual(metrics['b']['unknown'], 30)
        self.assertEqual(metrics['b']['coverage'], 0)
        self.assertEqual(metrics['b']['flips'], 0)
        self.assertEqual(metrics['a']['coverage'], 1)

    def test_pilot_requires_independent_complete_labels_and_fixed_default_parameters(self):
        calibration = {
            'empty': {'summary': {'median': 1000, 'lastAt': 4000}},
            'card': {'summary': {'median': 5000, 'lastAt': 5000}},
            'separation': {'noise': 1},
        }
        lines = [{'type': 'session', 'phase': 'pilot', 'simulation': False, 'planned': PLANS['pilot'],
                  'calibration': calibration, 'parameters': DEFAULTS, 'algorithmSha256': code_hash()}]
        at = 10000
        for n, kind in enumerate(PLANS['pilot'], 1):
            turn = {'round': n, 'kind': kind}
            lines.append({**turn, 'type': 'round-start', 'at': at})
            for action in REQUIRED[kind]:
                truth = TRUTH[action]
                lines.append({**turn, 'type': 'label', 'action': action, 'truth': truth, 'at': at})
                for t in range(at, at + 6000, 100):
                    lines.append({**turn, 'type': 'reading', 'countedUnique': True, 'at': t,
                                  'rawQuality': 'ok', 'raw': 1000 if truth == 'empty' else 5000})
                at += 6000
            lines.append({**turn, 'type': 'round-end', 'at': at})
        lines.append({'type': 'capture-summary', 'complete': True})
        report, _ = analyze(lines)
        self.assertTrue(report['protocolComplete'], report['issues'])
        self.assertEqual(report['rounds'], 7)
        self.assertEqual(report['metrics']['A']['labelledSamples'], report['metrics']['B']['labelledSamples'])
        with self.assertRaisesRegex(ValueError, '调整默认参数'):
            analyze(lines, {**DEFAULTS, 'confirm_ms': 1200})
        lines[0]['calibration']['card']['summary']['lastAt'] = 11000
        report, _ = analyze(lines)
        self.assertFalse(report['protocolComplete'])
        self.assertTrue(any('未晚于校准' in issue for issue in report['issues']))


if __name__ == '__main__':
    unittest.main()

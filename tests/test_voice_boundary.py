import importlib.util
from pathlib import Path
import array
import unittest

spec = importlib.util.spec_from_file_location("voice_boundary", Path(__file__).resolve().parents[1]/"edge/voice_boundary.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class BoundaryChecks(unittest.TestCase):
    def test_silence_and_short_noise_do_not_form_a_command(self):
        b=module.SpeechBoundary()
        b.feed(bytes(4000), 0)
        self.assertFalse(b.finished(10, "设置提醒"))
        b.feed(array.array("h", [1000]*500).tobytes(), 0)
        self.assertFalse(b.finished(10, "设置提醒"))

    def test_complete_phrase_waits_for_real_quiet(self):
        b=module.SpeechBoundary()
        b.feed(array.array("h", [1000]*4000).tobytes(), 1)
        self.assertFalse(b.finished(1.5, "十分钟后提醒我拿衣服"))
        self.assertTrue(b.finished(2, "十分钟后提醒我拿衣服"))

    def test_conjunction_gets_more_time_and_reset_forgets_old_speech(self):
        b=module.SpeechBoundary()
        b.feed(array.array("h", [1000]*4000).tobytes(), 1)
        self.assertFalse(b.finished(2, "然后"))
        self.assertTrue(b.finished(2.7, "然后"))
        b.reset()
        self.assertFalse(b.finished(10, "上一句"))


if __name__ == "__main__": unittest.main()

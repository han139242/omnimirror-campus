import array,sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'edge'))
from voice_boundary import InputMeter,microphone_snapshot

class MicrophoneTelemetryTests(unittest.TestCase):
 def test_pcm_level_is_measured_and_labelled_with_its_window(self):
  m=InputMeter(0);v=m.feed(array.array('h',[3277,-3277]*100).tobytes(),'listening',1)
  self.assertAlmostEqual(v['dbfs'],-20,places=1);self.assertEqual(v['windowMs'],2000);self.assertEqual(v['sampleRate'],16000)
 def test_short_sound_is_retained_only_within_the_two_second_window(self):
  m=InputMeter(0);m.feed(array.array('h',[10000]*200).tobytes(),'idle',1)
  a=m.feed(array.array('h',[100]*200).tobytes(),'idle',2.5);b=m.feed(array.array('h',[100]*200).tobytes(),'idle',3.5)
  self.assertEqual(a['rms'],10000);self.assertEqual(b['rms'],100)
 def test_stale_sample_does_not_gain_a_fake_new_timestamp(self):
  original={'quality':'ok','value':{'dbfs':-20},'at':1000};s=microphone_snapshot(original,5000)
  self.assertEqual(s['quality'],'stale');self.assertEqual(s['at'],1000);self.assertEqual(original['quality'],'ok')
 def test_absent_capture_is_unavailable_not_silence(self):
  s=microphone_snapshot(None,5000);self.assertEqual(s['quality'],'unavailable');self.assertIsNone(s['value']);self.assertIsNone(s['at'])

if __name__=='__main__':unittest.main()

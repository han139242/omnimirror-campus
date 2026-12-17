"""Isolated latency-path checks, not microphone accuracy or response benchmarks."""
import array,io,sys,tempfile,threading,types,unittest,wave
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'edge'))
from voice import fast_read_query,trim_silence,WAKE_WORD
from voice_prompts import prompt_path
from voice_boundary import InputMeter,SpeechBoundary
from edge_service import Edge

class LatencyTests(unittest.TestCase):
 def test_only_exact_read_queries_skip_second_pass(self):
  for s in ['小镜小镜现在几点','现在几点？','今天星期几','今天几号']:self.assertTrue(fast_read_query(s),s)
  for s in ['十分钟后提醒我','把音量调小','不要报时','今天几点上课','现在几点然后关闭镜子']:self.assertFalse(fast_read_query(s),s)
 def test_existing_wake_correction_is_also_recognized_at_idle(self):
  self.assertIsNotNone(WAKE_WORD.fullmatch('小经小经'))
 def test_stationary_noise_padding_is_trimmed_without_cutting_speech(self):
  pcm=array.array('h',[150]*16000+[900]*16000+[150]*16000).tobytes();out=array.array('h');out.frombytes(trim_silence(pcm))
  self.assertEqual(out.count(900),16000);self.assertEqual(len(out),24000)
 def test_low_contrast_soft_speech_is_preserved(self):
  pcm=array.array('h',[150]*16000+[200]*16000+[150]*16000).tobytes();self.assertEqual(trim_silence(pcm),pcm)
 def test_meter_is_bounded_and_never_stores_audio(self):
  m=InputMeter(0)
  for _ in range(200):m.feed(array.array('h',[100,-100]*20).tobytes(),'idle')
  self.assertEqual(len(m.groups['idle']['levels']),160);self.assertIsNone(m.take(19));r=m.take(20)
  self.assertEqual(r['idle']['rmsP50'],100);self.assertEqual(r['idle']['clippedPercent'],0);self.assertEqual(m.groups,{})
 def test_measured_noise_does_not_keep_the_sentence_open(self):
  b=SpeechBoundary();b.set_noise_floor(620)
  b.feed(array.array('h',[3000]*4000).tobytes(),1)
  b.feed(array.array('h',[780]*4000).tobytes(),1.5)
  b.feed(array.array('h',[780]*4000).tobytes(),2)
  self.assertTrue(b.finished(2,'今天天气怎么样'))
 def test_boundary_reset_keeps_calibrated_noise_floor(self):
  b=SpeechBoundary();b.set_noise_floor(620);b.reset();self.assertEqual(b.noise_floor,620)
  b.feed(array.array('h',[780]*4000).tobytes(),1);self.assertIsNone(b.last_voice)
 def test_cached_prompt_signature_changes_with_voice_settings(self):
  root=Path('fixture');a=prompt_path(root,{'speech':{'voice':'one'}},'我在');b=prompt_path(root,{'speech':{'voice':'two'}},'我在')
  self.assertNotEqual(a,b);self.assertIsNone(prompt_path(root,{},'任意回答'))
 def test_cache_streams_pcm_through_owned_player(self):
  with tempfile.TemporaryDirectory() as f:
   e=Edge.__new__(Edge);e.root=Path(f);e.config={'speech':{}};p=prompt_path(e.root,e.config,'我在');p.parent.mkdir(parents=True)
   pcm=array.array('h',[80]*1600).tobytes()
   with wave.open(str(p),'wb') as w:w.setnchannels(1);w.setsampwidth(2);w.setframerate(16000);w.writeframes(pcm)
   player=types.SimpleNamespace(stdin=io.BytesIO());e.audio_process_lock=threading.RLock();e.audio_generation=7;e.audio_process=player;e.open_player=lambda *args:player
   self.assertTrue(e.speak_cached_prompt('我在',7));self.assertEqual(player.stdin.getvalue(),pcm)
   self.assertFalse(e.speak_cached_prompt('我在',6));self.assertFalse(e.speak_cached_prompt('其它内容',7))

if __name__=='__main__':unittest.main()

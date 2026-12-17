"""Software-only regression checks, not microphone accuracy evidence."""
import array,sys,unittest,time,tempfile,threading,types,json,subprocess
from unittest.mock import patch
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'edge'))
from voice import Voice,trim_silence,WAKE_STOP,local_intent

class VoiceExperienceTests(unittest.TestCase):
 def test_relative_reminder_uses_neutral_title_only_without_a_stated_activity(self):
  for phrase,title,seconds in (
   ('三十秒之后提醒我','计时提醒',30),
   ('三十秒之后提醒我。','计时提醒',30),
   ('三十秒后提醒我：去上课。','上课',30),
   ('十分钟后提醒我拿衣服','拿衣服',600),
  ):
   with self.subTest(phrase=phrase):
    command,reply=local_intent(phrase,[])
    self.assertIsNone(reply)
    self.assertEqual(command,{'action':'create_timer','params':{'title':title,'durationSeconds':seconds}})
 def test_acknowledgement_plays_chime_then_speaks(self):
  events=[];edge=types.SimpleNamespace(speak=lambda text:events.append(text),tone_process=types.SimpleNamespace(wait=lambda timeout:events.append('tone_finished')))
  voice=Voice(edge);voice.beep=lambda:events.append('ding');voice.acknowledge('我在')
  self.assertEqual(events,['ding','tone_finished','我在'])
 def test_delayed_chime_cannot_block_the_spoken_prompt_forever(self):
  spoken=[]
  def wait(timeout):self.assertLessEqual(timeout,.6);raise subprocess.TimeoutExpired('fixture-tone',timeout)
  edge=types.SimpleNamespace(speak=lambda text:spoken.append(text),tone_process=types.SimpleNamespace(wait=wait));voice=Voice(edge);voice.beep=lambda:None;voice.acknowledge('再见');self.assertEqual(spoken,['再见'])
 def listen_one_segment(self,text,speaking=False,complete=True,output='你可以说停止播报来打断我'):
  with tempfile.TemporaryDirectory() as folder:
   edge=types.SimpleNamespace(root=Path(folder),config={'voice':{'model':'.','wakeBeep':False}},stop=threading.Event(),speaking=speaking,speaking_text=output,voice_status={})
   stored={};edge.store=types.SimpleNamespace(put=lambda k,v:stored.update({k:v}))
   calls=[];submitted=[];cancelled=[];edge.assist=edge.submit_assist=lambda text:submitted.append(text);edge.cancel_turn=lambda:cancelled.append(True)
   spoken=[];edge.speak=lambda text:spoken.append(text)
   rec=types.SimpleNamespace(AcceptWaveform=lambda _:complete,Result=lambda:json.dumps({'text':text}),PartialResult=lambda:json.dumps({'partial':text}),Reset=lambda:None)
   class Audio:
    def __enter__(self):return self
    def __exit__(self,*args):pass
    def read(self,n):edge.stop.set();return bytes(4000)
    def terminate(self):pass
   audio=Audio();audio.stdout=audio
   voice=Voice(edge);voice.refine=lambda pcm:calls.append(pcm) or text
   vosk=types.SimpleNamespace(Model=lambda _:object(),KaldiRecognizer=lambda *_:rec,SetLogLevel=lambda _:None)
   with patch.dict(sys.modules,{'vosk':vosk}),patch('voice.capture_device',return_value='fixture'),patch('voice.subprocess.Popen',return_value=audio):voice.listen()
   self.last_voice_status=dict(edge.voice_status)
   self.last_stored=stored
   self.last_spoken=spoken
   return calls,submitted,cancelled
 def test_background_does_not_enter_expensive_second_recognizer(self):
  calls,submitted,_=self.listen_one_segment('背景声音');self.assertEqual(calls,[b'']);self.assertEqual(submitted,[])
 def test_only_completed_awakened_sentence_is_dispatched(self):
  calls,submitted,_=self.listen_one_segment('小镜小镜今天安排');self.assertEqual(len(calls),2);self.assertEqual(submitted,['今天安排'])
 def test_exact_time_query_dispatches_without_second_pass(self):
  calls,submitted,_=self.listen_one_segment('小镜小镜现在几点');self.assertEqual(calls,[b'']);self.assertEqual(submitted,['现在几点'])
 def test_goodbye_stops_output_without_dispatching_a_new_request(self):
  _,submitted,cancelled=self.listen_one_segment('小镜再见',speaking=True);self.assertEqual(submitted,[]);self.assertEqual(cancelled,[True])
  self.assertEqual(self.last_stored['speech_stop_at'],self.last_voice_status['at'])
 def test_output_cannot_close_itself_by_reading_goodbye(self):
  _,submitted,cancelled=self.listen_one_segment('小镜再见',speaking=True,output='你可以说小镜再见结束对话');self.assertEqual(submitted,[]);self.assertEqual(cancelled,[])
 def test_unfinished_goodbye_is_not_used_to_end_conversation(self):
  # Partial wake may interrupt playback; only a final utterance closes the conversation.
  _,submitted,cancelled=self.listen_one_segment('小镜再见',speaking=True,complete=False);self.assertEqual(submitted,[]);self.assertEqual(cancelled,[True]);self.assertTrue(self.last_voice_status.get('conversation'))
 def test_partial_interruption_never_dispatches_a_phone_or_hardware_action(self):
  _,submitted,cancelled=self.listen_one_segment('小镜小镜打开微信',speaking=True,complete=False)
  self.assertEqual(submitted,[]);self.assertEqual(cancelled,[True])
 def test_standalone_wake_during_playback_also_acknowledges(self):
  _,submitted,cancelled=self.listen_one_segment('小镜小镜',speaking=True)
  self.assertEqual(submitted,[]);self.assertEqual(cancelled,[True]);self.assertEqual(self.last_spoken,['我在'])
 def test_own_stop_phrase_during_output_does_not_interrupt_itself(self):
  _,submitted,cancelled=self.listen_one_segment('停止播报',speaking=True);self.assertEqual(cancelled,[]);self.assertEqual(submitted,[])
 def test_silence_trimming_preserves_padding_and_all_active_samples(self):
  audio=array.array('h',[0]*16000+[300]*16000+[0]*16000).tobytes()
  cut=array.array('h');cut.frombytes(trim_silence(audio));self.assertEqual(sum(v==300 for v in cut),16000);self.assertEqual(len(cut),16000+3200+4800)
 def test_quiet_audio_is_not_dropped(self):
  audio=array.array('h',[20]*16000).tobytes();self.assertEqual(trim_silence(audio),audio)
 def test_echo_expires_so_user_can_repeat_a_previous_answer(self):
  edge=type('E',(),{'speaking':False,'last_spoken':'今天没有课程','speech_finished_at':time.monotonic()-5})()
  voice=Voice(edge);self.assertFalse(voice.echo('今天没有课程'));edge.speech_finished_at=time.monotonic();self.assertTrue(voice.echo('今天没有课程'))
 def test_current_output_echo_is_filtered_and_stop_phrases_supported(self):
  edge=type('E',(),{'speaking':True,'speaking_text':'你可以说停止播报来打断我'})();self.assertTrue(Voice(edge).echo('停止播报'))
  for text in ['停止播报','停止播放','停止朗读','别说了']:self.assertIsNotNone(WAKE_STOP.search(text))
if __name__=='__main__':unittest.main()

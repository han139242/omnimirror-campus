"""Wake/pause/follow-up state transitions with isolated recognizer fixtures."""
import sys,json,tempfile,threading,types,unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'edge'))
from voice import Voice
class FollowupTests(unittest.TestCase):
 def run_segments(self,segments,adaptive=False,play_farewell=False,play_wake=False,refinements=None):
  with tempfile.TemporaryDirectory() as folder:
   edge=types.SimpleNamespace(root=Path(folder),config={'voice':{'model':'.','wakeBeep':False,'conversationSeconds':30}},stop=threading.Event(),speaking=False,voice_status={})
   stored={};edge.store=types.SimpleNamespace(put=lambda k,v:stored.update({k:v}))
   submitted=[];edge.assist=edge.submit_assist=lambda text:submitted.append(text);edge.cancel_turn=lambda:None;current={'text':'','at':100.0};items=iter(segments)
   spoken=[]
   def speak(text):
    spoken.append(text)
    if (play_farewell and text=='再见') or (play_wake and text=='我在'):edge.speaking=True;edge.speaking_text=text
   edge.speak=speak
   rec=types.SimpleNamespace(AcceptWaveform=lambda data:not(adaptive and current['text']=='结束对话'),Result=lambda:json.dumps({'text':current['text']}),PartialResult=lambda:json.dumps({'partial':current['text']}),FinalResult=lambda:json.dumps({'text':current['text']}),Reset=lambda:None)
   class Audio:
    def __enter__(self):return self
    def __exit__(self,*args):pass
    def read(self,n):
     try:advance,text=next(items);current.update(text=text,at=current['at']+advance)
     except StopIteration:edge.stop.set();current['text']=''
     if current['text']=='#播放完':edge.speaking=False;current['text']=''
     if current['text']=='#思考中':edge.voice_status={'status':'thinking'};current['text']=''
     if current['text']=='#回答开始':edge.speaking=True;edge.speaking_text='现在是下午三点';current['text']=''
     return bytes(4000)
    def terminate(self):pass
   def refine(pcm):
    if not pcm:return ''
    if adaptive and current['text']=='结束对话':return '结束的话'
    return (refinements or {}).get(current['text'],current['text'])
   audio=Audio();audio.stdout=audio;voice=Voice(edge);voice.refine=refine
   vosk=types.SimpleNamespace(Model=lambda _:object(),KaldiRecognizer=lambda *_:rec,SetLogLevel=lambda _:None)
   with patch.dict(sys.modules,{'vosk':vosk}),patch('voice.capture_device',return_value='fixture'),patch('voice.subprocess.Popen',return_value=audio),patch('voice.time.monotonic',side_effect=lambda:current['at']),patch('voice.SpeechBoundary.finished',return_value=adaptive):voice.listen()
   self.last_stored=stored
   self.last_spoken=spoken;self.last_voice_status=dict(edge.voice_status)
   return submitted
 def test_standalone_wake_then_pause_then_weather_is_dispatched(self):
  self.assertEqual(self.run_segments([(0,'小镜小镜'),(2,''),(2,'今天天气怎么样')]),['今天天气怎么样'])
  self.assertEqual(self.last_spoken,['我在'])
 def test_wake_with_a_question_goes_directly_to_answer(self):
  self.assertEqual(self.run_segments([(0,'小镜小镜现在几点')]),['现在几点']);self.assertEqual(self.last_spoken,[])
 def test_silence_closes_once_with_spoken_goodbye(self):
  self.assertEqual(self.run_segments([(0,'小镜小镜'),(31,''),(31,''),(31,'')]),[])
  self.assertEqual(self.last_spoken,['我在','再见']);self.assertFalse(self.last_voice_status['conversation'])
 def test_wake_ack_and_its_echo_do_not_consume_the_followup_window(self):
  self.assertEqual(self.run_segments([(0,'小镜小镜'),(1,'我在'),(35,'#播放完'),(2,'今天天气怎么样')],play_wake=True),['今天天气怎么样'])
  self.assertEqual(self.last_spoken,['我在'])
 def test_thinking_and_answer_playback_are_not_idle_timeout(self):
  self.assertEqual(self.run_segments([(0,'小镜小镜现在几点'),(1,'#思考中'),(31,''),(1,'#回答开始'),(35,'#播放完'),(2,'今天天气怎么样')]),['现在几点','今天天气怎么样'])
  self.assertEqual(self.last_spoken,[])
 def test_conversation_accepts_different_followup_without_another_wake(self):
  self.assertEqual(self.run_segments([(0,'小镜小镜现在几点'),(3,'今天天气怎么样')]),['现在几点','今天天气怎么样'])
 def test_repeated_followup_is_still_dispatched_only_once(self):
  self.assertEqual(self.run_segments([(0,'小镜小镜'),(2,'今天天气怎么样'),(.5,'今天天气怎么样')]),['今天天气怎么样'])
 def test_expired_conversation_does_not_dispatch_background_speech(self):
  self.assertEqual(self.run_segments([(0,'小镜小镜'),(35,'今天天气怎么样')]),[])
 def test_goodbye_exits_before_the_thirty_second_timeout(self):
  self.assertEqual(self.run_segments([(0,'小镜小镜'),(2,'小镜再见'),(2,'今天天气怎么样')]),[])
 def test_end_conversation_without_repeating_wake(self):
  self.assertEqual(self.run_segments([(0,'小镜小镜'),(2,'结束对话'),(2,'现在几点')]),[])
  self.assertEqual(self.last_spoken,['我在','再见'])
 def test_farewell_playback_and_its_echo_do_not_reopen_followup(self):
  self.assertEqual(self.run_segments([(0,'小镜小镜'),(2,'结束对话'),(.5,'再见'),(1,'#播放完'),(2,'现在几点')],play_farewell=True),[])
  self.assertEqual(self.last_spoken,['我在','再见']);self.assertFalse(self.last_voice_status['conversation'])
 def test_new_wake_still_works_after_farewell_playback(self):
  self.assertEqual(self.run_segments([(0,'小镜小镜'),(2,'结束对话'),(.5,'再见'),(1,'#播放完'),(2,'小镜小镜现在几点')],play_farewell=True),['现在几点'])
 def test_adaptive_endpoint_exit_is_not_overwritten_by_refinement(self):
  self.assertEqual(self.run_segments([(0,'小镜小镜'),(2,'结束对话'),(2,'现在几点')],adaptive=True),[])
  self.assertGreater(self.last_stored['speech_stop_at'],0)
 def test_new_wake_reopens_conversation_after_goodbye(self):
  self.assertEqual(self.run_segments([(0,'小镜小镜现在几点'),(1,'小镜再见'),(1,'小镜小镜现在几点')]),['现在几点','现在几点'])
 def test_quoted_and_negated_exit_phrases_are_not_exit_commands(self):
  self.assertEqual(self.run_segments([(0,'小镜小镜'),(2,'不要结束对话'),(2,'今天天气怎么样')]),['不要结束对话','今天天气怎么样'])
 def test_near_refinement_does_not_erase_the_only_explicit_visual_cue(self):
  raw='小镜小镜你看看我手里拿的是啥'
  result=self.run_segments([(0,raw)],refinements={raw:'小镜小镜你看看我这里拿的是啥'})
  self.assertEqual(result,['你看看我手里拿的是啥'])

 def test_visual_negation_wins_in_either_recognizer(self):
  for affirmative,negative in [('看看我手里拿的东西','别看我手里拿的东西'),
                                ('帮我看我手里的是什么','别帮我看我手里的是什么')]:
   for raw,refined in [(affirmative,negative),(negative,affirmative)]:
    with self.subTest(raw=raw):
     original='小镜小镜'+raw
     result=self.run_segments([(0,original)],refinements={original:'小镜小镜'+refined})
     self.assertEqual(result,[negative])

 def test_unrelated_refinement_does_not_turn_display_request_into_capture(self):
  raw='小镜小镜把镜面调暗'
  result=self.run_segments([(0,raw)],refinements={raw:'小镜小镜打开摄像头'})
  self.assertEqual(result,['把镜面调暗'])

 def test_explicit_close_command_cannot_be_refined_into_open_camera(self):
  close='小镜小镜关闭摄像头'
  open_='小镜小镜打开摄像头'
  for raw,refined in [(close,open_),(open_,close)]:
   with self.subTest(raw=raw):
    self.assertEqual(self.run_segments([(0,raw)],refinements={raw:refined}),['关闭摄像头'])

 def test_close_transcript_agreement_cannot_erase_a_compound_or_screen_cue(self):
  for raw,refined in [('你看看我手里拿的这件东西到底是什么','你看看我手里拿的这件东西到底是什么然后设闹钟'),
                      ('你看看我桌面上的这些文件是什么','你看看我电脑桌面上的这些文件是什么')]:
   with self.subTest(raw=raw):
    original='小镜小镜'+raw
    self.assertEqual(self.run_segments([(0,original)],refinements={original:'小镜小镜'+refined}),[refined])

 def test_refinement_keeps_an_ordinary_question_and_a_visual_wake(self):
  raw='小镜小镜今天的天气怎么做'
  self.assertEqual(self.run_segments([(0,raw)],refinements={raw:'小镜小镜今天天气怎么样'}),['今天天气怎么样'])
  raw='小镜小镜你看看我这里拿的是啥'
  self.assertEqual(self.run_segments([(0,raw)],refinements={raw:'你看看我手里拿的是啥'}),['你看看我手里拿的是啥'])
if __name__=='__main__':unittest.main()

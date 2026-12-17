"""Playback routing fixtures; not physical listening evidence."""
import sys,threading,types,unittest,io,socket
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'edge'))
from audio_devices import resolve_playback
from edge_service import Edge

CARDS=''' 0 [vc4hdmi0 ]: vc4-hdmi - vc4-hdmi-0
 3 [Device ]: USB-Audio - USB PnP Sound Device
      C-Media Electronics Inc. USB PnP Sound Device at usb-1.2
 4 [Device_1 ]: USB-Audio - USB2.0 Device
      Generic USB2.0 Device at usb-1.1
'''
PCM='''00-00: MAI : MAI : playback 1
03-00: USB Audio : USB Audio : capture 1
04-00: USB Audio : USB Audio : playback 1 : capture 1
'''
def config(**kw):return {'speech':{'enabled':True,'playback_device':'plughw:CARD=Device,DEV=0','mixer_card':'Device','mixer_control':'PCM',**kw}}

class TestVoiceConnectionReset(Exception):
 pass

class TestVoiceConnector:
 def __init__(self, *, family):self.family=family
 async def __aenter__(self):return self
 async def __aexit__(self,*_):pass

TTS_HTTP=types.SimpleNamespace(TCPConnector=TestVoiceConnector,ClientConnectionError=TestVoiceConnectionReset)

class AudioRouteTests(unittest.TestCase):
 def test_configured_capture_only_card_is_not_a_playback_device(self):
  route=resolve_playback(config(),CARDS,PCM.replace('04-00: USB Audio : USB Audio : playback 1 : capture 1',''))
  self.assertFalse(route['available']);self.assertIsNone(route['device'])
 def test_legacy_route_finds_only_matching_usb_playback(self):
  route=resolve_playback(config(),CARDS,PCM);self.assertEqual(route['device'],'plughw:CARD=Device_1,DEV=0')
 def test_identity_survives_usb_card_number_and_id_changes(self):
  cards=CARDS.replace('4 [Device_1','6 [Device_2');pcm=PCM.replace('04-00','06-00')
  self.assertEqual(resolve_playback(config(playback_identity='USB2.0 Device'),cards,pcm)['card'],'Device_2')
 def test_unplug_never_falls_back_to_hdmi_or_the_microphone(self):
  route=resolve_playback(config(playback_identity='USB2.0 Device'),CARDS,'00-00: MAI : MAI : playback 1\n03-00: USB Audio : USB Audio : capture 1')
  self.assertFalse(route['available'])
 def test_identity_does_not_accept_wrong_capture_card_with_reused_id(self):
  cards=CARDS.replace('3 [Device','3 [Device_1').replace('4 [Device_1','4 [Device')
  self.assertEqual(resolve_playback(config(playback_device='plughw:CARD=Device_1,DEV=0',playback_identity='USB2.0 Device'),cards,PCM)['card'],'Device')
 def test_ambiguous_identical_usb_outputs_require_selection(self):
  cards=CARDS+' 5 [Device_2 ]: USB-Audio - USB2.0 Device\n';pcm=PCM+'05-00: USB Audio : USB Audio : playback 1\n'
  self.assertFalse(resolve_playback(config(playback_identity='USB2.0 Device'),cards,pcm)['available'])
 def test_numbered_hardware_device_requires_playback_capability(self):
  self.assertFalse(resolve_playback(config(playback_device='hw:3,0'),CARDS,PCM)['available'])
  self.assertEqual(resolve_playback(config(playback_device='hw:4,0'),CARDS,PCM)['card'],'Device_1')
 def test_volume_command_uses_the_same_resolved_output_and_preserves_20_percent(self):
  edge=Edge.__new__(Edge);edge.config=config();edge.lock=threading.RLock();writes=[];edge.store=types.SimpleNamespace(put=lambda k,v:writes.append((k,v)))
  route={'available':True,'device':'plughw:CARD=Device_1,DEV=0','card':'Device_1','reason':None};edge.playback_route=lambda **_:route
  with patch('edge_service.subprocess.run',return_value=types.SimpleNamespace(returncode=0)) as command:
   edge.apply_volume(20);self.assertEqual(command.call_args.args[0],['amixer','-c','Device_1','sset','PCM','20%'])
  self.assertEqual(writes,[('volume',20)])
 def test_playback_unavailable_never_changes_a_random_mixer(self):
  edge=Edge.__new__(Edge);edge.config=config();edge.playback_route=lambda **_:{'available':False,'reason':'output absent'}
  with patch('edge_service.subprocess.run') as command:
   with self.assertRaises(ValueError):edge.apply_volume(20)
   command.assert_not_called()

 def audio_edge(self):
  edge=Edge.__new__(Edge);edge.config=config();edge.lock=threading.RLock();edge.audio_lock=threading.Lock();edge.audio_process_lock=threading.RLock()
  edge.audio_process=None;edge.tone_process=None;edge.audio_generation=0;edge.speech_private=False;edge.speaking=False;edge.voice_status={'status':'ready'};edge.output_error=False
  edge.quiet=lambda:False;values={'volume':20};edge.store=types.SimpleNamespace(get=lambda k,d=None:values.get(k,d),put=lambda k,v:values.__setitem__(k,v))
  edge.playback_route=lambda **_:{'available':True,'device':'plughw:CARD=Device_1,DEV=0','card':'Device_1','reason':None}
  return edge,values

 def test_failed_playback_stays_unavailable_across_new_recognition_then_recovers_on_success(self):
  edge,_=self.audio_edge()
  class InlineThread:
   def __init__(self,target,**kw):self.target=target
   def start(self):self.target()
  def player(code):return types.SimpleNamespace(stdin=types.SimpleNamespace(close=lambda:None),wait=lambda **_:code,poll=lambda:code)
  def synth(code):
   def run(*args):edge.audio_process=player(code);return True
   return run
  with patch('edge_service.threading.Thread',InlineThread):
   edge.speak_edge=synth(1);edge.speak('测试回答');self.assertTrue(edge.output_error)
   edge.voice_status={'status':'listening'};self.assertFalse(edge.audio_status()['available'])
   edge.speak_edge=synth(0);edge.speak('重试回答');self.assertFalse(edge.output_error);self.assertTrue(edge.audio_status()['available'])

 def test_player_timeout_is_reported_as_failure(self):
  edge,_=self.audio_edge()
  class InlineThread:
   def __init__(self,target,**kw):self.target=target
   def start(self):self.target()
  child=types.SimpleNamespace(stdin=types.SimpleNamespace(close=lambda:None),poll=lambda:None,kill=lambda:None)
  def wait(**kw):raise TimeoutError('fixture timeout')
  child.wait=wait
  def synth(*args):edge.audio_process=child;return True
  edge.speak_edge=synth
  with patch('edge_service.threading.Thread',InlineThread):edge.speak('超时回答')
  self.assertTrue(edge.output_error);self.assertFalse(edge.audio_status()['available'])

 def test_answer_and_completion_callback_use_the_configured_voice(self):
  edge,_=self.audio_edge()
  callbacks=[]
  class InlineThread:
   def __init__(self,target,**kw):self.target=target
   def start(self):self.target()
  def played():
   self.assertFalse(callbacks)
   return 0
  player=types.SimpleNamespace(stdin=types.SimpleNamespace(close=lambda:None),wait=lambda **_:played(),poll=lambda:0)
  def synth(*args):
   edge.audio_process=player
   return True
  with patch('edge_service.threading.Thread',InlineThread),patch.object(edge,'speak_edge',side_effect=synth) as online,patch.object(edge,'speak_piper') as offline:
   edge.speak('镜前是一只红杯子。',on_complete=callbacks.append)
   online.assert_called_once()
   offline.assert_not_called()
  self.assertEqual(callbacks,[True])
  self.assertFalse(edge.speaking)

 def test_vision_answer_keeps_local_fallback_when_online_voice_fails(self):
  edge,_=self.audio_edge()
  callbacks=[]
  class InlineThread:
   def __init__(self,target,**kw):self.target=target
   def start(self):self.target()
  with patch('edge_service.threading.Thread',InlineThread),patch.object(edge,'speak_edge',return_value=False) as online,patch.object(edge,'speak_piper',return_value=True) as offline:
   edge.speak('镜前是一只红杯子。',on_complete=callbacks.append)
   online.assert_called_once()
   offline.assert_called_once()
  self.assertEqual(callbacks,[True])

 def test_online_voice_retries_ipv4_only_before_any_audio_was_forwarded(self):
  for sent_before_reset in (False,True):
   with self.subTest(sent_before_reset=sent_before_reset):
    edge,_=self.audio_edge()
    player=unittest.mock.Mock()
    edge.audio_process=player
    edge.open_player=lambda *_:player
    decoder=unittest.mock.Mock()
    decoder.stdout=io.BytesIO(b'pcm')
    decoder.wait.return_value=0
    families=[]

    class Communicate:
     def __init__(self,*_,connector,**__):self.family=connector.family
     async def stream(self):
      families.append(self.family)
      if self.family==socket.AF_UNSPEC:
       if sent_before_reset:yield {'type':'audio','data':b'first portion'}
       raise TestVoiceConnectionReset()
      yield {'type':'audio','data':b'complete speech'}

    modules={
     'aiohttp':TTS_HTTP,
     'edge_tts':types.SimpleNamespace(Communicate=Communicate),
    }
    with patch.dict(sys.modules,modules),patch('edge_service.subprocess.Popen',return_value=decoder):
     self.assertEqual(edge.speak_edge('音色测试。',{},0),not sent_before_reset)
    expected=[socket.AF_UNSPEC] if sent_before_reset else [socket.AF_UNSPEC,socket.AF_INET]
    self.assertEqual(families,expected)
    decoder.stdin.write.assert_called_once_with(b'first portion' if sent_before_reset else b'complete speech')

 def test_suppressed_speech_reports_that_playback_did_not_complete(self):
  edge,_=self.audio_edge()
  edge.speech_private=True
  callbacks=[]
  with patch('edge_service.threading.Thread') as player:
   edge.speak('镜前是一只红杯子。',on_complete=callbacks.append)
   player.assert_not_called()
  self.assertEqual(callbacks,[False])

 def test_private_quiet_or_disabled_mode_blocks_tone_before_device_changes(self):
  for mode in ['private','quiet','disabled']:
   edge,_=self.audio_edge()
   if mode=='private':edge.speech_private=True
   elif mode=='quiet':edge.quiet=lambda:True
   else:edge.config['speech']['enabled']=False
   with self.subTest(mode=mode),patch.object(edge,'prepare_playback') as prepare,patch('edge_service.subprocess.Popen') as play:
    edge.play_tone('fixture.wav');prepare.assert_not_called();play.assert_not_called()

 def test_tone_uses_resolved_output_and_is_stopped_by_privacy_audio_stop(self):
  edge,_=self.audio_edge();child=unittest.mock.Mock();child.poll.return_value=None
  with patch('edge_service.subprocess.run',return_value=types.SimpleNamespace(returncode=0)),patch('edge_service.subprocess.Popen',return_value=child) as play:
   edge.play_tone('fixture.wav');self.assertIn('plughw:CARD=Device_1,DEV=0',play.call_args.args[0]);edge.stop_audio();child.terminate.assert_called_once();self.assertIsNone(edge.tone_process)

 def test_starting_audio_cannot_overwrite_a_concurrent_new_volume(self):
  edge,values=self.audio_edge();started=threading.Event();release=threading.Event();changed=threading.Event();commands=[];errors=[]
  def mixer(args,**kw):
   commands.append(args[-1])
   if args[-1]=='20%':started.set();self.assertTrue(release.wait(2))
   return types.SimpleNamespace(returncode=0)
  def prepare():
   try:edge.prepare_playback()
   except Exception as exc:errors.append(exc)
  def change():
   try:edge.apply_volume(10);changed.set()
   except Exception as exc:errors.append(exc)
  with patch('edge_service.subprocess.run',side_effect=mixer):
   first=threading.Thread(target=prepare);first.start();self.assertTrue(started.wait(1));second=threading.Thread(target=change);second.start()
   self.assertFalse(changed.wait(.03));release.set();first.join(2);second.join(2)
  self.assertFalse(errors);self.assertFalse(first.is_alive() or second.is_alive());self.assertTrue(changed.is_set());self.assertEqual(values['volume'],10);self.assertEqual(commands,['20%','10%'])

 def test_cloud_speech_requires_successful_decode_and_nonempty_pcm(self):
  async def stream():yield {'type':'audio','data':b'fixture mp3'}
  tts=types.SimpleNamespace(Communicate=lambda *a,**kw:types.SimpleNamespace(stream=stream))
  for code,pcm,expected in [(1,b'',False),(0,b'',False),(1,b'pcm',False),(0,b'pcm',True)]:
   with self.subTest(code=code,pcm=pcm):
    edge,_=self.audio_edge();player=types.SimpleNamespace(stdin=io.BytesIO());edge.audio_process=player;edge.open_player=lambda *a:player
    decoder=types.SimpleNamespace(stdin=io.BytesIO(),stdout=io.BytesIO(pcm),wait=lambda **kw:code,poll=lambda:code)
    with patch.dict(sys.modules,{'edge_tts':tts,'aiohttp':TTS_HTTP}),patch('edge_service.subprocess.Popen',return_value=decoder):
     self.assertEqual(edge.speak_edge('测试回答',{},0),expected)

 def test_offline_speech_with_no_pcm_is_not_reported_successful(self):
  edge,_=self.audio_edge();player=types.SimpleNamespace(stdin=io.BytesIO());edge.audio_process=player;edge.open_player=lambda *a:player
  edge.voice_model=lambda:types.SimpleNamespace(config=types.SimpleNamespace(sample_rate=22050),synthesize=lambda text:iter([]))
  self.assertFalse(edge.speak_piper('空音频',0))
if __name__=='__main__':unittest.main()

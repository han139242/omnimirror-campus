"""Isolated driver tests. GPIO fixtures are not physical acceptance evidence."""
import sys,tempfile,unittest,threading,time,io,json
from urllib.error import HTTPError
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'edge'))
from actuator import Actuator
from edge_service import Edge

class AudioTests(unittest.TestCase):
    def bare_edge(self):
        edge=Edge.__new__(Edge);edge.config={};edge.assist_epoch=0;edge.lock=threading.RLock();edge.speaking=False;edge.ack=lambda:None;edge.show_answer=lambda *args:None;edge.speak=lambda *args:None
        edge.store=type('StoreFixture',(),{'get':lambda _,key,default=None:default})()
        edge.quick_answer=lambda *args:None
        return edge
    def test_cancel_during_local_parse_prevents_timer_write(self):
        edge=self.bare_edge();actions=[];edge.execute=lambda command,**kwargs:actions.append(command)
        def state():edge.assist_epoch+=1;return {'timers':[]}
        edge.state=state;edge.assist('十分钟后提醒我喝水');self.assertEqual(actions,[])
    def test_compound_voice_bypasses_local_single_action_parser(self):
        edge=self.bare_edge();cloud=[];edge.state=lambda:self.fail('compound must not enter local parser');edge.execute=lambda *args:self.fail('compound must not execute a local command')
        edge.agent_answer=lambda utterance,epoch:cloud.append(utterance) or {'reply':'fixture Agent response'}
        edge.assist('十分钟后提醒我喝水然后唤醒镜子');self.assertEqual(cloud,['十分钟后提醒我喝水然后唤醒镜子'])
    def test_latest_sentence_is_retained_by_background_dispatcher(self):
        edge=self.bare_edge();edge.stop_audio=lambda:None;started=threading.Event();release=threading.Event();done=threading.Event();seen=[]
        def assist(text,epoch):
            seen.append(text)
            if text=='old':started.set();release.wait(2)
            else:done.set()
        edge.assist=assist;edge.submit_assist('old');self.assertTrue(started.wait(1));edge.submit_assist('new');edge.submit_assist('newest');release.set();self.assertTrue(done.wait(1));self.assertEqual(seen,['old','newest'])
    def test_new_agent_turn_retries_old_turn_stopping_without_losing_text(self):
        edge=self.bare_edge();edge.active_agent_run=None;calls=[]
        def request(path,payload=None):
            calls.append((path,payload))
            if len(calls)==1:raise HTTPError('fixture',409,'busy',{},io.BytesIO(json.dumps({'error':'上一句话正在处理'}).encode()))
            return {'id':'fixture-run','status':'succeeded','steps':[],'reply':'done'}
        edge.request=request
        with patch('edge_service.time.sleep',return_value=None):answer=edge.agent_answer('newest',0)
        self.assertEqual(answer['reply'],'done');self.assertEqual(calls[0][1]['requestId'],calls[1][1]['requestId']);self.assertEqual(calls[1][1]['text'],'newest')
    def test_disabled_speech_can_still_report_present_output(self):
        edge=Edge.__new__(Edge)
        edge.config={'speech':{'enabled':False,'playback_device':'plughw:CARD=Device,DEV=0'}}
        with patch.object(Path,'read_text',autospec=True,side_effect=lambda path,**_: ' 3 [Device ]: USB-Audio - USB2.0 Device' if path.name == 'cards' else '03-00: USB Audio : USB Audio : playback 1'):
            self.assertTrue(edge.output_ready())
    def test_missing_output_is_not_reported_present(self):
        edge=Edge.__new__(Edge);edge.config={'speech':{'enabled':True,'playback_device':'plughw:CARD=Device,DEV=0'}}
        with patch.object(Path,'read_text',side_effect=OSError):self.assertFalse(edge.output_ready())
    def test_unverified_buzzer_cannot_claim_gpio(self):
        with tempfile.TemporaryDirectory() as d:
            Path(d,'data').mkdir();a=Actuator({'actuator':{'enabled':True,'kind':'active_buzzer','pin':23}},d)
            self.assertIsNone(a.handle);self.assertIn('核对',a.error);a.db.close()
    def test_target_mismatch_never_touches_gpio(self):
        with tempfile.TemporaryDirectory() as d:
            Path(d,'data').mkdir();a=Actuator({'actuator':{'kind':'led'}},d)
            r=a.execute({'id':'wrong_target_01','expiresAt':9999999999999,'params':{'durationMs':100,'target':'active_buzzer'}})
            self.assertEqual(r['code'],'target_mismatch');a.db.close()
if __name__=='__main__':unittest.main()

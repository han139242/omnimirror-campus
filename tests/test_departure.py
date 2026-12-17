import sys,unittest,datetime as dt
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'edge'))
from departure import departure_brief
from edge_service import Edge,now_ms

class LocalDepartureChecks(unittest.TestCase):
 def fixture(self):
  now=1800000000000;course={'instanceId':'course-real:1','title':'测试课次','startAt':now+20*60000,'location':'南教'}
  settings={'walkMinutes':10,'bufferMinutes':5};state={'sensors':{'card':{'quality':'ok','value':'present','at':now}}}
  return now,course,settings,state
 def test_real_course_window_and_fresh_card(self):
  now,c,s,state=self.fixture();b=departure_brief(c,s,state,{'at':now,'rainProbability':60},now)
  self.assertIn('校园卡还在托盘',b['text']);self.assertIn('带伞',b['text']);self.assertFalse(b['autoSpeak'])
 def test_dismiss_privacy_and_opt_out(self):
  now,c,s,state=self.fixture();self.assertIsNone(departure_brief(c,s,state,None,now,'departure:course-real:1'))
  s['privacy']=True;self.assertIsNone(departure_brief(c,s,state,None,now));s['privacy']=False;s['departureEnabled']=False
  self.assertIsNone(departure_brief(c,s,state,None,now))
 def test_old_readings_do_not_become_a_current_card_claim(self):
  now,c,s,state=self.fixture();state['sensors']['card']['at']=now-3600000
  self.assertIn('读数暂不可用',departure_brief(c,s,state,None,now)['text'])
  self.assertIsNone(departure_brief(c,s,state,None,now-4*3600000))

 def test_edge_view_shows_only_current_digest_with_visible_sources(self):
  now=now_ms()
  messages=[{'id':'a','expires':now+30000},{'id':'b','expires':now+30000}]
  event={'text':'实验地点更新','sourceIds':['a','b']}
  plan={'settings':{},'messages':messages,'notificationDigest':{'at':now-1000,'events':[event]}}
  edge=Edge.__new__(Edge)
  edge.store={'plan':plan}
  edge.state=lambda:{'timers':[]}
  self.assertEqual(edge.view()['notificationDigest']['events'],[event])
  plan['settings']['privacy']=True
  self.assertIsNone(edge.view()['notificationDigest'])
  plan['settings']['privacy']=False
  messages[0]['expires']=now-1000
  self.assertIsNone(edge.view()['notificationDigest'])
  messages[0]['expires']=now+30000
  plan['notificationDigest']['at']=now-46*60000
  self.assertIsNone(edge.view()['notificationDigest'])
if __name__=='__main__':unittest.main()

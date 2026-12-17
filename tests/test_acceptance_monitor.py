import importlib.util,unittest
from pathlib import Path
spec=importlib.util.spec_from_file_location('acceptance_monitor',Path(__file__).resolve().parents[1]/'tools/acceptance_monitor.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
def rows():return [{'observedAt':1000000+i*20000,'elapsedSeconds':i*20,'seq':i+1,'bootId':'one-real-boot','deviceFresh':True,'sensors':{k:{'quality':'ok','at':1000000+i*20000} for k in ['pir','card','climate','light']}} for i in range(361)]
class MonitorTest(unittest.TestCase):
 def test_complete_actual_window(self):self.assertTrue(m.summarize(rows(),7200)['twoHourObservationVerified'])
 def test_short_window_or_stale_sensor(self):
  self.assertFalse(m.summarize(rows()[:10],7200)['twoHourObservationVerified']);r=rows();r[3]['sensors']['card']['quality']='stale';self.assertFalse(m.summarize(r,7200)['twoHourObservationVerified'])
 def test_long_gap_cannot_be_hidden_by_elapsed_duration(self):
  r=rows();r[100:105]=[];self.assertFalse(m.summarize(r,7200)['twoHourObservationVerified'])
 def test_restart_or_frozen_sequence(self):
  r=rows();r[-1]['bootId']='rebooted';self.assertFalse(m.summarize(r,7200)['twoHourObservationVerified']);r=rows()
  for a in r:a['seq']=1
  self.assertFalse(m.summarize(r,7200)['twoHourObservationVerified'])
 def test_missing_identity_or_sequence_rejected(self):
  r=rows()
  for a in r[1:-1]:a.pop('bootId');a.pop('seq')
  self.assertFalse(m.summarize(r,7200)['twoHourObservationVerified'])
 def test_sequence_only_advancing_at_end_is_not_continuous(self):
  r=rows()
  for a in r[:-1]:a['seq']=1
  r[-1]['seq']=2;self.assertFalse(m.summarize(r,7200)['twoHourObservationVerified'])
 def test_forward_wallclock_jump_cannot_make_short_window_pass(self):
  r=rows()[:-1]
  for a in r[180:]:a['observedAt']+=30000
  self.assertFalse(m.summarize(r,7200)['twoHourObservationVerified'])
 def test_ok_flag_without_fresh_sensor_time_is_rejected(self):
  r=rows();r[100]['sensors']['climate']['at']-=40000
  self.assertFalse(m.summarize(r,7200)['twoHourObservationVerified'])
if __name__=='__main__':unittest.main()

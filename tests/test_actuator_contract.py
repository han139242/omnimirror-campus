"""Isolated GPIO fixtures, not physical buzzer acceptance."""
import sys,tempfile,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'edge'))
from actuator import Actuator
class GPIO:
 def __init__(self,fail_reset=False):self.writes=[];self.closed=False;self.fail_reset=fail_reset
 def gpio_write(self,h,p,v):
  self.writes.append(v)
  if self.fail_reset and len(self.writes)==2:raise OSError('fixture reset failure')
 def gpiochip_close(self,h):self.closed=True
class ActuatorContract(unittest.TestCase):
 def fixture(self,kind='active_buzzer',fail_reset=False):
  folder=tempfile.TemporaryDirectory();self.addCleanup(folder.cleanup);Path(folder.name,'data').mkdir()
  a=Actuator({'actuator':{'enabled':False,'kind':kind,'pin':27}},folder.name);a.handle=1;a.gpio=GPIO(fail_reset);self.addCleanup(a.db.close);self.addCleanup(a.close_gpio);return a
 def command(self,**params):return {'id':'fixture_pulse_001','expiresAt':9999999999999,'params':{'durationMs':100,**params}}
 def test_implicit_legacy_led_command_cannot_activate_buzzer(self):
  a=self.fixture();result=a.execute(self.command());self.assertFalse(result['ok']);self.assertEqual(a.gpio.writes,[])
 def test_failed_reset_disables_output_and_future_pulses(self):
  a=self.fixture(fail_reset=True);result=a.execute(self.command(target='active_buzzer'));self.assertFalse(result['ok']);self.assertFalse(a.status()['available']);self.assertTrue(a.gpio.closed);self.assertTrue(a.status()['error'])
  n=len(a.gpio.writes);next_command=self.command(target='active_buzzer');next_command['id']='fixture_pulse_002';self.assertFalse(a.execute(next_command)['ok']);self.assertEqual(len(a.gpio.writes),n)
 def test_duplicate_and_expired_command_never_repeat_a_pulse(self):
  a=self.fixture();command=self.command(target='active_buzzer');first=a.execute(command);self.assertTrue(first['ok']);self.assertEqual(a.execute(command),first);self.assertEqual(a.gpio.writes,[1,0])
  expired=self.command(target='active_buzzer');expired.update(id='fixture_expired_01',expiresAt=1);self.assertEqual(a.execute(expired)['code'],'expired');self.assertEqual(a.gpio.writes,[1,0])
if __name__=='__main__':unittest.main()

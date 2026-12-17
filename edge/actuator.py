"""Bounded LED output with durable at-most-once attempts. Disabled until wiring verified."""
import json,hashlib,sqlite3,threading,time,math  # 树莓派的 GPIO 执行器。根据显式接线配置控制 LED 或有源蜂鸣器，并留下执行证据。
from pathlib import Path
def now():return int(time.time()*1000)
class Actuator:
    def __init__(self,config,root):
        self.config=config.get('actuator',{});self.lock=threading.RLock();self.root=Path(root)
        self.gpio=None;self.handle=None;self.pin=self.config.get('pin',18);self.error=None;self.active_high=self.config.get("active_high",True)
        self.db=sqlite3.connect(self.root/'data/actuator.sqlite',check_same_thread=False);self.db.execute('PRAGMA journal_mode=WAL')
        self.db.execute('CREATE TABLE IF NOT EXISTS attempts(commandId TEXT PRIMARY KEY,digest TEXT NOT NULL,startedAt INTEGER NOT NULL,finishedAt INTEGER,result TEXT)');self.db.commit()
        if not self.config.get('enabled'):return
        try:
            if self.config.get('kind') not in ('led','active_buzzer') or type(self.pin) is not int or not 0<=self.pin<=27:raise ValueError('仅支持已核对的LED或有源蜂鸣模块引脚')
            if type(self.active_high) is not bool:raise ValueError('有效电平须为布尔值')
            if self.config.get('kind')=='active_buzzer' and self.config.get('wiring_verified') is not True:raise ValueError('蜂鸣模块须核对3.3V触发兼容性及驱动电路')
            occupied={2,3}
            for key in ('pir','climate','card'):
                s=config.get('sensors',{}).get(key,{})
                if s.get('enabled'):occupied.update([s.get('pin')] if key!='card' else [s.get('data_pin'),s.get('clock_pin')])
            if self.pin in occupied:raise ValueError('执行器引脚与传感器冲突')
            import lgpio
            self.gpio=lgpio;self.handle=lgpio.gpiochip_open(config.get('gpio_chip',0));lgpio.gpio_claim_output(self.handle,self.pin,int(not self.active_high))
        except Exception as e:self.error=str(e);self.close_gpio()
    def status(self):return{'configured':bool(self.config.get('enabled')),'available':self.handle is not None,'kind':self.config.get('kind','led'),'pin':self.pin,'wiringVerified':self.config.get('wiring_verified') is True,'error':self.error or self.config.get('pending_reason') or ('执行器未启用' if not self.config.get('enabled') else None)}
    def close_gpio(self):
        if self.handle is None:return
        try:self.gpio.gpio_write(self.handle,self.pin,int(not self.active_high))
        except Exception:pass
        try:self.gpio.gpiochip_close(self.handle)
        except Exception:pass
        self.handle=None
    def execute(self,command):  # 仅对当前配置的执行器发送短脉冲。按命令编号记录尝试和结果，避免重复动作。
        cid=command.get('commandId') or command.get('id');p=command.get('params',{});duration=p.get('durationMs');expires=command.get('expiresAt',command.get('expires',0))
        if not isinstance(cid,str) or not 8<=len(cid)<=80 or type(duration) is not int or not 100<=duration<=1000:raise ValueError('执行器参数无效')
        if p.get('target','led')!=self.config.get('kind','led'):return {'ok':False,'code':'target_mismatch','reply':'执行器类型不匹配，未执行。','at':now(),'commandId':cid}
        digest=hashlib.sha256(json.dumps({'action':'pulse_actuator','params':p},sort_keys=True).encode()).hexdigest()
        with self.lock:
            previous=self.db.execute('SELECT digest,result FROM attempts WHERE commandId=?',(cid,)).fetchone()
            if previous:
                if previous[0]!=digest:raise ValueError('同一命令编号不能更换动作')
                return json.loads(previous[1]) if previous[1] else {'ok':False,'code':'execution_uncertain','reply':'前次动作结果未确认，未重复执行。','at':now(),'commandId':cid}
            if type(expires) not in (int,float) or not math.isfinite(expires) or expires<now():return{'ok':False,'code':'expired','reply':'指令已过期，未执行。','at':now(),'commandId':cid}
            if self.handle is None:return{'ok':False,'code':'actuator_unavailable','reply':'执行器尚未接好或配置，未执行。','at':now(),'commandId':cid}
            self.db.execute('INSERT INTO attempts VALUES(?,?,?,?,?)',(cid,digest,now(),None,None));self.db.commit()
            print(json.dumps({'kind':'actuator.started','commandId':cid,'at':now(),'durationMs':duration},ensure_ascii=False),flush=True)
            try:
                self.gpio.gpio_write(self.handle,self.pin,int(self.active_high))
                try:time.sleep(duration/1000)
                finally:self.gpio.gpio_write(self.handle,self.pin,int(not self.active_high))
                result={'ok':True,'code':'executed','reply':'蜂鸣模块动作已完成。' if self.config.get('kind')=='active_buzzer' else 'LED动作已完成。','at':now(),'commandId':cid,'durationMs':duration}
            except Exception as e:
                self.error='执行器输出或复位失败，已停用，请检查接线'
                self.close_gpio()
                result={'ok':False,'code':'actuator_failed','reply':'执行器动作失败，请检查接线。','at':now(),'commandId':cid,'errorType':type(e).__name__}
            self.db.execute('UPDATE attempts SET finishedAt=?,result=? WHERE commandId=?',(result['at'],json.dumps(result,ensure_ascii=False),cid));self.db.commit()
            print(json.dumps({'kind':'actuator.finished','commandId':cid,'result':result},ensure_ascii=False),flush=True);return result

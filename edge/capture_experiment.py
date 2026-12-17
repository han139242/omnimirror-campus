"""Operator-labelled real HX711 capture. No synthetic measurements or GPIO access."""
import argparse,datetime,json,os,select,sys,time,urllib.request,threading,queue
from pathlib import Path
from experiment_io import PLANS, REQUIRED, TRUTH, measured_calibration, freeze_parameters, code_hash, digest
from card_algorithm import DEFAULTS
# 用真实托盘采样和人工标注生成一次可回放的判卡实验记录。
def key():
    if os.name=='nt':
        import msvcrt
        return msvcrt.getwch().lower() if msvcrt.kbhit() else None
    return sys.stdin.read(1).lower() if select.select([sys.stdin],[],[],0)[0] else None
# 将实验阶段、按键标注、原始读数和时间写在同一轮记录里。
def capture(args):
    if not sys.stdin.isatty():raise ValueError('请在真实终端运行，采集需要人工按键标注')
    if args.phase=='accept':
        if not args.frozen:raise ValueError('验收必须使用冻结参数文件')
        frozen=freeze_parameters(args.frozen);cal=frozen['calibration'];params=frozen['parameters']
        frozen_hash=digest(args.frozen)
        with urllib.request.urlopen(args.url,timeout=3) as response:live=json.load(response)['device']['sensors']['card']
        d=live.get('decision',{})
        if d.get('frozenSha256')!=frozen_hash or d.get('algorithmSha256')!=code_hash() or d.get('parameters')!=params:
            raise ValueError('在线算法尚未应用同一冻结参数。先运行apply_card_parameters.py，再等待滤波窗口稳定')
    else:
        if not args.empty or not args.card:raise ValueError('调参需要空盘、校园卡各200点原始文件')
        cal=measured_calibration(args.empty,args.card);params=dict(DEFAULTS);frozen_hash=None
    kinds=PLANS[args.phase]
    out=Path(args.out);out.parent.mkdir(parents=True,exist_ok=True)
    round_no=0;active=False;truth=None;actions=[];seen=set();count=0;complete=False;last_key_at=0
    original=None;keys=queue.Queue();stop_keys=threading.Event()
    if os.name!='nt':
        import termios,tty
        original=termios.tcgetattr(sys.stdin);tty.setcbreak(sys.stdin.fileno())
    def listen():
        while not stop_keys.is_set():
            pressed=key()
            if pressed:keys.put((pressed,int(time.time()*1000)))
            stop_keys.wait(.02)
    listener=threading.Thread(target=listen,daemon=True);listener.start()
    try:
        with out.open('x',encoding='utf-8') as f:
            def write(r):f.write(json.dumps(r,ensure_ascii=False)+'\n');f.flush()
            write({'type':'session','phase':args.phase,'simulation':False,'source':args.url,'startedAt':datetime.datetime.now().astimezone().isoformat(),
                   'calibration':cal,'parameters':params,'algorithmSha256':code_hash(),'frozenSha256':frozen_hash,
                   'protocol':'按键表示实际动作完成时刻；手工标注延迟未校正，不能宣称硬件级延迟。所有失败轮保留。','planned':kinds})
            print('N开始下一轮；E标记空盘；P放卡；R取卡；T轻碰；B碰桌；D断线；C重连；F结束本轮；Q提前结束。先完成实际动作，再立刻按键。',flush=True)
            while True:
                try:pressed,now=keys.get_nowait()
                except queue.Empty:pressed=None;now=int(time.time()*1000)
                if pressed:
                    if pressed=='q':break
                    if pressed=='n' and not active and round_no<len(kinds):
                        round_no+=1;active=True;truth=None;actions=[];count=0;last_key_at=now
                        write({'type':'round-start','round':round_no,'kind':kinds[round_no-1],'at':now})
                        print(f'第{round_no}/{len(kinds)}轮：{kinds[round_no-1]}。先E空盘或P放卡，等稳定至少5秒。',flush=True)
                    elif active and pressed in 'eprtb dc'.replace(' ',''):
                        action={'e':'empty','p':'put','r':'take','t':'touch','b':'table','d':'disconnect','c':'reconnect'}[pressed]
                        if len(actions)>=len(REQUIRED[kinds[round_no-1]]) or action!=REQUIRED[kinds[round_no-1]][len(actions)]:
                            print('这一步与当前轮操作顺序不符，未写入标签。',flush=True)
                            continue
                        if actions and now-last_key_at<5000:
                            print('上一状态保持少于5秒。本轮保留，回放时会提示间隔不足。',flush=True)
                        truth=TRUTH[action]
                        actions.append(action);last_key_at=now
                        write({'type':'label','round':round_no,'kind':kinds[round_no-1],'at':now,'action':action,'truth':truth})
                        print('已标注：'+action,flush=True)
                    elif pressed=='f' and active:
                        required=REQUIRED[kinds[round_no-1]]
                        if actions!=required or now-last_key_at<5000 or count<20:
                            print('本轮未满足动作/末段5秒/20个采样要求，继续采集。',flush=True);continue
                        write({'type':'round-end','round':round_no,'kind':kinds[round_no-1],'at':now,'uniqueReadings':count})
                        active=False;truth=None;print('本轮已记录，按N开始下一轮。',flush=True)
                        if round_no==len(kinds):complete=True;break
                if active:
                    requested=int(time.time()*1000);captured=requested
                    try:
                        with urllib.request.urlopen(args.url,timeout=1) as response:state=json.load(response)
                        s=state['device']['sensors']['card']
                        captured=int(time.time()*1000)
                        at=s.get('at');raw=s.get('raw');fresh=type(at) is int and 0<=captured-at<2000
                        unique=fresh and at not in seen
                        if unique:seen.add(at);count+=1
                        raw_quality=s.get('rawQuality','ok' if type(raw) is int and s.get('quality') in ('ok','uncalibrated','warming','unstable') else 'error')
                        write({'type':'reading','round':round_no,'kind':kinds[round_no-1],'requestedAt':requested,'capturedAt':captured,'httpRttMs':captured-requested,'at':at,
                               'raw':raw,'rawQuality':raw_quality,'reportedQuality':s.get('quality'),'decision':s.get('decision'),'reportedValue':s.get('value'),
                               'onlineParametersMatch':None if args.phase=='tune' or raw_quality!='ok' else s.get('decision',{}).get('frozenSha256')==frozen_hash and s.get('decision',{}).get('algorithmSha256')==code_hash() and s.get('decision',{}).get('parameters')==params,
                               'edgeReminderActive':any(r.get('text')=='校园卡还在托盘上，记得带走。' for r in state.get('reminders',[])),
                               'truth':truth,'countedUnique':unique,'fresh':fresh})
                    except Exception as e:write({'type':'error','round':round_no,'requestedAt':requested,'capturedAt':int(time.time()*1000),'truth':truth,'reason':str(e)})
                time.sleep(.04)
            write({'type':'capture-summary','complete':complete,'completedRounds':round_no if not active else round_no-1,'simulation':False})
    finally:
        stop_keys.set();listener.join(.3)
        if original is not None:termios.tcsetattr(sys.stdin,termios.TCSADRAIN,original)
    print('采集完整。' if complete else '提前结束，文件保留；未完成的验收不能通过。',flush=True)
    return complete

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--phase',choices=PLANS,required=True);p.add_argument('--out',required=True)
    p.add_argument('--empty');p.add_argument('--card');p.add_argument('--frozen');p.add_argument('--url',default='http://127.0.0.1:8770/state')
    try:passed=capture(p.parse_args())
    except (ValueError,OSError) as e:print(str(e),file=sys.stderr);raise SystemExit(2)
    raise SystemExit(0 if passed else 2)

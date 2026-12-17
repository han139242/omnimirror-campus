"""Real readings only. Invalid checksums, unsafe clock widths and stale data are unknown."""
import collections
import statistics
import threading
import time
import json
from pathlib import Path
from card_algorithm import CardDetector,adc_valid,RUNTIME_SHA256
from card_calibration import summarize, separation
# 四种传感器都在树莓派采样。每种已启用的传感器由各自的后台线程读取。
# 采样结果统一交给 set()，edge_service.py 通过 snapshot() 取读数，再负责上报。
class Sensors:
    def __init__(self, config, store):
        self.config, self.store = config, store  # config 提供接口配置，store 保存校准结果和证据。
        self.lock = threading.RLock()  # 采样与校准共用锁。允许持锁的代码再次调用 set()。
        self.values = {}  # 按传感器名保存上一笔读数。
        self.drivers = {}  # 记录驱动正在采样还是等待重试。
        self.fault_dir=Path(config['diagnostics_fault_dir']) if config.get('diagnostics_fault_dir') else None
        self.samples = collections.deque(maxlen=260)  # 缓存最近 260 条有效的称重样本，供校准取数。
        self.detector = None  # 有两点校准后才创建判卡算法实例。
        self.calibration_key = None
        self.baseline_saved_at = 0  # 上次保存空盘基线时的单调时钟时间。
        self.stable_value, self.candidate, self.candidate_at = "empty", None, 0
        self.started = time.monotonic()  # 用单调时钟计算 PIR 的预热时长。
        self.stop = threading.Event()  # 所有采样线程共用一个停止事件。
        self.motion_at = time.monotonic()  # 最近一次感应到移动的时间，供镜面判断空闲。
        self.h = None  # GPIO 芯片句柄。打开 GPIO 后才可读写引脚。
        try:
            import lgpio  # 树莓派 GPIO 库，供 PIR、DHT11 和 HX711 使用。
            self.gpio = lgpio
            if any(config["sensors"].get(k, {}).get("enabled") for k in ("pir", "climate", "card")):  # 只有使用 GPIO 的传感器被启用时才打开芯片。光照驱动自己打开 I²C 总线。
                self.h = lgpio.gpiochip_open(config.get("gpio_chip", 0))  # 这里打开的是 GPIO 控制器。每个传感器用哪一根引脚，由自己的配置项决定。
        except Exception:
            self.gpio = None
        for key in ("pir", "climate", "card", "light"):  # 四个配置项分别对应人体感应、温湿度、托盘和光照。
            if not config["sensors"].get(key, {}).get("enabled"):
                self.set(key, "unconfigured", message="尚未配置")  # 配置未开启时，网页能区分未配置和读取失败。
            elif key != "light" and self.h is None:  # BH1750 走 I²C，不依赖这里的 GPIO 句柄。
                self.set(key, "error", message="GPIO接口不可用")
            else:  # 每种已开启且接口可用的传感器各开一个后台线程。
                threading.Thread(target=self.run, args=(key,), daemon=True).start()
    # 统一记录读数、有效性、毫秒时间戳和说明。驱动故障和有效的零值可以区分开。
    def set(self, key, quality, value=None, message="", **extra):
        with self.lock:
            self.values[key] = {"quality": quality, "value": value,
                                "at": int(time.time()*1000), "message": message, **extra}
    # 读取快照时复制各驱动的最新结果。采样线程可以继续更新原数据。
    def snapshot(self):
        with self.lock:
            result = {k: dict(v) for k, v in self.values.items()}  # 复制每条记录，后续标记过期只影响这一份快照。
            for k,v in result.items():v['driver']=dict(self.drivers.get(k,{}))
        now = int(time.time()*1000)
        for k, v in result.items():
            # 温湿度更新较慢。过期时只在快照中标成 stale，保留原采样时间供排查。
            if v["quality"] == "ok" and now-v["at"] > (30000 if k == "climate" else 7000):  # DHT11 的有效读数可保留 30 秒，其余传感器使用 7 秒。该检查只影响返回的快照。
                v.update(quality="stale", value=None, message="读数已过期")
        return result
    # 用同一个入口启动四种驱动。驱动异常退出后，只重试出错的那一路。
    def run(self, key):
        failures=0  # 当前驱动线程累计遇到的异常次数。
        while not self.stop.is_set():
            try:
                with self.lock:self.drivers[key]={'state':'running','failures':failures,'startedAt':int(time.time()*1000)}
                getattr(self, "run_"+key)()  # 按配置键找到采样函数，例如 pir 对应 run_pir()，light 对应 run_light()。
                return
            except Exception as exc:
                failures+=1;retry=min(30,2**min(5,failures-1))  # 驱动意外退出时依次等 1、2、4、8、16 秒，之后最多等 30 秒再启动该驱动。
                self.reset_card_pending() if key=='card' else None  # 清掉称重的待确认样本，防止跨故障拼接数据。
                self.set(key,'error',message='接口读取中断，正在重试；请检查接线')
                with self.lock:self.drivers[key]={'state':'retrying','failures':failures,'failedAt':int(time.time()*1000),'retrySeconds':retry,'errorType':type(exc).__name__}
                print(json.dumps({'type':'sensor-driver-failure','sensor':key,'at':int(time.time()*1000),'errorType':type(exc).__name__,'injected':str(exc)=='验收注入的驱动故障','retrySeconds':retry},ensure_ascii=False),flush=True)
                cfg=self.config['sensors'][key]
                pins=[cfg.get('pin')] if key in ('pir','climate') else [cfg.get('data_pin'),cfg.get('clock_pin')] if key=='card' else []
                for pin in pins:  # 先释放已占用的引脚，下次重试才可重新申请。
                    try:self.gpio.gpio_free(self.h,pin)
                    except Exception:pass
                self.stop.wait(retry)
    # 验收时可以放置故障标记，观察驱动的报错和恢复。正常采集时这个检查不改变读数。
    def checkpoint(self,key):
        if self.fault_dir is not None and (self.fault_dir/key).is_file():raise RuntimeError('验收注入的驱动故障')
    # 人体移动（PIR，GPIO 输入）。高电平表示感应触发，启动后先等待模块预热。
    def run_pir(self):
        # pin 是传感器信号线接到的引脚，实际编号从设备配置读取。
        # 引脚设为输入。模块没有驱动信号线时，下拉让引脚有确定的低电平。
        g, pin = self.gpio, self.config["sensors"]["pir"]["pin"]
        g.gpio_claim_input(self.h, pin, g.SET_PULL_DOWN)
        # 约每 0.1 秒采一次。等待这段时间时收到停止信号，线程会提前退出。
        while not self.stop.wait(.1):
            # 验收测试可在这里模拟驱动故障，正常运行时继续读引脚。
            self.checkpoint('pir')
            # 引脚读到 1 转成 True，表示传感器触发。读到 0 转成 False。
            motion = bool(g.gpio_read(self.h, pin))
            # 开机后的传感器电平可能乱跳。用单调时钟计满 60 秒，校时不会干扰计时。
            if time.monotonic()-self.started < 60:
                self.set("pir", "warming", message="人体感应预热中")
                # continue 跳到下一轮。此轮只留下预热状态，后面的移动状态不会更新。
                continue
            # 只有触发才刷新最近移动时间，镜面据此计算空闲多久。
            if motion:
                self.motion_at = time.monotonic()
            # ok 表示这次读数有效。motion 保存触发结果，所以 False 也可正常上报。
            self.set("pir", "ok", motion)
    # 室内温湿度（DHT11，单根 GPIO 信号线）。测量脉冲宽度得到 40 位数据，再校验并解码。
    def run_climate(self):
        g, pin = self.gpio, self.config["sensors"]["climate"]["pin"]
        while not self.stop.is_set():
            self.checkpoint('climate')
            widths, rise = [], [None]  # 记录高电平持续时间。rise 暂存本次上升沿的时刻。
            def callback(chip, gpio, level, tick):
                if level == 1:
                    rise[0] = tick
                elif level == 0 and rise[0] is not None:
                    # 用下降沿减去上升沿，得到高电平持续了多少微秒。
                    widths.append((tick-rise[0])/1000)
                    rise[0] = None
            cb = g.callback(self.h, pin, g.BOTH_EDGES, callback)  # 同时监听信号线的上升沿与下降沿。
            try:
                # 拉低信号线约 20 毫秒发起读取，然后释放引脚等模块回送脉冲。
                g.gpio_claim_output(self.h, pin, 0)
                time.sleep(.020)
                g.gpio_free(self.h, pin)
                g.gpio_claim_alert(self.h, pin, g.BOTH_EDGES, g.SET_PULL_UP)  # 发出开始信号后把引脚改回带上拉的双边沿监听状态，准备接收 DHT11 应答。
                time.sleep(.080)
                # 从候选脉冲里取最后 40 个。位数不足时无法可靠拆成 5 个字节。
                pulses = [n for n in widths if 10 <= n <= 110][-40:]
                if len(pulses) != 40:
                    raise ValueError("incomplete frame")
                data = []
                for i in range(0, 40, 8):
                    n = 0
                    for pulse in pulses[i:i+8]:
                        # 本驱动把超过 50 微秒的高电平读作 1，按顺序拼成一个字节。
                        n = (n << 1) | int(pulse > 50)
                    data.append(n)
                # 前四个字节装温湿度，第五个字节应等于前四个相加后的低 8 位。
                # & 255 只保留一个字节的范围（0 到 255），与第五个字节的长度一致。
                # 对不上就走读取失败分支，避免把损坏的字节显示为温湿度。
                if (sum(data[:4]) & 255) != data[4]:
                    raise ValueError("checksum")
                # 每组按「整数位 + 小数位 / 10」解释，再检查数值是否在程序允许范围。
                humidity = data[0]+data[1]/10
                temperature = data[2]+data[3]/10
                if not (0 <= humidity <= 100 and -10 <= temperature <= 60):
                    raise ValueError("range")
                # 校验全部通过才覆盖上一笔读数，温度和湿度各保留一位小数。
                self.set("climate", "ok", {"temperature": round(temperature, 1), "humidity": round(humidity, 1)})
            except Exception:
                # 一次读失败先保留上一次有效读数，snapshot() 会按原时间标记过期。
                # 如果还没有有效读数，则直接让网页看到读取失败。
                if self.values.get("climate", {}).get("quality") != "ok":
                    self.set("climate", "error", message="温湿度读取失败，检查信号线")
            finally:  # 每轮结束都撤销监听，并尝试释放引脚。
                cb.cancel()  # 每次 DHT11 读取都取消本轮的边沿回调，下一轮重新计时。
                try:
                    g.gpio_free(self.h, pin)
                except Exception:
                    pass
            self.stop.wait(2.2)  # 本轮读完等 2.2 秒再开始下一轮。停止事件可提前结束等待。
    # 环境光照（BH1750，I²C 总线）。按地址读取两个字节，把原始值换算成照度 lx。
    def run_light(self):
        from smbus2 import SMBus, i2c_msg  # 通过 smbus2 在 Linux 上收发 I²C 数据。
        cfg = self.config["sensors"]["light"]
        with SMBus(cfg.get("bus", 1)) as bus:
            while not self.stop.is_set():
                self.checkpoint('light')
                try:
                    # 同一个 I²C 总线可以挂多个模块，要用地址选中 BH1750。
                    address = cfg.get("address", 0x23)
                    # 发 0x10 进入连续测量模式，等待约 180 毫秒再读结果。
                    bus.write_byte(address, 0x10)
                    self.stop.wait(.180)
                    message = i2c_msg.read(address, 2)
                    bus.i2c_rdwr(message)
                    raw = list(message)
                    # 第一个字节代表高位，左移 8 位相当于乘 256，再加上第二个字节。
                    # 按这个模块的换算系数除以 1.2，得到照度 lx。
                    self.set("light", "ok", round(((raw[0] << 8) | raw[1])/1.2, 1))
                except OSError:
                    # 总线读取失败就上报 error，网页能把故障和有效的 0 lx 区分开。
                    self.set("light", "error", message="光照模块未响应，检查焊接和I²C接线")
                self.stop.wait(.82)  # 加上前面的测量等待，正常情况下约每秒读一次。
    # 校园卡托盘（HX711）。用 SCK 发时钟、从 DT 收数据，读出有符号的 24 位 ADC 计数。
    def run_card(self):
        g, cfg = self.gpio, self.config["sensors"]["card"]
        dt, clk = cfg["data_pin"], cfg["clock_pin"]  # DT 是 HX711 的就绪和数据输出，SCK 是树莓派输出的读取时钟，两根信号线分别接线。
        if dt == clk:  # 数据线与时钟线必须使用不同引脚。配置冲突时直接交给驱动异常处理。
            raise ValueError("duplicate pin")
        g.gpio_claim_input(self.h, dt, g.SET_PULL_UP)
        g.gpio_claim_output(self.h, clk, 0)
        while not self.stop.is_set():
            self.checkpoint('card')
            # 每轮最多尝试三次，吸收偶发的调用超时和时序抖动。
            raw, good, ready = 0, False, False  # raw 是原始计数，good 检查时序，ready 表示模块就绪。
            for attempt in range(3):
                # DT 变低表示 HX711 有新读数可取，每次最多等约 1 秒。
                deadline = time.monotonic()+1
                while g.gpio_read(self.h, dt) and time.monotonic() < deadline:
                    self.stop.wait(.001)
                if g.gpio_read(self.h, dt):
                    ready = False
                    self.stop.wait(.05)
                    continue
                ready = True
                raw, good = 0, True
                # SCK 给一个脉冲，从 DT 读一位。前 24 位拼成 raw。
                # 第 25 个脉冲不读数据，用来选择下次转换的通道和增益。
                for i in range(25):
                    before = time.perf_counter_ns()
                    g.gpio_write(self.h, clk, 1)
                    if i < 24:
                        raw = (raw << 1) | g.gpio_read(self.h, dt)
                    g.gpio_write(self.h, clk, 0)
                    # perf_counter_ns 给的是纳秒。一个时钟脉冲耗时达到 55000 纳秒
                    # （55 微秒）就标记这帧无效，避免时序异常的原始数值触发判卡。
                    if time.perf_counter_ns()-before >= 55000:
                        good = False
                if good and g.gpio_read(self.h, dt) == 1:  # 本轮时序有效且读完后数据线回到高电平，才结束尝试。
                    break
                self.stop.wait(.02)
            # 三次尝试后，末次仍未就绪或时序不合格时，清掉滤波器的待确认样本。
            if not ready:
                self.reset_card_pending()
                self.set("card", "error", message="称重接口没有就绪，请检查DT和SCK")
                self.stop.wait(.2)
                continue
            if not good or g.gpio_read(self.h, dt) != 1:
                self.reset_card_pending()
                self.set("card", "error", message="称重时序不稳定，本次读数已舍弃")
                self.stop.wait(.15)
                continue
            # 最高位为 1 就减去 2^24，还原有符号 ADC 值，再交给卡片检测器。
            raw = raw-(1 << 24) if raw & (1 << 23) else raw
            self.card_reading(raw)
            self.stop.wait(.04)  # 在当前采样结束后稍作等待，收到停止信号可提前退出。
    # 读数异常时丢弃待确认样本，下次从新的有效读数重新积累。
    def reset_card_pending(self):
        with self.lock:
            if self.detector:self.detector.reset_pending()
    # 称重读数先做有效性检查，再交给 card_algorithm.py 的 CardDetector 判断是否放卡。
    def card_reading(self, raw):
        now=time.monotonic();at=int(time.time()*1000)  # 单调时钟用于持续确认，系统时间用于记录采样时刻。
        # 命令处理也会动校准数据。先开数据库事务，再拿采样锁，保持加锁顺序一致。
        # 事务还会和外部校准工具排队，避免一边读旧基线、一边写新校准。
        with self.store.transaction(), self.lock:
            if not adc_valid(raw):  # 拒绝满量程饱和值，避免错误读数参与校准和判卡。
                if self.detector:self.detector.reset_pending()
                self.set('card','error',message='称重读数饱和，检查称重片接线',raw=raw,rawQuality='error');return
            self.samples.append((now,at,raw))  # 即使还未校准，也能收集有效的原始 ADC 数据。
            calibration=self.store.get('card_calibration',{})  # 从本地库加载两点参考和判定参数。校准、采样与本地算法共同使用这份记录。
            if 'card' not in calibration:
                self.detector=None;self.calibration_key=None  # 缺少放卡参考值，当前还无法判断校园卡状态。
                self.set('card','uncalibrated',message='请先校准空托盘和校园卡',raw=raw,rawQuality='ok');return
            key=(calibration['empty'],calibration['card'],calibration.get('noise',1),repr(calibration.get('parameters',{})),calibration.get('frozenSha256'),calibration.get('appliedAt'))  # 参考值、噪声或冻结参数有变化时重新创建检测器，旧的滤波窗口随实例一起丢弃。
            try:
                if self.detector is None or key!=self.calibration_key:
                    self.detector=CardDetector(calibration['empty'],calibration['card'],calibration.get('noise',1),
                                              calibration.get('parameters'),calibration.get('baseline'))
                    self.calibration_key=key
                # now 是单调时钟。确认卡片是否持续在位时，系统校时不会跳过等待时间。
                # update 给出卡片状态和判断原因，原始 raw 和判断过程都会留在读数里。
                result=self.detector.update(raw,int(now*1000));value=result['value']
                result['decision'].update(frozenSha256=calibration.get('frozenSha256'),algorithmSha256=RUNTIME_SHA256,calibrationAlgorithmSha256=calibration.get('algorithmSha256'),parameters=self.detector.p)  # 给本帧判定附上实际使用的参数和版本摘要，便于网页从结果回查算法依据。
                changed=False  # 只有状态标记或空盘基线发生变化，才写入校准记录。
                if value=='present' and not calibration.get('seen_card'):
                    calibration['seen_card']=True;changed=True
                elif value=='empty' and calibration.get('seen_card'):value='removed'  # 曾判定放过卡，之后的空盘显示为「已取走」。
                # 空盘慢更新由检测器限制幅度。间隔保存，避免每个 ADC 样本都写 SQLite。
                if now-self.baseline_saved_at>=60 and self.detector.baseline!=calibration.get('baseline',calibration['empty']):  # 内存里的空盘基线更新后至少隔 60 秒才写一次库，减少高频采样带来的持久化写入。
                    calibration['baseline']=self.detector.baseline;self.baseline_saved_at=now;changed=True
                if changed:self.store.put('card_calibration',calibration)
                self.set('card',result['quality'],value,message=result['decision']['reason'],raw=raw,rawQuality='ok',  # 输出同时保留业务状态、原始 ADC、有效性和判定原因，显示与排障可以分别使用。
                         decision=result['decision'],ratio=result['decision']['ratio'])
            except (ValueError,TypeError):  # 旧校准或参数无法使用时，保留原始 ADC 供排查。
                self.detector=None;self.calibration_key=None
                self.set('card','uncalibrated',message='校准数据无效，请重新采集空盘和校园卡',raw=raw,rawQuality='ok')
    # 两步校准先采空盘，再放校园卡。用两组实测 ADC 建立空盘和放卡的参考读数。
    def calibrate(self, step):  # 入口接收 empty 或 card。放卡阶段只选空盘提交后的新读数，并检查两组样本是否可分。
        if step not in ('empty','card'):raise ValueError('校准步骤无效')
        now=time.monotonic()
        with self.store.transaction(), self.lock:
            calibration=self.store.get('card_calibration',{})
            boundary=calibration.get('emptyCommittedAt',0) if step=='card' else 0  # 放卡采样必须发生在空盘校准提交之后。
            points=[{'at':at,'raw':v} for t,at,v in self.samples if now-t<60 and at>boundary][-200:]  # 从最近 60 秒的有效样本里选最后 200 个。
            measured=summarize(points)  # 计算中位数和噪声，样本数不足或时间重复会报错。
            if measured['max']-measured['min']>max(1000,measured['mad']*12):raise ValueError('托盘仍在晃动，请稳定后重试')  # 极差超过固定下限与噪声倍数中的较大值时，提示托盘还未稳定并中止校准。
            proof={'source':'HX711 GPIO采集','simulation':False,'summary':measured,'points':points}  # 保留实测来源、统计量和参与校准的原始样本。
            if step=='empty':  # 第一步记下空盘参考值和噪声水平。
                calibration={'empty':measured['median'],'noise':max(1,measured['mad']),
                             'emptyCommittedAt':int(time.time()*1000),'proof':{'empty':proof}}
                reply='空盘200点已记录。只放校园卡，稳定约25秒后记录校园卡。'
            else:
                if not calibration.get('proof',{}).get('empty'):raise ValueError('请先完成空盘200点校准')
                separated=separation(calibration['proof']['empty']['summary'],measured)  # 比较有卡和空盘的读数范围，分不开就拒绝校准。
                calibration.update(card=measured['median'],noise=separated['noise'],seen_card=True,
                                   baseline=calibration['empty'],separation=separated)
                calibration['proof']['card']=proof
                for field in ('parameters','frozenSha256','algorithmSha256','appliedAt'):  # 重新采集后清除基于旧校准冻结的参数和版本标记。
                    calibration.pop(field,None)
                reply='校园卡200点已记录，两组噪声带分开。托盘仅用于这张校园卡。'
            self.store.put('card_calibration',calibration)
            self.detector=None;self.calibration_key=None  # 下次采样用新校准数据重新创建判卡算法实例。
            return reply
    # 通知各采样线程结束，正在等待的线程可提前醒来。
    def close(self):
        self.stop.set()

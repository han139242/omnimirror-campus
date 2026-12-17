// 页面只展示经过挑选的短摘录。测试会逐条与项目源码比对。
const excerpt = (file, symbol, line, code, notes) => ({file, symbol, line, code, notes});
/* 答辩页的源码导览数据。每个设备对应用途、原理、源码摘录及本地定位。 */
export function localSourceDirectory(value) {
  const path = value.trim().replace(/^"(.*)"$/, '$1').replaceAll('\\', '/');
  if (!/^(?:[a-z]:\/|\/(?!\/))/i.test(path) || /[\x00-\x1f]/.test(path)) return '';
  return path.replace(/\/+$/, '') + '/';
}
/* 校验输入的本地目录并生成编码好的 VS Code 文件链接，带源文件行号。 */
export function vscodeSourceUrl(directory, {file, line}) {
  const root = localSourceDirectory(directory);
  if (!root) return null;
  const path = (root + file).replace(/^\//, '').split('/');
  const encoded = path.map((part, index) => index === 0 && /^[a-z]:$/i.test(part)
    ? part : encodeURIComponent(part));
  return `vscode://file/${encoded.join('/')}:${line}:1`;
}

export const sensors = [
  {
    id: 'pir', title: '人体移动', model: 'PIR · GPIO',
    result: '树莓派大约每 0.1 秒读一次传感器，记下这次有没有检测到移动，以及上一次检测到移动的时间。',
    reason: '刚启动时传感器容易误触发，所以前 60 秒页面只显示「预热中」。预热结束后，读到 0 也算一次成功读取，表示这一刻没检测到移动。',
    use: '有人走过镜前，新的移动信号可以唤醒镜面。一段时间没触发后，镜面可以自动待机。人站着不动时也可能显示「未检测到移动」。',
    applicationSource: excerpt('edge/edge_service.py', 'Edge.loop() 根据移动切换待机', 1222, `pir = self.sensors.snapshot().get("pir", {})
# 镜面只用有效的 PIR 读数更新自动待机状态，预热或旧数据会跳过。
if pir.get("quality") == "ok":
    # 信号从未触发变成触发时，取消手动待机，让新一次移动能唤醒镜面。
    if pir["value"] and not self.pir_last:
        self.manual_sleep = False
    self.pir_last = pir["value"]
    if not self.manual_sleep:
        # 空闲足够久且手动唤醒保护时间已结束，才切到待机。
        idle = time.monotonic()-self.sensors.motion_at > self.config.get("display_idle_seconds", 90)
        self.display_mode = "sleep" if idle and time.monotonic() > self.manual_awake_until else "awake"`),
    sources: [excerpt('edge/sensors.py', 'Sensors.run_pir()', 82, `def run_pir(self):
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
        self.set("pir", "ok", motion)`)],
  },
  {
    id: 'climate', title: '室内温湿度', model: 'DHT11 · GPIO',
    result: '读取室内温度和湿度，把传感器回来的电信号换成网页上能看的摄氏度和湿度百分比。',
    reason: '一段信号读错就可能算出离谱的温湿度，所以先检查回复够不够长，再用传感器给的校验字节核对。偶尔读失败会暂时保留上一笔，超过 30 秒后会标旧。',
    use: '实时监测用它显示室内温湿度和历史曲线。问小镜「过去十分钟室内最高多少度」，它会查这类有效记录。',
    sources: [excerpt('edge/sensors.py', 'Sensors.run_climate() 把脉冲拼成字节', 124, `# 从候选脉冲里取最后 40 个。位数不足时无法可靠拆成 5 个字节。
pulses = [n for n in widths if 10 <= n <= 110][-40:]
if len(pulses) != 40:
    raise ValueError("incomplete frame")
data = []
for i in range(0, 40, 8):
    n = 0
    for pulse in pulses[i:i+8]:
        # 本驱动把超过 50 微秒的高电平读作 1，按顺序拼成一个字节。
        n = (n << 1) | int(pulse > 50)
    data.append(n)`),
    excerpt('edge/sensors.py', 'Sensors.run_climate()', 135, `# 前四个字节装温湿度，第五个字节应等于前四个相加后的低 8 位。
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
self.set("climate", "ok", {"temperature": round(temperature, 1), "humidity": round(humidity, 1)})`)],
  },
  {
    id: 'light', title: '环境光照', model: 'BH1750 · I²C',
    result: '测量镜子附近有多亮，把光照模块回传的数字换成照度，单位是 lx。',
    reason: '发出测量指令后，传感器要花一点时间才能给结果。读不到时上报错误，这样页面能区分读失败和实际光线很暗。',
    use: '实时监测会画出光照曲线。用手遮住传感器再移开，可以用曲线验证读数确实随环境变化。',
    sources: [excerpt('edge/sensors.py', 'Sensors.run_light()', 166, `try:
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
    self.set("light", "error", message="光照模块未响应，检查焊接和I²C接线")`)],
  },
  {
    id: 'card', title: '校园卡托盘', model: 'HX711 · DT / SCK',
    related: {id: 'filter', label: '接着看判卡算法的 5 个步骤'},
    result: '从托盘底下的称重模块读取一个原始数字，再把它交给另一段程序判断卡片有没有放在托盘上。',
    reason: '模块没准备好，或者读数字的节奏乱了，拼出的数字可能差很多。程序先重试，仍然读不好就报错。后续判卡用空盘和放卡的校准值作参照。',
    use: '实时监测显示卡片状态。快到出门时间，如果有效读数表明校园卡还在托盘上，镜面会提醒带卡。换算克数需要已知重量的参照物。',
    sources: [excerpt('edge/sensors.py', 'Sensors.run_card() 读取 ADC', 205, `# SCK 给一个脉冲，从 DT 读一位。前 24 位拼成 raw。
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
        good = False`),
    excerpt('edge/sensors.py', 'Sensors.run_card() 拒绝坏帧与转交读数', 220, `# 三次尝试后，末次仍未就绪或时序不合格时，清掉滤波器的待确认样本。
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
self.card_reading(raw)`)],
  },
  {
    id: 'microphone', title: '麦克风输入', model: '音频 · PCM',
    related: {id: 'voice', label: '查看唤醒后怎么识别和提交一句话'},
    result: '把麦克风收到的一小段声音算成一个强度读数，给实时监测页画曲线。',
    reason: '声音波形有正有负，直接平均可能抵消掉。先平方再平均、开方，就能得到能反映输入强弱的数，再换成页面上的 dBFS。',
    use: '对镜子说话时，可以看曲线有没有变化。如果读数经常接近 0 dBFS，可以检查话筒输入是不是太大。',
    sources: [excerpt('edge/voice_boundary.py', 'InputMeter.feed()', 22, `# 把每个采样值平方，求平均再开方，得到这小段声音的有效幅度 RMS。
# 直接平均会让正负振幅相互抵消，较强的声音也可能算得接近零。
rms=math.sqrt(sum(x*x for x in values)/len(values))`),
    excerpt('edge/voice_boundary.py', 'InputMeter.feed() 输出', 32, `# 在保留的最近两秒短帧内取最大 RMS，便于看到短促的声音输入。
highest=max(r[1] for r in self.recent);samples=sum(r[3] for r in self.recent)
# 32768 是 16 位采样的满幅参考，max(1, ...) 避免静音时对零取对数。
# dBFS 越接近 0，数字输入越强。例如 -20 比 -40 强。
# clippedPercent 表示接近满幅的采样占比，可用来排查输入过大。
return {'rms':round(highest,1),'dbfs':round(20*math.log10(max(1,highest)/32768),1),
        'peak':max(r[2] for r in self.recent),'clippedPercent':round(sum(r[4] for r in self.recent)/samples*100,3),
        'windowMs':2000,'sampleRate':16000,'phase':phase}`)],
  },
  {
    id: 'camera', title: '镜前视觉', model: '摄像头 · 单张 JPEG',
    related: {id: 'vision', label: '查看语音怎么触发拍照、识别和播报'},
    result: '收到看图请求后，检查镜面有没有显示拍摄提示，确认本次授权还有效，再拍一张照片上传。',
    reason: '拍照前先让镜前的人看到提示。镜面没回报、请求过期或开启隐私模式时，会停止拍摄流程或取消上传。',
    use: '说「小镜小镜，看看我手里拿的是什么」，云端用这次拍到的照片识别，小镜再念出结果。',
    sources: [excerpt('edge/camera.py', 'VisionCapture.run()', 171, `# noticedAt 由实体镜面回报，表示屏幕上的提示确实出现了。
# 从这时再等 NOTICE_SECONDS（1.5 秒），给镜前的人时间看见提示。
if noticed_at is not None and stamp - noticed_at >= NOTICE_SECONDS:
    break
# 镜面没回报就等到超时，返回错误，让调用方知道本次没有拍照。
if noticed_at is None and stamp >= notice_deadline:
    raise CaptureError('camera_notice_timeout', '实体镜面未确认已显示提示，未拍摄。')`),
    excerpt('edge/camera.py', 'VisionCapture.run() 拍摄与上传', 187, `# 只取一张 JPEG，capturedAt 记的是照片采完的时刻。
image = self.camera.capture(check_permitted)
captured_at = now_ms()
# 等待或拍摄时用户仍可取消。再次校验通过才把 JPEG 编码到上传请求里。
check_permitted()
encoded = 'data:image/jpeg;base64,' + base64.b64encode(image).decode('ascii')
uploaded = self.upload(path, {'image': encoded, 'capturedAt': captured_at}, check_permitted)`)],
  },
];
/* 判卡机制中的摘录按真实实现的顺序展示滤波、迟滞、持续确认和空盘基线。摘录行号要与源码同步。 */
export const mechanisms = [
  {
    id: 'filter', title: '校园卡判定与抗漂移',
    result: '树莓派把 HX711 的读数变成「卡在托盘」或「空托盘」。按下面 5 步可以跟完整个判断过程。',
    reason: '校园卡的重量很小，手碰托盘可能抬高一两次读数，空托盘的底数也会慢慢变。程序先看读数是否稳定，再确认取放动作，最后只在稳定空盘时调整基线。',
    sources: [
      excerpt('edge/sensors.py', 'Sensors.card_reading() 把读数交给判卡算法', 255, `if self.detector is None or key!=self.calibration_key:
    self.detector=CardDetector(calibration['empty'],calibration['card'],calibration.get('noise',1),
                              calibration.get('parameters'),calibration.get('baseline'))
    self.calibration_key=key
# now 是单调时钟。确认卡片是否持续在位时，系统校时不会跳过等待时间。
# update 给出卡片状态和判断原因，原始 raw 和判断过程都会留在读数里。
result=self.detector.update(raw,int(now*1000));value=result['value']`, [
        ['CardDetector(…)', '用标定时的空盘读数、放卡读数和噪声创建检测器。没有完成标定时，采样模块只报告原始数和未校准状态。'],
        ['detector.update(raw, int(now*1000))', 'raw 是 HX711 已通过时序检查的原始读数。判定用单调时钟的毫秒数计时，系统校时不会改变确认时长。'],
      ]),
    ],
    steps: [
      {
        title: '检查读数，攒齐一组样本',
        body: '先检查读数和时间。默认攒齐最近 9 个点再开始判断；两帧相隔超过 1.5 秒就重新攒。',
        source: excerpt('edge/card_algorithm.py', 'CardDetector.update()', 48, `def update(self, raw, at, quality='ok'):
    valid=adc_valid(raw) and type(at) in (int,float) and math.isfinite(at)
    if quality not in ('ok','uncalibrated','unstable') or not valid:
        self.reset_pending();return self.result('error',None,at,reason='无有效读数，暂停判定和基线更新')
    if self.last_at is not None and at<=self.last_at:
        self.reset_pending();return self.result('stale',None,at,reason='时间重复或倒退，本次不参与确认')
    elapsed=0 if self.last_at is None else at-self.last_at
    if elapsed>self.p['gap_ms']:self.reset_pending()
    self.last_at=at;self.window.append(float(raw))
    if len(self.window)<self.p['window']:return self.result('warming',None,at,reason='等待滤波窗口')`, [
          ['valid / last_at', '饱和、无效的 ADC 值和时间戳会被拦下。时间重复或倒退时，本帧也退出判定。'],
          ['reset_pending()', '清掉等待确认的窗口、计数和空盘计时。已经确认过的状态和校准值仍在，用它们接续之后的有效采样。'],
          ['self.window', '滑动窗口只留最近一组样本。样本数还不够时返回 warming，表示正在等待数据。'],
        ]),
      },
      {
        title: '用中值滤掉尖峰，晃得太厉害就暂停',
        body: '例如 9 个点里只有 1 个异常高，中值还是中间那个正常读数。一组读数波动过大时，先等托盘重新稳住。',
        source: excerpt('edge/card_algorithm.py', 'CardDetector.update()', 58, `median=statistics.median(self.window);mad=statistics.median(abs(v-median) for v in self.window)
if mad>max(abs(self.span)*.2,self.noise*5):
    self.candidate=None;self.candidate_at=None;self.count=0;self.empty_since=None
    return self.result('unstable',None,at,median,mad,reason='托盘波动，暂停确认')`, [
          ['median', '将窗口内的数值按大小排开，取中间值作为这次判定的读数。'],
          ['mad', '计算每个点离中值有多远，再取这些距离的中值。大于放卡校准差的 20% 和标定噪声 5 倍中的较大者时，返回 unstable 并重新等待确认。'],
        ]),
      },
      {
        title: '放卡、取卡各用一个阈值',
        body: '读数先换成相对比例，校准点的空盘约是 0，放卡约是 1。默认大于 0.65 才候选为有卡，小于 0.30 才候选为空盘。',
        source: excerpt('edge/card_algorithm.py', 'CardDetector.update()', 62, `ratio=(median-self.baseline)/self.span
candidate='present' if ratio>self.p['high'] else 'empty' if ratio<self.p['low'] else self.stable
if candidate is None:
    self.candidate=None;self.count=0;self.candidate_at=None
    return self.result('warming',None,at,median,mad,reason='读数处在迟滞区，尚无稳定判定')`, [
          ['ratio', '分子是当前中值减去空盘基线。span 是校准时放卡读数减去空盘读数，因此原始读数随增重上升或下降都能统一成这套比例。'],
          ['candidate / stable', '两个阈值之间沿用上一次已确认的状态。刚启动还没有已确认状态时，返回 warming，继续等清楚的读数。'],
        ]),
      },
      {
        title: '状态持续一会儿才正式切换',
        body: '比如轻碰一次托盘，读数短暂跨过阈值，也只会成为候选。默认候选至少持续 0.8 秒，并且累计至少 4 次，才确认切换。',
        source: excerpt('edge/card_algorithm.py', 'CardDetector.update()', 67, `if candidate!=self.candidate:
    self.candidate=candidate;self.candidate_at=at;self.count=1
else:self.count+=1
confirmed=at-self.candidate_at>=self.p['confirm_ms'] and self.count>=self.p['confirm_samples']
if confirmed:self.stable=candidate`, [
          ['candidate_at / count', '候选状态变了，就用当前时刻重新开始计时、计数。下次仍是同一个候选才继续累加。'],
          ['confirmed', '时间和样本数两项要同时达标。confirmed 之后才把候选写成 stable，网页据此更新卡片状态。'],
        ]),
      },
      {
        title: '确认是空盘以后，慢慢跟上漂移',
        body: '已确认空盘、读数仍贴近原来的空盘基线、整组波动也小，才开始等待。默认连续满足 5 秒后，可以小幅跟踪温漂。',
        source: excerpt('edge/card_algorithm.py', 'CardDetector.update()', 72, `safe_empty=confirmed and self.stable==candidate=='empty' and abs(ratio)<.15 and mad<=self.noise*3 and all(abs(v-self.baseline)<abs(self.span)*.15 for v in self.window)
if safe_empty:
    if self.empty_since is None:self.empty_since=at
    if at-self.empty_since>=self.p['empty_hold_ms']:
        alpha=1-math.exp(-min(elapsed,250)/self.p['baseline_tau_ms'])
        next_baseline=self.baseline+alpha*(median-self.baseline)
        limit=abs(self.span)*self.p['baseline_limit_ratio']
        self.baseline=max(self.empty-limit,min(self.empty+limit,next_baseline))
else:self.empty_since=None
return self.result('ok' if self.stable is not None else 'warming',self.stable,at,median,mad,
                   reason='持续确认完成' if confirmed else '等待持续确认')`, [
          ['safe_empty / empty_since', '已确认空盘只是第一关。窗口中每一点也要离基线足够近，MAD 要低于或等于标定噪声的 3 倍。条件中断就重置等待时间。'],
          ['alpha', '每次只消化差值的一小部分。默认时间常数为 60 秒，单次计算最多按 250 毫秒推进，避免采样间隔变长就突然拉动基线。'],
          ['limit / baseline', '以本次标定的空盘读数为中心，默认最多移动放卡校准差的 ±15%。把更新条件和幅度都锁定在空盘附近，可以减少把留在托盘上的卡逐渐算成空盘的风险。'],
        ]),
      },
    ],
    parameters: excerpt('edge/card_algorithm.py', 'DEFAULTS', 12, `DEFAULTS={'window':9,'high':.65,'low':.30,'confirm_ms':800,'confirm_samples':4,
          'empty_hold_ms':5000,'baseline_tau_ms':60000,'baseline_limit_ratio':.15,
          'gap_ms':1500}`, [
      ['这些数从哪来', '以上是源码默认值。实际校准里如果保存了 parameters，CardDetector 会用校准值覆盖相应的默认参数。'],
    ]),
  },
  {
    id: 'uplink', title: '采样怎么发到云端并入库',
    result: '树莓派为采样分配序号，平时用 MQTT 发送；没收到入库回执的帧可以用 HTTPS 补传。',
    reason: '本地队列在断网时保存待发数据。云端按设备编号和序号认出同一帧，成功写入服务器上的 SQLite 后回报入库时间。网页的历史曲线从云端记录读取。',
    sources: [
      excerpt('edge/edge_service.py', 'Edge.stage_sample() 先保存，再发 MQTT', 1261, `def stage_sample(self, channel, fields, quality="ok"):
    # 先在本地发送队列保存采样并分配序号，断网时仍有记录可补传。
    frame = self.outbox.append(channel, fields, quality)
    # 正常推送仍要等云端回执，回执确认入库后才清除这条待发记录。
    self.publish_mqtt(channel, frame)`),
      excerpt('edge/edge_service.py', 'Edge.network_loop() 通过 HTTPS 补传', 1370, `receipt = self.request("ack" if channel == "acks" else channel, payload)`, [
        ['request(…)', '网络循环把尚待确认的采样交给 HTTP 客户端。正式部署用 HTTPS；回执里带有云端确认的入库信息。'],
      ]),
      excerpt('lib/transport.mjs', 'acceptUplink() 在云端识别重传', 81, `// 用设备编号和序号查已入库的帧。摘要也相同才是同一帧重传。
// 如果同号的内容变了，拒绝这次写入，保留原来的数据与入库时间。
const old=db.prepare('SELECT channel,digest,persistedAt FROM uplink WHERE deviceId=? AND seq=?').get(deviceId,frame.seq);
if(old){if(old.channel!==channel||old.digest!==digest)throw new AppError('设备序号冲突，原始记录已保留',409);db.exec('COMMIT');return{accepted:true,duplicate:true,deviceId,seq:frame.seq,persistedAt:old.persistedAt};}`, [
        ['old / digest', '先查设备编号和序号。通道和内容摘要都相同就返回原来的入库时间；同号内容冲突时保留原记录。'],
      ]),
      excerpt('lib/transport.mjs', 'acceptUplink() 写进云端 SQLite', 92, `const persistedAt=Date.now();
db.prepare('INSERT INTO uplink VALUES(?,?,?,?,?,?,?,?,?)').run(deviceId,frame.seq,channel,frame.sampledAt,now,persistedAt,frame.quality,digest,data);
db.prepare('INSERT INTO uplink_evidence VALUES(?,?,?)').run(deviceId,frame.seq,eligibleJson(data));
if(ingressMethods.has(transport))db.prepare('INSERT INTO uplink_ingress VALUES(?,?,?)').run(deviceId,frame.seq,transport);`, [
        ['sampledAt / now / persistedAt', '分别记录设备采样、平台收到和平台入库的时间。新记录与入库来源在同一事务中保存。'],
      ]),
      excerpt('edge/outbox.py', 'Outbox.confirm() 树莓派标记已入库', 98, `def confirm(self, receipt):
    if receipt.get('deviceId') != self.device_id or receipt.get('accepted',True) is not True:
        return False
    seq=receipt.get('ackSeq',receipt.get('seq'))
    at=receipt.get('persistedAt')
    if type(seq) is not int or type(at) is not int or at <= 0:
        return False
    with self.lock:
        self.db.execute('UPDATE frames SET persistedAt=? WHERE deviceId=? AND seq=? AND persistedAt IS NULL', (at,self.device_id,seq))
        self.db.commit()
    return True`, [
        ['persistedAt', '回执要对应本设备，并带有有效序号和入库时间。匹配以后给本地帧标记已入库，这一帧就退出待发列表。'],
      ]),
    ],
  },
  {
    id: 'live', title: '网页怎么知道读数是新的',
    result: '网页用 SSE 接收云端推送。推送断开时暂时定时补读，并尝试重连。',
    reason: '云端刚收到的可能是断网期间的一条旧记录。实时监测页同时检查设备心跳和采样时间，采样过期时标出「上次记录」。',
    sources: [
      excerpt('public/live-client.js', 'watchTelemetry() 内的 fallback()', 72, `// 推送断开时先补读最新快照，同时逐步延长下一次推送重连的等待。
if (!pollTimer) poll();
if (typeof EventSource === 'function') {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, retryDelay);
  retryDelay = Math.min(retryDelay * 2, 12_000);
}`),
      excerpt('public/live-client.js', 'recentCapture() / telemetryPresence()', 158, `export function recentCapture(snapshot, seenAt) {
  if (!Number.isFinite(snapshot?.uplink?.sampledAt) || snapshot.device?.state?.clockValid === false) return false;
  const age = snapshot.at + performance.now() - seenAt - snapshot.uplink.sampledAt;
  return age >= -5000 && age < 15_000;
}

export function telemetryPresence(snapshot, seenAt, mode, at = performance.now()) {
  if (!snapshot || !['live','polling'].includes(mode) || at - seenAt >= 15_000) return 'unknown';
  if (!snapshot.online) return 'offline';
  const lastSeen = snapshot.lastSeen ?? snapshot.device?.lastSeen;
  return lastSeen > 0 && snapshot.at + at - seenAt - lastSeen < 30_000
    ? 'online' : 'offline';
}`, [
        ['sampledAt / lastSeen', '采样时间用于判断读数新不新；云端最近一次有效心跳用于判断设备在不在线。在线设备有时也没有一条新鲜读数。'],
        ['seenAt / performance.now()', '收到快照后用浏览器的单调时钟继续计算过了多久。快照超过 15 秒没更新，设备在线状态就显示未知。'],
      ]),
    ],
  },
  {
    id: 'alerts', title: '平台怎么记录传感器异常',
    result: '云端根据设备心跳和采样质量记录异常，传感器恢复时给同一条告警补上恢复时间。',
    reason: '传感器短时读失败很常见。默认规则让传感器异常持续 10 秒再开告警，并记录当时的采样序号，答辩时可以回查这条证据。',
    sources: [
      excerpt('lib/rules.mjs', 'RuleEngine 的默认规则', 12, `const defaults=[{id:'device-offline',title:'设备离线',kind:'offline',holdMs:0,enabled:true},
  ...['pir','climate','light','card'].map(sensor=>({id:'sensor-'+sensor,title:{pir:'人体感应',climate:'温湿度',light:'光照',card:'称重'}[sensor]+'读数不可用',kind:'sensor',sensor,holdMs:10000,enabled:true}))];
for(const rule of defaults)this.db.prepare('INSERT OR IGNORE INTO rules VALUES(?,?)').run(rule.id,JSON.stringify(rule));`, [
        ['holdMs', '设备掉线和传感器读数故障各有规则。传感器异常需保持 10 秒；设备离线则按心跳是否过期判断。'],
      ]),
      excerpt('lib/rules.mjs', 'RuleEngine.evaluate() 记录故障开始', 47, `if(!condition)continue;
let state=old?.conditionKey===condition.key?old:{startedAt:now,episodeId:null};
if(!old||old.conditionKey!==condition.key)this.db.prepare('INSERT INTO rule_state VALUES(?,?,?,?,?)').run(rule.id,deviceId,condition.key,now,null);
if(!state.episodeId&&now-state.startedAt>=rule.holdMs){
  const episodeId=id(),data={title:rule.title,condition,conditionSince:state.startedAt,action:'record_alert',source:'platform-rule',simulation:false};
  this.db.prepare('INSERT INTO rule_episodes VALUES(?,?,?,?,?,?)').run(episodeId,rule.id,deviceId,now,null,JSON.stringify(data));
  this.db.prepare('UPDATE rule_state SET episodeId=? WHERE ruleId=? AND deviceId=?').run(episodeId,rule.id,deviceId);
  this.store.audit('rule.opened',{ruleId:rule.id,episodeId,deviceId,condition});
}`, [
        ['startedAt / episodeId', '记录异常最早出现的时间。等到持续时长达标，写一条告警；同一个故障还开着时沿用这条记录。'],
      ]),
    ],
  },
  {
    id: 'command', title: '遥控指令怎么执行并回报结果',
    result: '网页发出命令后，可以在链路页看到设备执行成功、失败或等待回执。',
    reason: 'MQTT 和 HTTPS 可能送来同一个命令。树莓派用编号识别重发，把已经执行过的结果原样回传，过期才到的指令会被拒绝。',
    sources: [
      excerpt('edge/edge_service.py', 'Edge.execute() 查找已经处理的命令', 352, `# MQTT 推送和 HTTPS 同步可能送来同一个编号。
# 如果之前已经执行，直接回传保存的结果，避免镜面或硬件再次动作。
saved = self.store.get("command:"+cid)
if saved:
    self.log_command('command.duplicate',cid,result=saved)
    if report:
        self.receipt(cid, saved)
    return saved
try:
    if command.get("expiresAt",command.get("expires",0)) < now_ms():
        result={'ok':False,'code':'expired','reply':'指令已过期，未执行。','at':now_ms()}
        self.store.put('command:'+cid,result)
        if report:self.receipt(cid,result)
        return result`, [
        ['saved', '拿到同一个命令编号时，先查本地上一次处理结果。有记录就回传该结果，设备动作只执行一次。'],
        ['expiresAt', '收到已经过期的常规命令，直接保存失败结果并回执，网页也能看到过期原因。'],
      ]),
      excerpt('lib/transport.mjs', 'acceptUplink() 保存设备执行回执', 112, `if(channel==='acks'){
  // 区分设备执行时间与平台收到回执的时间，按命令编号串回链路。
  store.ack(deviceId,frame.commandId,frame.result);
  recordHop(store,frame.commandId,'edgeExecuted',frame.result.at,{ok:frame.result.ok});
  recordHop(store,frame.commandId,'platformAck',now,{seq:frame.seq,quality:frame.quality});
}
db.exec('COMMIT');return{accepted:true,duplicate:false,deviceId,seq:frame.seq,persistedAt};`, [
        ['frame.result.ok', '设备执行结果里的成功标记会跟着回执入库。用同一个 commandId 串起云端下发、树莓派执行和平台接收三个时间点。'],
      ]),
    ],
  },
  {
    id: 'voice', title: '小镜怎么把说的话交给助手',
    result: '树莓派先把麦克风的 PCM 音频识别成文字，再把完整的一句话交给助手处理。',
    reason: '识别过程中会产生局部文字，播报也可能被麦克风录进去。等待一句话说完再交给助手，并拦掉短时间内重复识别出来的同句。',
    sources: [
      excerpt('edge/voice.py', 'Voice.listen() 初始化本地语音识别', 323, `from vosk import Model, KaldiRecognizer, SetLogLevel
SetLogLevel(-1)
cfg = self.edge.config["voice"]
path = (self.edge.root / cfg["model"]).resolve()
if not path.is_dir():
    raise ValueError("model missing")
model = Model(str(path))
rec = KaldiRecognizer(model, 16000)
boundary = SpeechBoundary(cfg.get("endpointSilenceSeconds", 0.9))
meter = InputMeter(time.monotonic())`, [
        ['KaldiRecognizer(model, 16000)', '用本地 Vosk 模型识别 16 kHz 音频。InputMeter 同时从输入抽取音量，用于监测页的麦克风曲线。'],
        ['SpeechBoundary', '记录一句话有没有说完，默认根据约 0.9 秒的静音判断结束。'],
      ]),
      excerpt('edge/voice.py', 'Voice.listen() 提交完整指令', 559, `if complete and heard_wake:
    instruction = text[match.end():] if match else text
    heard_wake, listening_until = False, 0
    if instruction and self.repeated(instruction, window=3.0):
        instruction = ""
    if instruction:
        wake_reply = False
        conversation_until = time.monotonic()+conv_seconds
        try:
            getattr(self.edge, "submit_assist", self.edge.assist)(instruction)`, [
        ['complete and heard_wake', '这条分支在已唤醒、指令识别完成后提取唤醒词后面的内容。提交前去掉短时间重复的句子。'],
      ]),
      excerpt('edge/edge_service.py', 'Edge.submit_assist() 在同一个入口分流', 510, `def submit_assist(self, utterance):
    # Capture remains live. Keep the newest sentence while cancelling an old turn.
    with self.lock:
        if getattr(self, 'timer_audio_active', None) is not None:
            return
        self.cancel_turn(keep_vision=True)
    vision = getattr(self, 'voice_vision', None)
    if vision is not None and vision.handle(utterance):
        return
    with self.lock:
        self.pending_assist = (utterance, self.assist_epoch)
        if getattr(self, "assist_worker_running", False):
            return
        self.assist_worker_running = True
    threading.Thread(target=self.assist_worker, daemon=True).start()`, [
        ['vision.handle(utterance)', '本地能直接处理的镜前视觉请求会进入视觉流程。其他句子交给后台助手线程，继续辨别模糊的视觉请求或走普通问答。'],
      ]),
    ],
  },
  {
    id: 'vision', title: '语音识图怎么拍照、识别和播报',
    result: '说「小镜小镜，看看我手里拿的是什么」，镜面先提示拍照，再发一张照片给云端视觉模型，树莓派播报答案。',
    reason: '每次拍照都有独立请求编号。照片可用后才发起模型问答，最后取该次请求的回答播报。等照片超时或失败时，语音会提示重试。',
    sources: [
      excerpt('edge/voice_vision.py', 'VoiceVision._start() 检查能否拍照', 255, `def _start(self, text):
    if self._privacy() or self.edge.stop.is_set():
        return
    if not self.edge.vision_capture.status()['available']:
        self._speak('镜前摄像头未启用或未识别，未拍摄。')
        return
    stamp = time.monotonic()
    digest = hashlib.sha256(text.encode('utf-8')).digest()
    previous, authorized_at = self.last_authorized
    if digest == previous and stamp - authorized_at < REPEAT_SECONDS:
        return
    turn = self.turn = Turn(text, uuid.uuid4().hex)`, [
        ['_privacy() / available', '隐私模式、设备停止或摄像头不可用时，不开始拍摄。短时间内重复识别同一句拍照请求也不会再启一轮。'],
      ]),
      excerpt('edge/voice_vision.py', 'VoiceVision._run() 创建请求并等待照片', 358, `try:
    if not self._active(turn):
        return
    started = self.edge.request(base, {'requestId': request_id, 'question': turn.question})
    if not isinstance(started, dict) or started.get('id') != request_id:
        return
    deadline = time.monotonic() + CAPTURE_SECONDS
    while self._active(turn) and time.monotonic() < deadline:
        observation = self.edge.request(path)
        if not isinstance(observation, dict):
            break
        state = observation.get('state')
        if state == 'ready' and self._active(turn):
            answered = self.edge.request(path + '/answer', {})
            if isinstance(answered, dict) and isinstance(answered.get('reply'), str):
                answer_text = answered['reply'].strip()[:1000]
                if answer_text:
                    reply = answer_text
                    model_replied = True
            break`, [
        ['request_id / state', '树莓派先创建本次请求，再用同一编号查询状态。收到 ready 后才调用 answer 发给模型识别。'],
      ]),
      excerpt('lib/vision.mjs', 'answerImage() 把问题和照片一起发给模型', 48, `  ...history,
  { role: 'user', content: [
    { type: 'text', text: question },
    { type: 'image_url', image_url: { url: image, detail: 'high' } }
  ] }
], { maxTokens: 900, timeout: ANSWER_TIMEOUT_MS });
const reply = plainReply(message.content);
assert(reply, '没有收到可用的视觉回答，请重新拍摄。', 502);
return { reply, model };`, [
        ['history / image_url', '对话历史用于理解你指的是什么，问题和这次拍摄的照片作为本轮用户输入。返回给语音的是整理过的纯文字回答。'],
      ]),
      excerpt('edge/voice_vision.py', 'VoiceVision._run() 播报并记录结果', 386, `    with self.edge.lock:
        if self.turn is turn:
            self.turn = None
            self.edge.voice_status = {'status': 'ready'}
            if model_replied and not self._privacy() and not self.edge.stop.is_set():
                self.recent_reply = RecentReply(request_id, reply, time.monotonic() + RECENT_SECONDS)
            self._speak(reply, lambda success: self._audit(
                'playback', request_id, modelReply=model_replied, ok=success))
finally:
    self._delete(request_id)`, [
        ['_speak / playback', '调用树莓派的同一套语音播报。播放完成后记下成功标记，供日志区分模型已返回与音箱已播完。'],
      ]),
    ],
  },
  {
    id: 'agent', title: 'AI 助手怎么查系统数据、联网和执行操作',
    result: '助手能读课表、任务和传感器历史，也能联网查资料。明确要求操作时，它会先核对意图与目标，再执行。',
    reason: '模型负责理解问题和选择工具。后端从当前系统找实际对象，例如用户说「完成这个提醒」，需要匹配到已知的提醒才可以改。',
    sources: [
      excerpt('lib/assistant.mjs', 'Assistant.respond() 先查本系统的说明', 245, `const projectAnswer=systemAnswer(s);
if(projectAnswer)return {reply:projectAnswer,source:'local'};`, [
        ['systemAnswer(s)', '从系统说明中回答已经有明确事实的问题，例如有哪些传感器、采用什么协议。当前读数和命令结果则要从实时数据或回执查询。'],
      ]),
      excerpt('lib/assistant.mjs', 'Assistant.agent() 把工具交给模型选择', 345, `for(let round=0;round<4;round++){
  const remaining=deadline-Date.now();assert(remaining>2500,'本次处理较久，请缩小问题后重试。',503);const result=await completion(messages,{tools:round===3?undefined:availableTools,maxTokens:1500,timeout:Math.min(25000,remaining)});lastMessage=result.message;if(!lastMessage.tool_calls?.length)break;
  assert(lastMessage.tool_calls.length<=4,'这条指令包含太多操作，请分开说。');messages.push({...lastMessage,content:lastMessage.content||null});
  for(const call of lastMessage.tool_calls){let output;const toolStarted=Date.now();const isAction=call.function?.name==='campus_action';try{assert(deadline-Date.now()>2000,'本次处理超时，未执行这一步。',503);const name=call.function?.name;assert(['campus_action','web_search','read_webpage'].includes(name),'AI 工具无效');const args=JSON.parse(call.function.arguments);`, [
        ['completion(messages, {tools: …})', '服务器把本轮对话和可用工具交给模型。模型有时直接回答，也可以请求查系统资料（campus_action）、联网搜索（web_search）或读网页（read_webpage）。'],
      ]),
      excerpt('lib/assistant.mjs', 'Assistant.authorizeTool() 核对原话和操作对象', 166, `  assert(matches.length,'没有找到你说的对象，请说明真实名称或编号。');
  assert(matches.length===1,'有多个或重名对象，请明确完整名称、日期或编号。');target=matches[0];
  const supplied=[a.taskId,a.timerId,a.instanceId].filter(v=>v!==undefined);
  assert(supplied.every(v=>v===target.id),'工具选择的对象与你说的名称不一致，本次未执行。');
  if(target.entity==='timer'){a.timerId=target.id;delete a.taskId;if(a.action==='complete_task')a.action='complete_reminder';}
  else if(target.entity==='task'){a.taskId=target.id;delete a.timerId;if(a.action==='complete_task'&&target.notes==='小镜提醒')a.action='complete_reminder';}else a.instanceId=target.id;
  if(target.title)intent=intent.split(target.title).join(target.entity==='course'?'课程':target.entity==='timer'?'提醒':'任务');
}
assert(authorizedAction(a.action,intent,a),'这句话没有明确要求这项操作，本次未执行。');`, [
        ['matches / authorizedAction', '从当前任务、提醒或课程中定位对象。找到的对象必须唯一，模型传来的编号要与它一致，操作也必须符合用户的实际要求。'],
      ]),
      excerpt('lib/agent.mjs', 'AgentCoordinator.work() 执行后等待设备回执', 52, `if(answer.command||answer.phoneCommand){
  const phone=!!answer.phoneCommand,delivered=answer.phoneCommand||answer.command;const readCommand=key=>phone?this.store.get('phone_command',key):this.store.commandById(key);step.recipient=phone?'phone':'mirror';
  step.commandId=delivered.id;step.status='waiting_receipt';this.save(run);this.publish();
  const until=Date.now()+this.receiptTimeout;
  while(Date.now()<until){const command=readCommand(step.commandId);if(command?.result||command?.state==='expired'){step.receipt=command;break;}if(this.cancelled(id))break;await this.sleep(250);}
  const latest=this.get(id);run=latest;Object.assign(run.steps[index],step);step=run.steps[index];
  const command=readCommand(step.commandId);step.receipt=command;
  step.status=command?.result?.ok===true?'succeeded':'failed';step.reply=command?.result?.reply||'设备回执未确认，后续步骤已停止。';`, [
        ['waiting_receipt / result.ok', '涉及镜面或手机的指令，用编号等对应设备回执。确认成功才记为 succeeded。'],
      ]),
    ],
  },
  {
    id: 'history-tool', title: 'AI 怎么查过去十分钟的温度',
    result: '大模型选择 read_history 工具，后端查云端 SQLite，用有效样本计算温湿度和光照的范围、平均值。',
    reason: '实际覆盖时间、有效帧数、采样时间和入库时间都可核对。上报稀疏或查询受限时，回答只说明能查到的范围。',
    sources: [
      excerpt('lib/assistant.mjs', 'Assistant.runTool() 调用历史读取工具', 285, `if(a.action==='read_history')return sensorHistory(this.store,{sensor:a.sensor,minutes:a.historyMinutes});`),
      excerpt('lib/capabilities.mjs', 'sensorHistory() 选有效读数再做统计', 38, `// 先筛出 quality 为 ok 的传感器读数，极值和平均值只用这一组计算。
// 缺测、失败和正常读数分别计数，回答时可以交代有多少采样支持结论。
const valid=rows.filter(r=>r.value?.quality==='ok'),qualityCounts={};for(const r of rows){const q=r.value?.quality||'missing';qualityCounts[q]=(qualityCounts[q]||0)+1;}
const numeric=values=>{const v=values.filter(Number.isFinite);return v.length?{min:Math.min(...v),max:Math.max(...v),mean:v.reduce((a,b)=>a+b,0)/v.length}:null;};
const statistics=sensor==='climate'?{temperature:numeric(valid.map(r=>r.value.value?.temperature)),humidity:numeric(valid.map(r=>r.value.value?.humidity))}:sensor==='light'?numeric(valid.map(r=>r.value.value)):null;`, [
        ['valid / qualityCounts', '只有质量标记为 ok 的帧参与统计，缺测、失败等情况也会单独计数。'],
        ['min / max / mean', '分别是最低值、最高值和算术平均值。温度、湿度、光照是数值，所以这三项可以做统计；人体移动和托盘返回的是状态。'],
      ]),
    ],
  },
  {
    id: 'departure', title: '出门提醒怎么知道要不要带卡',
    result: '按下一节课、步行用时和预留时间算出发点，再结合托盘和天气补充提醒。',
    reason: '安排什么时候走只需要课表和时间。托盘异常或读数过期时，请用户自行确认，避免把一条旧记录当成当前卡片状态。',
    sources: [
      excerpt('edge/departure.py', 'departure_brief() 计算出门时间', 6, `def departure_brief(upcoming,settings,state,weather,now,dismissed=None):
    if not upcoming or settings.get('departureEnabled') is False or settings.get('privacy'):
        return None
    departure=upcoming['startAt']-(settings.get('walkMinutes',10)+settings.get('bufferMinutes',5))*60000
    key='departure:'+upcoming['instanceId']
    if now<departure-15*60000 or now>upcoming['startAt'] or key==dismissed:
        return None`, [
        ['departure', '从下一节课开始时间减去步行和预留时间。只在接近建议出门时间时显示提醒。'],
      ]),
      excerpt('edge/departure.py', 'departure_brief() 根据托盘状态提醒带卡', 17, `# 课表决定提醒时机，卡片是否还在托盘上只用新鲜且有效的读数判断。
fresh=sensor.get('quality')=='ok' and isinstance(sensor.get('at'),(int,float)) and -3000<=now-sensor['at']<7000
if fresh and sensor.get('value')=='present':pieces.append('校园卡还在托盘')
elif not fresh:pieces.append('托盘读数暂不可用，请自行确认校园卡')`)],
  },
  {
    id: 'planning', title: '学习安排怎么避开已有课程',
    result: '排程先从可用时段扣掉课程和已有日程，再按截止时间、优先级依次分配学习时间。',
    reason: '顺序安排容易解释。时间不足时会列出还差多少分钟，用户在预览里确认后才保存。',
    sources: [
      excerpt('lib/planner.mjs', 'planWeek() 留出课前课后缓冲', 7, `const busy=occurrences(courses,settings,now-86400000,until,snapshot.overrides).map(c=>[c.startAt-15*60000,c.endAt+15*60000]);`, [
        ['busy', '课程前后各留 15 分钟。排程也会把已有日程放进占用列表，再把这些时间从可用时段里扣除。'],
      ]),
      excerpt('lib/planner.mjs', 'planWeek() 按截止时间和优先级排列', 7, `const pending=tasks.filter(t=>!t.done&&t.kind==='task'&&t.minutes&&t.due>now).sort((a,b)=>a.due-b.due||b.priority-a.priority);`, [
        ['pending / sort', '挑出未完成、填了预计用时、且截止时间还没到的任务。先安排截止更近的；时间相同，先安排优先级更高的。'],
      ]),
      excerpt('lib/planner.mjs', 'planWeek() 分配学习时间块', 7, `const n=Math.min(50,left,capacity);blocks.push({id:id(),taskId:t.id,title:t.title,start:s,end:s+n*60000});left-=n;available[i]=[s+(n+10)*60000,available[i][1]];`, [
        ['n / left / capacity', '每段最多 50 分钟，并且受任务剩余时长和空档容量限制。排完后，从剩余可用时间扣掉这段学习和 10 分钟缓冲。'],
      ]),
    ],
  },
  {
    id: 'pairing', title: '为什么看记录或遥控要配对',
    result: '输入配对码后，网页收到会话凭据。读取真实数据或下发指令时，后端查验这个会话。',
    reason: '讲解页面可以直接浏览。课表、传感器历史和设备控制有各自的接口，校验在后端进行，页面上的按钮状态不能替代权限判断。',
    sources: [excerpt('server.mjs', 'owner()', 42, `// 静态页面可以打开，读取真实记录和下发网页指令仍要检查配对后的会话。
function owner(req){const actor=sessions.actor(sessionToken(req));assert(actor,'请先输入配对码登录',401);return actor;}`)],
  },
];

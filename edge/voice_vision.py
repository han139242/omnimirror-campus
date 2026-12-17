"""Dispatch explicit voice requests through the one-shot mirror camera."""
# 语音识物对话。识别对当前画面的请求，协调拍摄和回答，也能处理对刚才画面的追问。
import hashlib
import re
import threading
import time
import unicodedata
import uuid
from dataclasses import dataclass, field
from http.client import HTTPException


REFUSALS = {'取消', '拒绝', '不拍', '别拍', '取消拍摄', '不要拍摄', '停止拍摄'}
CAPTURE_SECONDS = 32
REPEAT_SECONDS = 3
RECENT_SECONDS = 90

_WAKE_PREFIX = re.compile(r'^(?:[小晓筱][镜静京金睛精敬井景境靓婧经][，,、]*){1,2}')
_VISUAL = re.compile(
    r'^(?:请帮我|麻烦你|帮我|请)?(?:'
    r'(?:你)?(?:再|重新)?(?:看看|看一看|看一眼|看一下|看下)(?=.{0,32}(?:手里|手上|镜前|桌上|桌面|你看到))'
    r'|(?:你)?(?:再|重新)?(?:看看|看一看|看一眼|看一下|看下)[，,]?(?:这|那)(?:个|件|东西)?'
    r'(?:到底|究竟)?(?:是(?:什么|啥)(?:东西)?|是哪个|像什么|什么颜色)[呀啊吗么吧]?$'
    r'|(?:你)?看[,，]?(?=(?:我(?:的)?)?(?:手里|手上|镜前|桌上|桌面))'
    r'|你(?:现在|刚才)?看到(?:了)?什么'
    r'|(?:再拍|重拍|重新拍)(?:一下|一张(?:照片)?|照)?$'
    r'|(?:打开|开启|启动|开)(?:镜前|树莓派的)?摄像头$'
    r'|(?:用|打开|开启|启动|开)?(?:镜前|树莓派的)?摄像头(?:帮我)?'
    r'(?:拍一张|拍照|看看|看一看|看一眼|看一下))'
)
_NATURAL_VISUAL = re.compile(
    r'^(?:我(?:的)?(?:手里|手上|桌上|桌面)|镜头?前|桌上|桌面|'
    r'我(?:刚刚|刚才|刚|现在)?(?:拿(?:起来|着|的)|举(?:起来|着|的)|捧着|握着|拎着))'
    r'.{0,28}(?:是(?:什么|啥|哪个)|(?:什么|啥)(?:东西|颜色)|你(?:能)?(?:认得|认出)|(?:这些|那些).{0,6}什么)'
)
_COMPOUND = re.compile(r'然后|并且|再帮我|同时')
_NEGATED = re.compile(
    r'不要|别(?:帮我|给我)?(?:看|拍|开|用|录像|启动)|不拍|取消|停止(?:拍摄|看)|'
    r'不用|不必|无需|不需要|不许|不想|(?:关闭|关掉|关上|停用|禁用)(?:镜前|树莓派的)?(?:摄像头|镜头)'
)
_NEGATIVE_VISUAL = re.compile(
    r'摄像头|镜头|拍照|拍摄|拍一张|'
    r'(?:别|不要|不用|不必|无需|不想)(?:再|帮我|给我)?(?:看|拍).{0,32}(?:手里|手上|镜前)'
)
_NON_SCENE = re.compile(
    r'^[“「『"‘]|课表|日程|提醒|闹钟|接线|怎么接|如何接|针脚|引脚|驱动|安装摄像头|装摄像头|工作原理|'
    r'电脑桌面|桌面壁纸|桌面图标|桌面文件|屏幕截图|相册|(?:上传|发给你|发来)的?(?:照片|图片)|(?:照片|图片|视频|截图)(?:里|中|上)|'
    r'(?:我|你|他|她|老师|同学|别人)(?:刚才|之前)?(?:说的是|说过|说了|说[：:，,理])|'
    r'(?:他说|她说|老师说|别人说)|^[\w·]{1,12}说(?:过|了|[:，,]|(?=.{0,8}(?:手里|手上|镜前|摄像头)))|'
    r'复述|转述|引用|(?:如果|假如).{0,8}说|这句话|这句口令'
)
_CAPABILITY = re.compile(
    r'^(?:请问|我想问)?(?:你|小镜)?(?:有|会用|能用|可以用|能不能用|可不可以用|支持|有没有)'
    r'(?:摄像头|镜头|视觉识别|视觉|看图|拍照|拍摄)(?:能力|功能|问答)?[吗么]?$'
    r'|^(?:请问)?(?:你|小镜)?(?:现在)?(?:能不能|可不可以|能|可以|会)(?:用(?:摄像头|镜头))?'
    r'(?:看到|看见|识别|认出|看懂|看|拍)(?:我|东西|物品|画面|照片|图片|照|一张照片)[吗么]?$'
    r'|^(?:请问)?(?:你|小镜)?(?:的)?(?:摄像头|镜头|视觉)(?:能|可以)(?:做什么|干什么|干嘛|看东西吗)$'
)
_PREVIOUS_VISUAL = re.compile(
    r'(?:刚才|刚刚|上次).{0,32}(?:那一?张(?=照片|图片|画面|里|中|的|上面|[，,。]|$)|'
    r'(?:拍(?:过|到|的|了)|看(?:过|到|的|了)).{0,9}(?:什么|啥|哪个|东西|照片|图片))'
    r'|(?:上|前)一张(?:照片|图片|画面|里|中|的)'
)
_PREVIOUS_EXCLUDED = re.compile(r'^[“「『"‘]|上传|截图|相册|转述|再拍|重新拍|重拍')
_RECALL = re.compile(
    r'星号|重(?:复|说)|再(?:说|念|播)(?:一遍|一次)|没听清'
    r'|^(?:你)?(?:刚才|刚刚)(?:看|拍)(?:到|见)?了?(?:什么|啥)$'
    r'|^(?:刚才|刚刚)?(?:那|上|前)一?张(?:照片|图片|画面)?(?:里)?(?:是|有)什么$'
)
_REFERENTIAL = re.compile(
    r'^(?:(?:那|所以)[，,]?)*(?:它(?:们)?|(?:这|那)(?:件|上面|里面|个(?!周|星期|月|学期))|这(?=是|有)|上面|表面)'
    r'|^(?:那|所以)[，,]?(?:能(?:用来|拿来|做|当)|可以(?:用来|拿来|做|当)|是(?:什么|哪个|哪种)|'
    r'材质|颜色|尺寸|型号|牌子|怎么(?:用|拆|充电|开机))'
)
_FOLLOWUP_PROMPT = re.compile(r'什么|啥|哪|干嘛|能|可以|多少|几|怎么|如何|有没|吗|么|是不是|对不对|读一读|念一下')
_FOLLOWUP_FRAGMENT = re.compile(
    r'^(?:(?:那|所以)[，,]?)?(?:(?:它的|这个的|上面的)?(?:颜色|品牌|牌子|型号|材质|用途|尺寸|大小|价格)[呢吗么]?'
    r'|([\u4e00-\u9fff]{2,6})[，,]?\1(?:是|指)?(?:什么|啥|什么意思)[吗么]?)$'
)
_CORRECTION = re.compile(
    r'^(?:(?:我说的是|其实是|应该是|就是|是)?我的手机|'
    r'(?:(?:是|其实是|应该是)我的|不是[^，,]{1,18}[，,]?(?:而)?是|(?:我(?:说的|指的|拿的)|这(?:个|件)|那(?:个|件)|它|'
    r'(?:照片|图片)(?:里|中|上)?(?:的)?(?:那个|这个)?(?:物品|东西)?)(?:其实|应该)?(?:就是|是|叫))(.{1,30}))$'
)
_SCENE_CUE = re.compile(
    r'手里|手上|镜头?前|眼前|(?:我|你)(?:的)?面前|桌面|桌上|台面|'
    r'我(?:刚刚|刚才|刚|现在|把)?(?:拿(?!到|下)|举(?!例|报)|捧|握|拎|摆|放(?!弃|假|心))'
)
_SCENE_QUESTION = re.compile(
    r'什么|啥|哪个|哪种|几个|多少|认得|认出|认出来|分辨|辨认|看见|看到|看清|像不像|有没|吗|么'
)
_DEICTIC_QUESTION = re.compile(r'^(?:请问)?这(?:个|些|件|上面|里)?.{0,12}(?:认得|认出|辨认|写着|写的|写了|是什么|是啥|什么东西)')
_VISUAL_PREFIX = re.compile(
    r'^(?:请帮我|麻烦你|帮我|请)?(?:看|你(?:现在|刚才)?看|'
    r'(?:(?:用|打开|开启|启动|开)(?:镜前|树莓派的)?)?摄像)'
)


def normalize(text):
    value = unicodedata.normalize('NFKC', str(text))
    value = re.sub(r'\s+', '', value).strip('，,。.!！？?、:：;；')
    return _WAKE_PREFIX.sub('', value, count=1).lstrip('，,。.!！？?、:：;；')[:300]

# 把能明确判断的句子分为拍照、确认、否定、能力问询等意图。
def _route(text):
    local_visual = _VISUAL.match(text) or _NATURAL_VISUAL.match(text)
    scene = _DEICTIC_QUESTION.match(text) or _SCENE_CUE.search(text) and _SCENE_QUESTION.search(text)
    if _NEGATED.search(text) and (local_visual or scene or _NEGATIVE_VISUAL.search(text)):
        return 'denied'
    if local_visual and _COMPOUND.search(text):
        return 'combined'
    if (_PREVIOUS_VISUAL.search(text) and not _PREVIOUS_EXCLUDED.search(text)
            and not (_NEGATED.search(text) or _COMPOUND.search(text))):
        return 'previous'
    if _NON_SCENE.search(text):
        return 'ordinary'
    if _CAPABILITY.search(text):
        return 'capability'
    if not (local_visual or scene):
        return 'ordinary'
    if _COMPOUND.search(text):
        return 'combined'
    return 'capture' if local_visual else 'candidate'


def _is_referential_followup(text):
    if _SCENE_CUE.search(text) or _NEGATED.search(text) or _COMPOUND.search(text) or _PREVIOUS_EXCLUDED.search(text):
        return False
    correction = _CORRECTION.match(text)
    if correction:
        return not _NON_SCENE.search(correction[1] or '')
    return bool(not _NON_SCENE.search(text) and (_FOLLOWUP_FRAGMENT.match(text)
                or _REFERENTIAL.match(text) and _FOLLOWUP_PROMPT.search(text)))


def has_visual_denial(text):
    return bool(_NEGATED.search(normalize(text)))


def is_affirmative_visual_request(text):
    return _route(normalize(text)) == 'capture'


def is_negative_visual_request(text):
    return _route(normalize(text)) == 'denied'


def conflicts_with_visual_capture(text):
    text = normalize(text)
    return bool(_NEGATED.search(text) or _NON_SCENE.search(text)
                or _route(text) in ('denied', 'combined', 'capability', 'previous'))


def is_semantic_vision_candidate(text):
    return _route(normalize(text)) == 'candidate'


def is_visual_request(text):
    text = normalize(text)
    return _route(text) != 'ordinary'


def is_potential_visual_transcript(text):
    text = normalize(text)
    return bool(_VISUAL_PREFIX.match(text) or _DEICTIC_QUESTION.match(text) or _is_referential_followup(text)
                or _SCENE_CUE.search(text) and not _NON_SCENE.search(text))


@dataclass
class Turn:
    question: str
    request_id: str
    stopped: threading.Event = field(default_factory=threading.Event)


@dataclass(frozen=True)
class RecentReply:
    capture_id: str
    reply: str
    expires_at: float

# 保存本次视觉轮次和近期回答，避免旧回执进入另一轮语音对话。
class VoiceVision:
    def __init__(self, edge):
        self.edge = edge
        self.turn = None
        self.last_authorized = (b'', float('-inf'))
        self.cancel_generation = 0
        self.recent_reply = None

    def _privacy(self):
        settings = self.edge.store.get('plan', {}).get('settings', {})
        return settings.get('privacy') is not False or getattr(self.edge, 'speech_private', False)

    def _speak(self, text, on_complete=None):
        if self._privacy() or self.edge.stop.is_set():
            if on_complete:
                on_complete(False)
            return
        self.edge.speak(text, on_complete=on_complete)

    def _recent(self):
        if self.recent_reply and (self._privacy() or time.monotonic() >= self.recent_reply.expires_at):
            self.recent_reply = None
        return self.recent_reply
    # 根据当前状态和用户用语决定捕获、取消、追问还是交还给普通助手。
    def handle(self, utterance):
        text = normalize(utterance)
        route = _route(text)
        with self.edge.lock:
            recent = self._recent()
            turn = self.turn
            if turn and text in REFUSALS:
                self.cancel()
                self._speak('已取消这次视觉请求。')
                return True
            if turn and turn.question == text and not self._privacy() and not self.edge.stop.is_set():
                self.edge.voice_status = {'status': 'thinking', 'at': int(time.time() * 1000)}
                return True
            if turn:
                self.cancel()
            if route in ('ordinary', 'candidate'):
                return False
            if route == 'denied':
                self._speak('已取消这次视觉请求。')
            elif route == 'combined':
                self._speak('请单独说你想看的内容。')
            elif route == 'capability':
                self._describe_capability()
            elif route == 'previous':
                if recent and not _RECALL.search(text):
                    return False  # A new question about the last result needs the assistant worker.
                if recent:
                    self._say_status('通过语音重述刚才的镜前识别结果。',
                                     '刚才那张的识别结果是：' + recent.reply)
                else:
                    self._say_status('小镜可以拍照识别。刚才的结果现在读不到，你可以再让我看一眼。')
            else:
                self._start(text)
            return True

    def _describe_capability(self):
        if self.edge.vision_capture.status()['available']:
            self._say_status('镜前摄像头可用。你让我看眼前的物品时，我会拍一张照片识别。')
        else:
            self._say_status('我支持镜前单拍，目前摄像头还未启用或未识别。')

    def _say_status(self, status, spoken=None):
        if self._privacy() or self.edge.stop.is_set():
            return
        # Only the fixed status is shown or synced. Photo-derived text stays in memory.
        self.edge.show_answer(status)
        self._speak(spoken or status)

    def _start(self, text):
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
        turn = self.turn = Turn(text, uuid.uuid4().hex)
        self.recent_reply = None
        self.last_authorized = digest, stamp
        self._audit('authorized', turn.request_id)
        self.edge.voice_status = {'status': 'thinking', 'at': int(time.time() * 1000)}
        threading.Thread(target=self._run, args=(turn,), daemon=True).start()
    # 规则判断不充分时让云端帮助识别视觉意图，并校验原语音轮次仍然有效。
    def maybe_handle_semantic(self, utterance, epoch):
        text = normalize(utterance)
        route = _route(text)
        with self.edge.lock:
            recent = self._recent()
            followup = route == 'previous' or (recent is not None and route in ('ordinary', 'candidate')
                                                and _is_referential_followup(text))
            if route != 'candidate' and not followup:
                return False
            if self.edge.assist_epoch != epoch or self._privacy() or self.edge.stop.is_set():
                return True
            if followup and recent is None:
                self._say_status('刚才的识别结果现在读不到，你可以再让我看一眼。')
                return True
            generation = self.cancel_generation
            self.edge.voice_status = {'status': 'thinking', 'at': int(time.time() * 1000)}
        try:
            if followup:
                result = self.edge.request('vision/conversation', {'text': text, 'captureId': recent.capture_id})
            else:
                result = self.edge.request('vision/intent', {'text': text})
        except (OSError, ValueError, HTTPException):
            result = None
        with self.edge.lock:
            if (self.edge.assist_epoch != epoch or self.cancel_generation != generation
                    or self._privacy() or self.edge.stop.is_set()):
                return True
            self.edge.voice_status = {'status': 'ready'}
            if followup:
                if self._recent() is not recent:
                    return True
                reply = result.get('reply') if isinstance(result, dict) else None
                if isinstance(reply, str) and reply.strip():
                    self._say_status('通过语音回答刚才的镜前识别追问。', reply.strip()[:1000])
                else:
                    self._say_status('暂时无法继续追问。', '暂时答不了这个追问。刚才那张的识别结果是：' + recent.reply)
                return True
            intent = result.get('intent') if isinstance(result, dict) else None
            if intent == 'ordinary':
                return False
            if intent == 'capture':
                self._start(text)
            elif intent == 'capability':
                self._describe_capability()
            else:
                self._speak('请再说清楚想看镜前的什么。')
            return True

    def cancel(self):
        with self.edge.lock:
            self.cancel_generation += 1
            if self.recent_reply and self._privacy():
                self.recent_reply = None
            turn = self.turn
            if turn is None:
                return
            self.turn = None
            turn.stopped.set()
            self.edge.voice_status = {'status': 'ready'}
            threading.Thread(target=self._delete, args=(turn.request_id,), daemon=True).start()

    def _delete(self, request_id):
        try:
            self.edge.cancel_voice_vision_capture(request_id)
        except (OSError, ValueError, HTTPException):
            pass

    def _audit(self, stage, request_id, **metadata):
        log = getattr(self.edge, 'log_command', None)
        if log:
            try:
                log('vision.voice.' + stage, request_id, **metadata)
            except OSError:
                pass

    def _active(self, turn):
        with self.edge.lock:
            return self.turn is turn and not self.edge.stop.is_set() and not self._privacy()

    def _run(self, turn):
        request_id = turn.request_id
        base = 'vision/voice-captures'
        path = base + '/' + request_id
        reply = '这次视觉问答没有完成，请稍后重试。'
        model_replied = False
        try:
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
                    break
                if state != 'pending':
                    reply = '镜前没有返回可用照片，请检查镜面后重试。'
                    break
                turn.stopped.wait(.45)
        except (OSError, ValueError, HTTPException):
            pass
        finally:
            try:
                with self.edge.lock:
                    if self.turn is turn:
                        self.turn = None
                        self.edge.voice_status = {'status': 'ready'}
                        if model_replied and not self._privacy() and not self.edge.stop.is_set():
                            self.recent_reply = RecentReply(request_id, reply, time.monotonic() + RECENT_SECONDS)
                        self._speak(reply, lambda success: self._audit(
                            'playback', request_id, modelReply=model_replied, ok=success))
            finally:
                self._delete(request_id)

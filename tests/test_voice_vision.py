from http.client import IncompleteRead
from pathlib import Path
import sys
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, call

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'edge'))
from voice import select_final_transcript
from voice_vision import (
    RecentReply, VoiceVision, conflicts_with_visual_capture, is_affirmative_visual_request,
    is_negative_visual_request, is_potential_visual_transcript, is_semantic_vision_candidate,
    is_visual_request, normalize,
)


QUESTION = '你看看我手里拿的是什么'
ASR_QUESTION = '你看我手里拿的是什么'
SEMANTIC_QUESTION = '我刚把一个东西举到你面前，能认出来吗'
ANSWER = '你手里拿着一台蓝色计算器。'


class VoiceVisionTests(unittest.TestCase):
    def setUp(self):
        self.private = False
        self.closed = threading.Event()
        self.edge = SimpleNamespace(
            lock=threading.RLock(), stop=threading.Event(), voice_status={'status': 'ready'},
            assist_epoch=1,
            vision_capture=SimpleNamespace(status=lambda: {'available': True}),
            store=Mock(), request=Mock(), speak=Mock(), show_answer=Mock(),
            log_command=Mock(),
            cancel_voice_vision_capture=Mock(side_effect=lambda _: self.closed.set()),
        )
        self.edge.store.get.side_effect = lambda *_: {'settings': {'privacy': self.private}}
        self.vision = VoiceVision(self.edge)
        self.addCleanup(self.vision.cancel)

    def request_success(self, path, payload=None):
        if path == 'vision/voice-captures':
            return {'id': payload['requestId'], 'state': 'pending'}
        if path.endswith('/answer'):
            return {'reply': ANSWER}
        return {'state': 'ready'}

    def test_selects_only_camera_and_explicit_visual_intents(self):
        for question in (QUESTION, ASR_QUESTION, '小镜小镜，' + QUESTION, '看镜前摆了什么', '看一眼我手上的物品',
                         '你现在看到了什么？', '用摄像头看一眼', '打开树莓派的摄像头',
                         '你看看这个是什么', '看一下这是什么', '帮我看看那件是什么东西'):
            self.assertTrue(is_visual_request(question), question)
        for question in ('看看天气', '看我的课表', '你看这周的日程', '你看照片里他手里拿的是什么',
                         '看一下我的日程', '摄像头怎么接', '打开摄像头需要按什么键',
                         '摄像头如何接线', '下雨了吗', '确认拍摄', '看看这周的课表',
                         '看看我上传的图片', '别看这个是什么'):
            self.assertFalse(is_visual_request(question), question)

    def test_natural_scene_word_orders_and_non_live_context(self):
        for text in ('我手上这个你认得吗', '桌面这些什么', '我刚拿起来的这个是什么颜色', '我举的东西是什么'):
            self.assertTrue(is_affirmative_visual_request(text), text)
        for text in ('看看我上传的照片里他手里拿的是什么', '老师说你看我手里拿的是什么',
                     '“你看我手里拿的是什么”', '电脑桌面这些是什么', '看我的课表'):
            self.assertFalse(is_affirmative_visual_request(text), text)
            self.assertFalse(is_semantic_vision_candidate(text), text)
            self.assertTrue(conflicts_with_visual_capture(text), text)
        for text in ('别帮我看我手里拿的是什么', '别给我拍一张', '关闭摄像头'):
            self.assertTrue(is_negative_visual_request(text), text)
            self.assertTrue(conflicts_with_visual_capture(text), text)
        self.assertTrue(conflicts_with_visual_capture(QUESTION + '然后设闹钟'))

    def test_capability_questions_only_reply_locally(self):
        for text in ('你有视觉识别能力吗', '能不能用摄像头', '你有没有摄像头功能',
                     '你支持视觉识别吗', '你现在能不能看见我'):
            self.assertTrue(self.vision.handle(text), text)
            self.assertIn('拍一张', self.edge.speak.call_args.args[0])
            self.assertFalse(is_affirmative_visual_request(text), text)
        self.edge.request.assert_not_called()

    def test_recent_photo_followup_repeats_the_answer_without_a_second_capture(self):
        self.edge.request.side_effect = self.request_success
        self.assertTrue(self.vision.handle(QUESTION))
        self.assertTrue(self.closed.wait(2))
        self.edge.speak.reset_mock()
        for followup in ('我说的是你刚才说的星号星号那是什么玩意儿我刚才给你看的那张图片',
                         '你刚才看到了什么', '上一张照片是什么'):
            with self.subTest(followup=followup):
                self.assertTrue(self.vision.handle(followup))
                self.assertIn(ANSWER, self.edge.speak.call_args.args[0])
                self.assertFalse(is_affirmative_visual_request(followup))
        self.assertFalse(self.vision.handle('我刚才上传的那张图片'))
        self.assertEqual(self.edge.request.call_count, 3)
        self.assertNotIn(ANSWER, self.edge.show_answer.call_args.args[0])
        self.edge.store.put.assert_not_called()

    def test_recent_photo_followup_expires_and_is_cleared_on_privacy(self):
        self.vision.recent_reply = RecentReply('capture-id', ANSWER, 0)
        self.assertTrue(self.vision.handle('你刚才看到了什么'))
        self.assertNotIn(ANSWER, self.edge.speak.call_args.args[0])
        self.assertIsNone(self.vision.recent_reply)
        self.vision.recent_reply = RecentReply('capture-id', ANSWER, float('inf'))
        self.private = True
        self.vision.cancel()
        self.assertIsNone(self.vision.recent_reply)
        self.edge.request.assert_not_called()

    def test_contextual_questions_and_corrections_use_the_last_capture_without_a_new_photo(self):
        self.edge.request.side_effect = self.request_success
        self.assertTrue(self.vision.handle(QUESTION))
        self.assertTrue(self.closed.wait(2))
        capture = self.vision.recent_reply.capture_id
        self.edge.request.reset_mock()
        self.edge.request.side_effect = None
        self.edge.request.return_value = {'reply': '这次回答根据刚才的识别结果。'}
        followups = ('那它能用来干嘛', '这是哪个牌子的', '那刚才那张里的东西是什么材质',
                     '我的手机', '图片的物品是我的手机', '是我的手机', '我说的是我的手机',
                     '不是计算器，是手机', '颜色呢', '信号信号是什么')
        for text in followups:
            with self.subTest(text=text):
                self.assertFalse(self.vision.handle(text))
                self.assertTrue(self.vision.maybe_handle_semantic(text, 1))
                self.assertEqual(self.edge.request.call_args,
                                 call('vision/conversation', {'text': normalize(text), 'captureId': capture}))
                self.assertEqual(self.edge.speak.call_args.args[0], '这次回答根据刚才的识别结果。')
                self.assertNotIn('刚才的识别结果', self.edge.show_answer.call_args.args[0])
        self.assertEqual(self.edge.request.call_count, len(followups))
        self.edge.store.put.assert_not_called()

    def test_followup_context_leaves_general_requests_and_explicit_new_photo_on_their_normal_paths(self):
        self.vision.recent_reply = RecentReply('capture-id', ANSWER, float('inf'))
        for text in ('那天气怎么样', '这个星期天气如何', '那我的日程呢', '帮我设一个闹钟',
                     '找手机', '让手机响铃', '在手机上打开微信', '条件', '什么是物联网'):
            with self.subTest(text=text):
                self.assertFalse(self.vision.handle(text))
                self.assertFalse(self.vision.maybe_handle_semantic(text, 1))
        self.edge.request.assert_not_called()
        self.edge.request.side_effect = self.request_success
        self.assertTrue(self.vision.handle('你再看看我手上这个'))
        self.assertTrue(self.closed.wait(2))
        self.assertEqual(self.edge.request.call_args_list[0].args[0], 'vision/voice-captures')
        self.assertNotEqual(self.vision.recent_reply.capture_id, 'capture-id')
        self.assertTrue(is_affirmative_visual_request('重新拍一张照片'))

    def test_contextual_failure_recalls_only_an_unexpired_local_reply(self):
        self.vision.recent_reply = RecentReply('capture-id', ANSWER, float('inf'))
        self.edge.request.side_effect = TimeoutError()
        self.assertTrue(self.vision.maybe_handle_semantic('那它能用来干嘛', 1))
        self.assertIn(ANSWER, self.edge.speak.call_args.args[0])
        self.edge.speak.reset_mock()

        def expires_while_waiting(*_):
            self.vision.recent_reply = RecentReply('capture-id', ANSWER, time.monotonic() - 1)
            return {'reply': '过期的结果'}

        self.edge.request.side_effect = expires_while_waiting
        self.assertTrue(self.vision.maybe_handle_semantic('那刚才那张里的东西是什么材质', 1))
        self.edge.speak.assert_not_called()

    def test_contextual_reply_cannot_speak_after_a_new_utterance_or_privacy_change(self):
        self.vision.recent_reply = RecentReply('capture-id', ANSWER, float('inf'))

        def new_utterance(*_):
            self.edge.assist_epoch += 1
            return {'reply': '被打断的回答'}

        self.edge.request.side_effect = new_utterance
        self.assertTrue(self.vision.maybe_handle_semantic('它能用来干嘛', 1))

        def privacy_change(*_):
            self.private = True
            self.vision.cancel()
            self.private = False
            return {'reply': '隐私已变的回答'}

        self.edge.request.side_effect = privacy_change
        self.assertTrue(self.vision.maybe_handle_semantic('它能用来干嘛', 2))
        self.edge.speak.assert_not_called()
        self.edge.show_answer.assert_not_called()
        self.assertIsNone(self.vision.recent_reply)

    def test_semantic_refinement_cannot_override_a_conflicting_draft(self):
        refined = '小镜小镜现在帮我认一下我手里拿的这个是什么'
        self.assertTrue(is_semantic_vision_candidate(refined))
        for draft in ('小镜小镜别帮我看我手里拿的是什么', '小镜小镜你有视觉识别能力吗',
                      '小镜小镜你看我手里拿的是什么然后设闹钟'):
            with self.subTest(draft=draft):
                self.assertEqual(select_final_transcript(draft, refined), draft)

    def test_semantic_refinement_preserves_the_wake_word(self):
        draft = '小镜小镜我刚把一个动西举到你面签能认出来吗'
        self.assertTrue(is_semantic_vision_candidate(SEMANTIC_QUESTION))
        self.assertEqual(select_final_transcript(draft, SEMANTIC_QUESTION), '小镜小镜' + SEMANTIC_QUESTION)

    def test_semantic_fallback_starts_the_existing_capture_only_for_capture_result(self):
        self.assertFalse(self.vision.handle(SEMANTIC_QUESTION))
        self.assertTrue(is_semantic_vision_candidate(SEMANTIC_QUESTION))
        for text in ('这个你认得吗', '这上面写着啥', '这是什么东西', '眼前这件像不像玩具', '我面前这个能辨认吗'):
            self.assertTrue(is_semantic_vision_candidate(text), text)
            self.assertFalse(is_affirmative_visual_request(text), text)

        def request(path, payload=None):
            if path == 'vision/intent':
                return {'intent': 'capture'}
            return self.request_success(path, payload)

        self.edge.request.side_effect = request
        self.assertTrue(self.vision.maybe_handle_semantic(SEMANTIC_QUESTION, 1))
        self.assertTrue(self.closed.wait(2))
        calls = self.edge.request.call_args_list
        text = calls[0].args[1]['text']
        self.assertEqual(calls[0].args[0], 'vision/intent')
        self.assertEqual(calls[1].args[0], 'vision/voice-captures')
        self.assertEqual(calls[1].args[1]['question'], text)
        self.assertTrue(calls[-1].args[0].endswith('/answer'))
        self.edge.store.put.assert_not_called()

    def test_semantic_ordinary_ambiguous_or_failure_never_captures(self):
        self.edge.request.side_effect = [{'intent': 'ordinary'}, {'intent': 'ambiguous'}, TimeoutError()]
        self.assertFalse(self.vision.maybe_handle_semantic(SEMANTIC_QUESTION, 1))
        self.edge.speak.assert_not_called()
        self.assertTrue(self.vision.maybe_handle_semantic('这上面写着啥', 1))
        self.assertTrue(self.vision.maybe_handle_semantic('这个你认得吗', 1))
        self.assertIsNone(self.vision.turn)
        self.assertEqual([call.args[0] for call in self.edge.request.call_args_list], ['vision/intent'] * 3)

    def test_late_semantic_result_cannot_open_camera_after_new_input_or_privacy(self):
        def changed_epoch(*_):
            self.edge.assist_epoch = 2
            return {'intent': 'capture'}

        self.edge.request.side_effect = changed_epoch
        self.assertTrue(self.vision.maybe_handle_semantic(SEMANTIC_QUESTION, 1))
        self.assertTrue(self.vision.maybe_handle_semantic(SEMANTIC_QUESTION, 1))
        self.edge.request.assert_called_once()

        def flipped_privacy(*_):
            self.private = True
            self.vision.cancel()
            self.private = False
            return {'intent': 'capture'}

        self.edge.request.side_effect = flipped_privacy
        self.assertTrue(self.vision.maybe_handle_semantic(SEMANTIC_QUESTION, 2))
        self.assertIsNone(self.vision.turn)
        self.edge.log_command.assert_not_called()
        self.edge.speak.assert_not_called()

    def test_wake_and_unfinished_visual_transcript_are_private_before_intent_is_final(self):
        self.assertTrue(is_potential_visual_transcript('小镜小镜，看看我'))
        self.assertFalse(is_visual_request('小镜小镜，看看我'))
        self.assertTrue(is_potential_visual_transcript('用摄像'))
        self.assertFalse(is_potential_visual_transcript('小镜小镜，明天几点上课'))

    def test_single_request_calls_visual_endpoint_once_without_confirmation(self):
        self.edge.request.side_effect = self.request_success
        self.assertTrue(self.vision.handle('小镜小镜，' + ASR_QUESTION))
        self.assertTrue(self.closed.wait(2))
        start, poll, answer = self.edge.request.call_args_list
        capture_id = start.args[1]['requestId']
        self.assertEqual(start.args, ('vision/voice-captures', {'requestId': capture_id, 'question': ASR_QUESTION}))
        self.assertEqual(poll.args, ('vision/voice-captures/' + capture_id,))
        self.assertEqual(answer.args, ('vision/voice-captures/' + capture_id + '/answer', {}))
        self.edge.store.put.assert_not_called()
        self.edge.speak.assert_called_once()
        speech = self.edge.speak.call_args
        self.assertEqual(speech.args, (ANSWER,))
        speech.kwargs['on_complete'](True)
        authorized, playback = self.edge.log_command.call_args_list
        self.assertEqual(authorized.args, ('vision.voice.authorized', capture_id))
        self.assertFalse(authorized.kwargs)
        self.assertEqual(playback.args, ('vision.voice.playback', capture_id))
        self.assertEqual(playback.kwargs, {'modelReply': True, 'ok': True})
        self.edge.cancel_voice_vision_capture.assert_called_once_with(capture_id)
        self.assertTrue(self.vision.handle(ASR_QUESTION))
        self.assertEqual(self.edge.request.call_count, 3)
        self.assertFalse(self.vision.handle('确认'))

    def test_ordinary_confirmation_and_technical_questions_follow_old_flow(self):
        for text in ('确认', '确定', '摄像头如何接', '看看天气', '打开摄像头需要先接电吗', '取消我手里的手机闹钟'):
            self.assertFalse(self.vision.handle(text), text)
        self.edge.request.assert_not_called()
        self.edge.speak.assert_not_called()

    def test_negated_and_combined_requests_never_capture(self):
        for text in ('不要用摄像头看看', '别拍我手里的东西', QUESTION + '，不要拍照',
                     QUESTION + '，然后帮我设闹钟'):
            self.assertTrue(self.vision.handle(text), text)
        self.assertIsNone(self.vision.turn)
        self.edge.request.assert_not_called()

    def test_privacy_and_missing_camera_prevent_capture(self):
        self.private = True
        self.assertTrue(self.vision.handle(QUESTION))
        self.edge.speak.assert_not_called()
        self.private = False
        self.edge.vision_capture.status = lambda: {'available': False}
        self.assertTrue(self.vision.handle(QUESTION))
        self.assertIn('未启用', self.edge.speak.call_args.args[0])
        self.edge.request.assert_not_called()

    def test_interruption_while_waiting_for_photo_suppresses_model_call_and_reply(self):
        waiting = threading.Event()
        release = threading.Event()
        finished = threading.Event()

        def request(path, payload=None):
            if path == 'vision/voice-captures':
                return self.request_success(path, payload)
            waiting.set()
            release.wait(2)
            return {'state': 'ready'}

        original_run = self.vision._run

        def run(turn):
            try:
                original_run(turn)
            finally:
                finished.set()

        self.vision._run = run
        self.edge.request.side_effect = request
        self.assertTrue(self.vision.handle(QUESTION))
        self.assertTrue(waiting.wait(2))
        self.assertTrue(self.vision.handle(QUESTION))
        self.assertTrue(self.vision.handle('取消拍摄'))
        release.set()
        self.assertTrue(finished.wait(2))
        self.edge.speak.assert_called_once()
        self.assertIn('取消', self.edge.speak.call_args.args[0])
        self.assertEqual(self.edge.request.call_count, 2)
        self.assertTrue(self.edge.cancel_voice_vision_capture.called)

    def test_failed_cloud_response_releases_voice_turn(self):
        self.edge.request.side_effect = IncompleteRead(b'{}', 1)
        self.assertTrue(self.vision.handle(QUESTION))
        self.assertTrue(self.closed.wait(2))
        self.assertIsNone(self.vision.turn)
        self.assertEqual(self.edge.voice_status['status'], 'ready')
        self.assertIn('没有完成', self.edge.speak.call_args.args[0])


if __name__ == '__main__':
    unittest.main()

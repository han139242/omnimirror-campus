import test from 'node:test';
import assert from 'node:assert/strict';
import { systemAnswer, systemKnowledge } from '../lib/system-knowledge.mjs';

test('answers common project design questions from the same facts given to the model', () => {
  for (const [question, expected] of [
    ['你是谁？', /OmniMirror.*全知镜/],
    ['小镜小镜，请问全知镜的四层架构是什么？', /感知层.*网络层.*平台层.*应用层/],
    ['这个项目用了哪些传感器？', /PIR.*DHT11.*BH1750.*HX711/],
    ['网络层用的是什么协议？', /MQTT over WSS.*HTTPS/],
    ['历史记录存在哪里？', /SQLite.*\/records/],
    ['怎么实现下行控制？', /命令编号.*回传/],
    ['摄像头怎么工作？', /按需拍一张.*DeepSeek/],
    ['云端端口是多少？', /80.*8770.*8780/],
    ['小镜怎么联网查资料？', /搜索.*读取公开网页/],
  ]) {
    const answer = systemAnswer(question);
    assert.match(answer, expected);
    assert.ok(systemKnowledge.includes(answer));
  }
});

test('defers live state, external lookup, actions, and unclear requests', () => {
  for (const question of [
    '现在温湿度多少？', '你现在有摄像头吗？', 'PIR 还在线吗？', '蜂鸣器能响吗？',
    '读最近十分钟的历史', '联网查最新天气', '联网查一下小镜是怎么联网查资料的',
    '帮我拍一张', '帮我把音量调到百分之二十', '路由器怎么联网', '', undefined,
  ]) assert.equal(systemAnswer(question), null);
});

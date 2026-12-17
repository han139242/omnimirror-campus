import test from 'node:test';
import assert from 'node:assert/strict';
import { plainReply } from '../lib/reply-text.mjs';

test('plain reply removes emphasis and bullet stars from the mirror answer', () => {
  assert.equal(plainReply('这是**红色杯子**。\n* 材质像*陶瓷*。\n* 参考[1]。'), '这是红色杯子。\n材质像陶瓷。\n参考[1]。');
  assert.equal(plainReply('***可能***是水杯。'), '可能是水杯。');
});

test('plain reply preserves literal star runs, arithmetic and code', () => {
  const literals = '图中写着 ***；2*3*4、2**3**4；`*号*`。';
  assert.equal(plainReply(literals), literals);
  assert.equal(plainReply('两个\\*字面量\\*。'), '两个*字面量*。');
  assert.equal(plainReply('```text\n* actual symbol\n```'), '```text\n* actual symbol\n```');
});

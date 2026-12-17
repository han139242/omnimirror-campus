import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { VisionCaptures } from '../lib/vision.mjs';
import { Store } from '../lib/store.mjs';

const deviceId = 'vision-http-fixture';
const model = 'vision-model-fixture';
const question = 'What is the color of the card?';
const reply = 'vision-private-answer-fixture: The card is blue.';
const formattedReply = 'vision-private-answer-fixture: The card is **blue**.';
const objectCorrection = '我的手机';
const fullCorrection = '图片的物品是我的手机';
const followupReply = '明白，这是你的手机。';
const secondFollowupReply = '你已确认照片里的物品是你的手机。';
const gatedFollowup = '视觉会话私密追问挂起夹具';
const intentCases = [
  ['我举着的这个是什么？', 'capture'],
  ['镜子能看东西吗？', 'capability'],
  ['摄像头排线怎样接？', 'ordinary'],
  ['他问过你拍照没有。', 'ordinary'],
  ['你看看我昨天发的截图。', 'ordinary'],
  ['别拍，我在整理。', 'ordinary'],
  ['这个呢？', 'ambiguous'],
];
const invalidIntentResponses = [
  ['模拟模型多字段', '{"intent":"capture","extra":true}'],
  ['模拟模型无效 JSON', 'capture'],
  ['模拟模型未知标签', '{"intent":"record"}'],
  ['模拟模型不可用', null],
];
const jpeg = [
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAoHBwgHBgoICAgLCgoLDhgQDg0NDh0VFhEYIx8lJCIfIiEmKzcvJik0KSEiMEExNDk7Pj4+JS5ESUM8SDc9Pjv/',
  '2wBDAQoLCw4NDhwQEBw7KCIoOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozv/wAARCADwAUADASIAAhEBAxEB',
  '/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAb/xAAUEQEAAAAAAAAAAAAAAAAAAAAA',
  '/9oADAMBAAIRAxEAPwCkArk6', 'A'.repeat(598), '//2Q==',
].join('');

function photo(marker) {
  // A JPEG comment supplies a unique byte sequence to check for retention.
  const image = Buffer.from(jpeg, 'base64');
  const comment = Buffer.from(marker);
  const segment = Buffer.alloc(4);
  segment.writeUInt16BE(0xfffe, 0);
  segment.writeUInt16BE(comment.length + 2, 2);
  return 'data:image/jpeg;base64,' +
    Buffer.concat([image.subarray(0, 2), segment, comment, image.subarray(2)]).toString('base64');
}

async function freePort() {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  socket.close();
  await once(socket, 'close');
  return port;
}

async function startPlatform(t, { aiEnabled = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'campus-vision-http-'));
  const providerLog = join(dir, 'provider-calls.jsonl');
  const providerRelease = join(dir, 'provider-release');
  const preload = join(dir, 'offline-fetch.mjs');
  writeFileSync(preload, `
    import { appendFileSync, existsSync } from 'node:fs';
    import { createHash } from 'node:crypto';
    import { setTimeout as delay } from 'node:timers/promises';
    globalThis.fetch = async (input, options) => {
      if (String(input) !== process.env.CAMPUS_AI_URL) throw Error('External access blocked by test');
      const { messages, model, tools, response_format, max_tokens } = JSON.parse(options.body);
      const user = messages.filter(message => message.role === 'user');
      const content = user.at(-1)?.content;
      const textOnly = typeof content === 'string';
      const parts = Array.isArray(content) ? content : [];
      const photos = messages.flatMap(message => Array.isArray(message.content) ? message.content : []).filter(part => part.type === 'image_url');
      const text = textOnly ? content : parts.filter(part => part.type === 'text').map(part => part.text).join('');
      const digest = value => createHash('sha256').update(value || '').digest('hex');
      appendFileSync(process.env.TEST_VISION_PROVIDER_LOG, JSON.stringify({
        model, roles: messages.map(message => message.role), tools: tools?.length || 0,
        photos: photos.length, photoDigest: digest(photos[0]?.image_url.url), questionDigest: digest(text),
        ...(textOnly ? { response_format, max_tokens } : {}),
        ...(messages.length > 2 ? { contextDigests: messages.slice(1, -1).map(message => digest(message.content)) } : {}),
      }) + '\\n');
      const intents = new Map(${JSON.stringify([
        ...intentCases.map(([text, intent]) => [text, JSON.stringify({ intent })]),
        ...invalidIntentResponses,
      ])});
      const corrections = new Map(${JSON.stringify([[objectCorrection, '**' + followupReply + '**'], [fullCorrection, secondFollowupReply], [gatedFollowup, '模拟晚到的回答']])});
      if (text === ${JSON.stringify(gatedFollowup)}) {
        for (let i = 0; i < 250 && !existsSync(process.env.TEST_VISION_PROVIDER_RELEASE); i++) await delay(10);
      }
      const answer = !textOnly ? ${JSON.stringify(formattedReply)} : max_tokens === 500 ? corrections.get(text) : intents.get(text);
      if (answer === null) return Response.json({ error: 'Unavailable fixture' }, { status: 503 });
      return Response.json({ model, choices: [{ finish_reason: 'stop', message: { content: answer } }] });
    };
  `);
  const [port, mqttPort] = await Promise.all([freePort(), freePort()]);
  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, 'server.mjs'], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: {
      ...process.env,
      CAMPUS_DATA_DIR: dir, CAMPUS_HOST: '127.0.0.1', CAMPUS_PORT: String(port),
      CAMPUS_MQTT_PORT: String(mqttPort), CAMPUS_DEVICE_ID: deviceId,
      CAMPUS_DEMO: 'no', CAMPUS_TLS_DIR: '',
      CAMPUS_AI_APPROVED: aiEnabled ? 'yes' : 'no', CAMPUS_AI_VISION: 'yes', CAMPUS_AI_KEY: 'offline-test-key',
      CAMPUS_AI_URL: 'https://vision-model.fixture.invalid/chat/completions', CAMPUS_AI_MODEL: model,
      TEST_VISION_PROVIDER_LOG: providerLog,
      TEST_VISION_PROVIDER_RELEASE: providerRelease,
    },
  });
  const exited = once(child, 'exit');
  let errors = '';
  child.stdout.resume();
  child.stderr.on('data', chunk => { errors += chunk; });
  t.after(async () => {
    child.kill();
    await exited;
    rmSync(dir, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + port;
  for (let attempt = 0; attempt < 100; attempt++) {
    if ((await fetch(base + '/api/health').catch(() => null))?.ok) break;
    if (attempt === 99 || child.exitCode !== null) assert.fail('Vision platform did not start: ' + errors);
    await delay(50);
  }
  const { ownerPin, deviceToken } = JSON.parse(readFileSync(join(dir, 'access.json'), 'utf8'));
  const device = { Authorization: 'Bearer ' + deviceToken };
  async function request(path, { method = 'GET', headers, body } = {}) {
    const response = await fetch(base + path, {
      method, headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, headers: response.headers, data: await response.json() };
  }
  async function login() {
    const result = await request('/api/login', { method: 'POST', body: { pin: ownerPin } });
    assert.equal(result.status, 200);
    return { Cookie: result.headers.get('set-cookie').split(';')[0] };
  }
  const owner = await login();
  const other = await login();
  let seq = 0;
  async function report(channel, fields) {
    const result = await request('/api/device/' + channel, {
      method: 'POST', headers: device, body: { deviceId, seq: ++seq, sampledAt: Date.now(), quality: 'ok', ...fields },
    });
    assert.equal(result.status, 200, JSON.stringify(result.data));
  }
  await report('status', { online: true });
  await report('telemetry', { state: { displayMode: 'awake', camera: { configured: true, available: true } } });
  const modelCalls = () => existsSync(providerLog)
    ? readFileSync(providerLog, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    : [];
  return { request, report, dir, owner, other, device, modelCalls, releaseModel: () => writeFileSync(providerRelease, '') };
}

const ownerCaptures = '/api/vision/captures';
const deviceCaptures = '/api/device/vision/captures';
const voiceCaptures = '/api/device/vision/voice-captures';
const visionIntent = '/api/device/vision/intent';
const visionConversation = '/api/device/vision/conversation';
const digest = value => createHash('sha256').update(value).digest('hex');

function assertPrivateContentNotStored(dir, privateValues) {
  for (const name of ['campus.sqlite', 'campus.sqlite-wal']) {
    const file = join(dir, name);
    if (!existsSync(file)) continue;
    const contents = readFileSync(file);
    for (const value of privateValues) {
      assert.equal(contents.includes(Buffer.from(value)), false, name + ' retained private content');
    }
  }
}

test('vision intent returns a strict text-only label without scheduling a capture or storing the utterance', { timeout: 20000 }, async t => {
  const { request, report, dir, owner, device, modelCalls } = await startPlatform(t);
  const classify = (text, headers = device) => request(visionIntent, { method: 'POST', headers, body: { text } });
  assert.equal((await classify(intentCases[0][0], owner)).status, 401);
  assert.equal((await classify('')).status, 400);
  assert.equal((await classify('哈'.repeat(301))).status, 400);
  assert.deepEqual(modelCalls(), []);

  const samples = [...intentCases, ...invalidIntentResponses.map(([text]) => [text, 'ambiguous'])];
  for (const [text, intent] of samples) {
    const result = await classify(text);
    assert.equal(result.status, 200);
    assert.deepEqual(result.data, { intent });
  }
  assert.deepEqual(modelCalls(), samples.map(([text]) => ({
    model, roles: ['system', 'user'], tools: 0, photos: 0,
    photoDigest: digest(''), questionDigest: digest(text),
    response_format: { type: 'json_object' }, max_tokens: 64,
  })));
  const sync = await request('/api/device/sync', { headers: device });
  assert.equal(sync.status, 200);
  assert.deepEqual(sync.data.commands, []);
  assertPrivateContentNotStored(dir, samples.map(([text]) => text));

  const capability = async () => (await request('/api/agent/capabilities', { headers: owner })).data;
  const available = await capability();
  assert.equal(available.camera.available, true);
  assert.match(available.camera.description, /语音请求.*镜面提示后拍一张/);
  assert.equal(available.tools.some(tool => /capture|camera|vision/.test(tool.name)), false);
  await report('telemetry', { state: { displayMode: 'awake', camera: { available: false } } });
  const unavailable = await capability();
  assert.equal(unavailable.camera.available, false);
  assert.match(unavailable.camera.description, /暂不可用/);

  const settings = await request('/api/state', { headers: owner });
  assert.equal((await request('/api/settings', {
    method: 'PUT', headers: owner, body: { version: settings.data.version, settings: { privacy: true } },
  })).status, 200);
  assert.deepEqual((await classify(intentCases[0][0])).data, { intent: 'ambiguous' });
  assert.equal(modelCalls().length, samples.length);
});

test('disabled cloud AI leaves vision intent unconfirmed', { timeout: 20000 }, async t => {
  const { request, device, modelCalls } = await startPlatform(t, { aiEnabled: false });
  const result = await request(visionIntent, {
    method: 'POST', headers: device, body: { text: intentCases[0][0] },
  });
  assert.equal(result.status, 200);
  assert.deepEqual(result.data, { intent: 'ambiguous' });
  assert.deepEqual(modelCalls(), []);
});

test('a paired owner must confirm the same capture before the model sees it', { timeout: 20000 }, async t => {
  const { request, dir, owner, other, device, modelCalls } = await startPlatform(t);
  const requestId = 'vision-confirm-fixture-01';
  const create = headers => request(ownerCaptures, { method: 'POST', headers, body: { requestId } });
  assert.equal((await create()).status, 401);
  const pending = await create(owner);
  assert.equal(pending.status, 202, JSON.stringify(pending.data));
  assert.equal(pending.data.state, 'pending');
  assert.equal(pending.data.id, requestId);
  assert.ok(pending.data.expiresAt > Date.now());
  assert.equal((await create(owner)).data.id, requestId);
  const path = ownerCaptures + '/' + requestId;
  const devicePath = deviceCaptures + '/' + requestId;
  const sync = await request('/api/device/sync', { headers: device });
  assert.equal(sync.status, 200);
  const command = sync.data.commands.find(row => row.id === requestId);
  assert.equal(command?.action, 'capture_vision');
  assert.deepEqual(command.params, {});
  assert.equal((await request(devicePath, { headers: owner })).status, 401);
  assert.equal((await request(devicePath, { headers: device })).status, 200);
  const ask = (headers, text = question) => request(path + '/ask', {
    method: 'POST', headers, body: { question: text },
  });
  assert.equal((await ask(owner)).status, 409);
  const marker = 'vision-private-image-fixture-01';
  const frame = { image: photo(marker), capturedAt: Date.now() };
  const upload = (headers, data = frame) => request(devicePath, { method: 'POST', headers, body: data });
  assert.equal((await upload(owner)).status, 401);
  assert.equal((await upload(device)).status, 200);
  assert.equal((await upload(device)).status, 200);
  assert.equal((await upload(device, { ...frame, image: photo('different-photo') })).status, 409);
  assert.deepEqual(modelCalls(), []);

  const preview = await request(path, { headers: owner });
  assert.equal(preview.status, 200);
  assert.equal(preview.data.state, 'ready');
  assert.equal(preview.data.image, frame.image);
  assert.equal(preview.data.capturedAt, frame.capturedAt);
  assert.equal(preview.headers.get('Cache-Control'), 'no-store');
  const forbiddenPreview = await request(path, { headers: other });
  assert.ok([403, 404].includes(forbiddenPreview.status));
  assert.equal(forbiddenPreview.data.image, undefined);
  assert.ok([403, 404].includes((await ask(other)).status));
  assert.deepEqual(modelCalls(), []);

  const answer = await ask(owner);
  assert.equal(answer.status, 200, JSON.stringify(answer.data));
  assert.deepEqual(answer.data, { reply, capturedAt: frame.capturedAt, model });
  assert.deepEqual((await ask(owner)).data, answer.data);
  assert.equal((await ask(owner, 'Tell me something else')).status, 409);
  assert.equal((await upload(device)).status, 200);
  assert.deepEqual(modelCalls(), [{
    model, roles: ['system', 'user'], tools: 0, photos: 1,
    photoDigest: digest(frame.image), questionDigest: digest(question),
  }]);
  const answered = await request(path, { headers: owner });
  assert.equal(answered.data.state, 'answered');
  assert.equal(answered.data.image, undefined);
  assertPrivateContentNotStored(dir, [marker, frame.image, frame.image.split(',')[1], question, reply]);
});

test('the authenticated device can answer its own voice capture exactly once', { timeout: 20000 }, async t => {
  const { request, dir, owner, device, modelCalls } = await startPlatform(t);
  const unrelatedId = 'vision-web-isolation-fixture';
  const unrelatedOwnerPath = ownerCaptures + '/' + unrelatedId;
  const unrelatedVoicePath = voiceCaptures + '/' + unrelatedId;
  assert.equal((await request(ownerCaptures, {
    method: 'POST', headers: owner, body: { requestId: unrelatedId },
  })).status, 202);
  assert.equal((await request(unrelatedVoicePath, { headers: device })).status, 404);
  assert.equal((await request(unrelatedVoicePath + '/answer', {
    method: 'POST', headers: device, body: {},
  })).status, 404);
  assert.equal((await request(unrelatedVoicePath, { method: 'DELETE', headers: device })).status, 404);
  assert.equal((await request(unrelatedOwnerPath, { method: 'DELETE', headers: owner })).status, 200);

  const requestId = 'vision-voice-confirmed-fixture';
  const voiceQuestion = 'Which color is the card in front of the mirror?';
  const create = (headers, question = voiceQuestion) => request(voiceCaptures, {
    method: 'POST', headers, body: { requestId, question },
  });
  assert.equal((await create(owner)).status, 401);
  assert.equal((await create(device, '')).status, 400);
  const started = await create(device);
  assert.equal(started.status, 202, JSON.stringify(started.data));
  assert.deepEqual(Object.keys(started.data).sort(), ['expiresAt', 'id', 'state']);
  assert.equal(started.data.id, requestId);
  assert.equal(started.data.state, 'pending');
  assert.deepEqual((await create(device)).data, started.data);
  assert.equal((await create(device, 'Ask a different question')).status, 409);

  const path = voiceCaptures + '/' + requestId;
  const ownerPath = ownerCaptures + '/' + requestId;
  const devicePath = deviceCaptures + '/' + requestId;
  assert.equal((await request(path, { headers: owner })).status, 401);
  assert.equal((await request(ownerPath, { headers: owner })).status, 404);
  assert.equal((await request(ownerPath + '/ask', {
    method: 'POST', headers: owner, body: { question: voiceQuestion },
  })).status, 404);
  const command = (await request('/api/device/sync', { headers: device })).data.commands.find(row => row.id === requestId);
  assert.equal(command?.action, 'capture_vision');
  assert.deepEqual(command.params, {});

  const ask = (body = {}) => request(path + '/answer', { method: 'POST', headers: device, body });
  assert.equal((await ask()).status, 409);
  assert.equal((await request(devicePath, { headers: device })).status, 200);
  const marker = 'vision-voice-private-image-fixture';
  const frame = { image: photo(marker), capturedAt: Date.now() };
  assert.equal((await request(devicePath, { method: 'POST', headers: device, body: frame })).status, 200);
  const ready = await request(path, { headers: device });
  assert.equal(ready.status, 200);
  assert.equal(ready.data.state, 'ready');
  assert.equal(ready.data.capturedAt, frame.capturedAt);
  assert.equal(ready.data.image, undefined);
  assert.equal(ready.data.question, undefined);
  assert.equal((await ask({ question: 'Override the confirmed question' })).status, 400);
  assert.deepEqual(modelCalls(), []);

  const answers = await Promise.all([ask(), ask()]);
  const expectedAnswer = { reply, capturedAt: frame.capturedAt, model };
  for (const answer of answers) {
    assert.equal(answer.status, 200, JSON.stringify(answer.data));
    assert.deepEqual(answer.data, expectedAnswer);
  }
  const result = await request(path, { headers: device });
  assert.equal(result.data.state, 'answered');
  assert.equal(result.data.reply, reply);
  assert.equal(result.data.image, undefined);
  assert.equal((await create(device, 'Ask a different question')).status, 409);
  assert.deepEqual(modelCalls(), [{
    model, roles: ['system', 'user'], tools: 0, photos: 1,
    photoDigest: digest(frame.image), questionDigest: digest(voiceQuestion),
  }]);
  assert.equal((await request(path, { method: 'DELETE', headers: device })).status, 200);
  assert.equal((await request(path, { headers: device })).data.reply, undefined);
  assert.equal((await ask()).status, 409);
  assertPrivateContentNotStored(dir, [marker, frame.image, frame.image.split(',')[1], voiceQuestion, reply]);
});

test('the voice conversation carries fresh device context and accepts corrections without a second photo', { timeout: 20000 }, async t => {
  const { request, dir, owner, device, modelCalls, releaseModel } = await startPlatform(t);
  const ordinaryQuestion = '你有摄像头功能吗？';
  const ordinary = await request('/api/device/assistant', { method: 'POST', headers: device, body: { text: ordinaryQuestion } });
  assert.equal(ordinary.status, 200);
  const ownerOnly = '你支持视觉识别吗？';
  assert.equal((await request('/api/assistant', { method: 'POST', headers: owner, body: { text: ownerOnly } })).status, 200);
  assert.deepEqual(modelCalls(), []);

  async function completeVoiceCapture(captureId, visualQuestion) {
    const created = await request(voiceCaptures, { method: 'POST', headers: device,
      body: { requestId: captureId, question: visualQuestion } });
    assert.equal(created.status, 202, JSON.stringify(created.data));
    const image = photo(captureId + '-private-jpeg');
    assert.equal((await request(deviceCaptures + '/' + captureId, { method: 'POST', headers: device,
      body: { image, capturedAt: Date.now() } })).status, 200);
    const answer = await request(voiceCaptures + '/' + captureId + '/answer', { method: 'POST', headers: device, body: {} });
    assert.equal(answer.status, 200);
    assert.equal(answer.data.reply, reply);
    // The edge uses DELETE to promptly release the one-shot capture after delivery.
    assert.equal((await request(voiceCaptures + '/' + captureId, { method: 'DELETE', headers: device })).status, 200);
    return image;
  }
  const captureId = 'vision-conversation-first';
  const visualQuestion = '镜前这件物品到底是什么？';
  const image = await completeVoiceCapture(captureId, visualQuestion);
  const followup = (text, id = captureId, headers = device) => request(visionConversation, { method: 'POST', headers,
    body: { captureId: id, text } });
  assert.equal((await followup(objectCorrection, captureId, owner)).status, 401);
  assert.equal((await followup(objectCorrection, 'another-capture-id')).status, 404);
  assert.equal((await followup('', captureId)).status, 400);
  const first = await followup(objectCorrection);
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.deepEqual(first.data, { reply: followupReply });
  const second = await followup(fullCorrection);
  assert.equal(second.status, 200, JSON.stringify(second.data));
  assert.deepEqual(second.data, { reply: secondFollowupReply });

  const [vision, firstCall, secondCall] = modelCalls();
  const ordinaryDigests = [digest(ordinaryQuestion), digest(ordinary.data.reply)];
  assert.deepEqual(vision.contextDigests, ordinaryDigests);
  assert.equal(vision.contextDigests.includes(digest(ownerOnly)), false);
  assert.equal(vision.questionDigest, digest(visualQuestion));
  assert.equal(vision.photoDigest, digest(image));
  assert.equal(vision.photos, 1);
  const expectedFirstContext = [...ordinaryDigests, digest(visualQuestion), digest('上次照片识别结果：' + reply)];
  assert.deepEqual(firstCall.contextDigests, expectedFirstContext);
  assert.deepEqual(secondCall.contextDigests, [...expectedFirstContext, digest(objectCorrection), digest(followupReply)]);
  assert.equal(firstCall.questionDigest, digest(objectCorrection));
  assert.equal(secondCall.questionDigest, digest(fullCorrection));
  assert.ok([firstCall, secondCall].every(call => call.photos === 0 && call.tools === 0 && call.model === model));
  const sync = await request('/api/device/sync', { headers: device });
  assert.equal(sync.data.commands.length, 1);
  assert.equal(sync.data.commands[0].id, captureId);
  assertPrivateContentNotStored(dir, [image, visualQuestion, reply, objectCorrection, fullCorrection, followupReply, secondFollowupReply]);

  const newCaptureId = 'vision-conversation-second';
  await completeVoiceCapture(newCaptureId, '这是另一件物品吗？');
  assert.equal((await followup(objectCorrection)).status, 404);
  const pending = followup(gatedFollowup, newCaptureId);
  for (let i = 0; i < 150 && modelCalls().length < 5; i++) await delay(10);
  assert.equal(modelCalls().at(-1).questionDigest, digest(gatedFollowup));
  assert.equal((await followup(objectCorrection, newCaptureId)).status, 409);
  for (const privacy of [true, false]) {
    const settings = await request('/api/state', { headers: owner });
    assert.equal((await request('/api/settings', { method: 'PUT', headers: owner,
      body: { version: settings.data.version, settings: { privacy } } })).status, 200);
  }
  releaseModel();
  assert.equal((await pending).status, 410);
  assert.equal((await followup(objectCorrection, newCaptureId)).status, 404);
  assertPrivateContentNotStored(dir, [gatedFollowup, '模拟晚到的回答']);
});

test('voice conversation expires and retains only a bounded recent ordinary transcript', async t => {
  const store = new Store(':memory:');
  t.after(() => store.db.close());
  const now = Date.now();
  const tooOld = { role: 'assistant', content: 'too old', at: now - 120_001 };
  const fresh = Array.from({ length: 8 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: String(i).repeat(601), at: now }));
  let clock = now, received;
  const captures = new VisionCaptures(store, deviceId, { checkReady() {}, now: () => clock,
    ordinaryHistory: () => [tooOld, ...fresh], recognize: async (_image, _question, ordinary) => {
      received = ordinary;
      return { reply, model };
    }, converse: async () => assert.fail('expired conversation reached the model') });
  const id = 'voice-conversation-expiry';
  captures.start(id, captures.voiceActor, question);
  captures.upload(id, { image: photo('expiry-fixture'), capturedAt: now });
  await captures.ask(id, captures.voiceActor);
  assert.deepEqual(received, fresh.slice(-6).map(({ role, content }) => ({ role, content: content.slice(0, 600) })));
  clock += 90_001;
  await assert.rejects(captures.followup(id, objectCorrection), { status: 410 });
  await assert.rejects(captures.followup(id, objectCorrection), { status: 404 });
});

test('cancelling a capture revokes camera preflight and prevents late photo submission', { timeout: 20000 }, async t => {
  const { request, owner, device, modelCalls } = await startPlatform(t);
  const created = await request(ownerCaptures, {
    method: 'POST', headers: owner, body: { requestId: 'vision-cancel-fixture-01' },
  });
  assert.equal(created.status, 202, JSON.stringify(created.data));
  const path = ownerCaptures + '/' + created.data.id;
  const devicePath = deviceCaptures + '/' + created.data.id;
  assert.equal((await request(devicePath, { headers: device })).status, 200);
  assert.equal((await request(path, { method: 'DELETE', headers: owner })).status, 200);
  const upload = await request(devicePath, { method: 'POST', headers: device, body: {
    image: photo('vision-cancelled-image'), capturedAt: Date.now(),
  } });
  const preflight = await request(devicePath, { headers: device });
  assert.ok([404, 409, 410].includes(upload.status));
  assert.ok([404, 409, 410].includes(preflight.status));

  const lateId = 'vision-delayed-start-fixture';
  const latePath = ownerCaptures + '/' + lateId;
  assert.equal((await request(latePath, { method: 'DELETE' })).status, 401);
  assert.equal((await request(latePath, { method: 'DELETE', headers: owner })).status, 200);
  const lateCreate = await request(ownerCaptures, {
    method: 'POST', headers: owner, body: { requestId: lateId },
  });
  assert.equal(lateCreate.status, 410);
  const sync = await request('/api/device/sync', { headers: device });
  assert.equal(sync.status, 200);
  assert.equal(sync.data.commands.some(command => command.id === lateId), false);
  assert.deepEqual(modelCalls(), []);
});

test('enabling privacy invalidates an uploaded preview before it can reach the model', { timeout: 20000 }, async t => {
  const { request, owner, other, device, modelCalls } = await startPlatform(t);
  async function readyCapture(requestId) {
    const created = await request(ownerCaptures, {
      method: 'POST', headers: owner, body: { requestId },
    });
    assert.equal(created.status, 202, JSON.stringify(created.data));
    const path = ownerCaptures + '/' + created.data.id;
    const devicePath = deviceCaptures + '/' + created.data.id;
    assert.equal((await request(devicePath, { headers: device })).status, 200);
    const frame = { image: photo('vision-privacy-switch-image'), capturedAt: Date.now() };
    const upload = await request(devicePath, { method: 'POST', headers: device, body: frame });
    assert.equal(upload.status, 200);
    assert.equal((await request(path, { headers: owner })).data.image, frame.image);
    return path;
  }
  async function setPrivacy(privacy) {
    const state = await request('/api/state', { headers: other });
    assert.equal(state.status, 200);
    const result = await request('/api/settings', {
      method: 'PUT', headers: other, body: { version: state.data.version, settings: { privacy } },
    });
    assert.equal(result.status, 200, JSON.stringify(result.data));
  }
  const path = await readyCapture('vision-privacy-fixture-01');
  await setPrivacy(true);
  const privatePreview = await request(path, { headers: owner });
  assert.ok([200, 403, 404, 410].includes(privatePreview.status));
  assert.equal(privatePreview.data.image, undefined);

  const ask = path => request(path + '/ask', { method: 'POST', headers: owner, body: { question } });
  assert.ok([403, 404, 409, 410].includes((await ask(path)).status));
  await setPrivacy(false);
  assert.equal((await request(path, { headers: owner })).data.image, undefined);
  assert.ok([403, 404, 409, 410].includes((await ask(path)).status));

  const secondPath = await readyCapture('vision-privacy-fixture-02');
  await setPrivacy(true);
  await setPrivacy(false);
  assert.equal((await request(secondPath, { headers: owner })).data.image, undefined);
  assert.ok([403, 404, 409, 410].includes((await ask(secondPath)).status));
  assert.deepEqual(modelCalls(), []);
});

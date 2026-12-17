import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../lib/store.mjs';
import { createPhonePair, phoneSync } from '../lib/phone.mjs';
import { queuePhoneDepartureReminders } from '../lib/phone-reminders.mjs';

const at = (clock, day = '2026-11-30') => Date.parse(`${day}T${clock}+08:00`);

function fixture(t) {
  const store = new Store(':memory:');
  t.after(() => store.db.close());
  let now = at('09:35:00');
  t.mock.method(Date, 'now', () => now);

  const course = {
    id: 'course-ics', source: 'ics', title: '操作系统', location: '南教303',
    startAt: at('09:55:00'), endAt: at('11:30:00'),
  };
  store.put('course', course);
  const configure = (settings) => store.putMeta('settings', { ...store.meta('settings'), ...settings });
  const sync = (time, payload = {}) => {
    now = time;
    return phoneSync(store, { name: '测试手机', sampledAt: now, battery: 50, ...payload }, {
      beforeCommands: (receivedAt) => queuePhoneDepartureReminders(store, receivedAt),
    });
  };
  return { store, course, configure, sync };
}

test('a paired phone receives a reminder five minutes before departure only after enabling it', (t) => {
  const { store, configure, sync } = fixture(t);
  createPhonePair(store);
  assert.equal(sync(at('09:35:00')).commands.length, 0);
  configure({ phoneDepartureEnabled: true });
  assert.equal(sync(at('09:34:59')).commands.length, 0);

  const [command] = sync(at('09:35:00')).commands;
  assert.equal(command.action, 'notify');
  assert.equal(command.params.text, '出门提醒：09:55 操作系统（南教303），建议 09:40 出发。');
  assert.equal(command.expires, at('09:35:30'));
  assert.equal(sync(at('09:35:04')).commands[0].id, command.id);
  const response = sync(at('09:35:05'), {
    acks: [{ id: command.id, ok: true, at: at('09:35:04'), reply: '已提交手机通知。' }],
  });
  assert.equal(response.commands.length, 0);
  assert.equal(sync(at('09:35:10')).commands.length, 0);
  assert.equal(store.get('phone_command', command.id).state, 'executed');
});

test('short disconnections can recover but command delivery ends at the catch-up deadline', (t) => {
  const { store, configure, sync } = fixture(t);
  configure({ phoneDepartureEnabled: true });
  assert.equal(sync(at('09:35:00')).commands.length, 0);
  createPhonePair(store);

  const [command] = sync(at('09:37:55')).commands;
  assert.equal(command.expires, at('09:38:00') - 1);
  assert.equal(sync(at('09:38:00')).commands.length, 0);
  assert.equal(store.get('phone_command', command.id).state, 'expired');
});

test('connecting after the reminder window does not queue a stale reminder', (t) => {
  const { store, configure, sync } = fixture(t);
  configure({ phoneDepartureEnabled: true });
  createPhonePair(store);
  assert.equal(sync(at('09:38:00')).commands.length, 0);
  assert.equal(store.list('phone_command').length, 0);
});

test('a lesson move changes the reminder time and a cancellation invalidates its pending reminder', (t) => {
  const { store, course, configure, sync } = fixture(t);
  configure({ phoneDepartureEnabled: true, walkMinutes: 20, bufferMinutes: 5 });
  createPhonePair(store);
  store.put('override', { id: course.id, startAt: at('10:20:00'), endAt: at('11:55:00'), location: '北教201' });
  assert.equal(sync(at('09:25:00')).commands.length, 0);
  const [command] = sync(at('09:50:00')).commands;
  assert.equal(command.params.text, '出门提醒：10:20 操作系统（北教201），建议 09:55 出发。');
  store.put('override', { id: course.id, cancelled: true });
  assert.equal(sync(at('09:50:04')).commands.length, 0);
  assert.equal(store.get('phone_command', command.id).state, 'expired');
});

test('privacy, quiet hours, disabled departure and course dismissal each suppress reminders', (t) => {
  const { store, course, configure, sync } = fixture(t);
  createPhonePair(store);
  configure({ phoneDepartureEnabled: true, privacy: true });
  assert.equal(sync(at('09:35:00')).commands.length, 0);
  configure({ privacy: false, quietStart: '23:00', quietEnd: '10:00' });
  assert.equal(sync(at('09:35:05')).commands.length, 0);
  configure({ quietEnd: '07:00', departureEnabled: false });
  assert.equal(sync(at('09:35:10')).commands.length, 0);
  configure({ departureEnabled: true });
  store.putMeta('departureDismissed', `departure:${course.id}`);
  assert.equal(sync(at('09:35:15')).commands.length, 0);
  assert.equal(store.list('phone_command').length, 0);
});

test('equal quiet hours are quiet all day, matching the mirror', (t) => {
  const { store, configure, sync } = fixture(t);
  createPhonePair(store);
  configure({ phoneDepartureEnabled: true, quietStart: '23:00', quietEnd: '23:00' });
  assert.equal(sync(at('09:35:00')).commands.length, 0);
  assert.equal(store.list('phone_command').length, 0);
});

test('a fresh card reading adds the hint without making command retry depend on the sensor', (t) => {
  const { store, configure, sync } = fixture(t);
  createPhonePair(store);
  configure({ phoneDepartureEnabled: true });
  const putCard = (at, value) => store.put('device', {
    id: store.meta('settings').deviceId, lastSeen: at,
    state: { sensors: { card: { at, quality: 'ok', value } } },
  });
  putCard(at('09:35:00'), 'present');
  const [command] = sync(at('09:35:00')).commands;
  assert.match(command.params.text, /校园卡还在托盘/);
  putCard(at('09:35:04'), 'removed');
  assert.equal(sync(at('09:35:04')).commands[0].id, command.id);
  assert.equal(store.get('phone_command', command.id).state, 'pending');
});

test('stale card readings are not presented as current', (t) => {
  const { store, configure, sync } = fixture(t);
  createPhonePair(store);
  configure({ phoneDepartureEnabled: true });
  store.put('device', {
    id: store.meta('settings').deviceId, lastSeen: at('09:35:00'),
    state: { sensors: { card: { at: at('09:34:52'), quality: 'ok', value: 'present' } } },
  });
  const [command] = sync(at('09:35:00')).commands;
  assert.doesNotMatch(command.params.text, /校园卡/);
});

test('privacy prevents a previously queued reminder from being redelivered', (t) => {
  const { store, configure, sync } = fixture(t);
  createPhonePair(store);
  configure({ phoneDepartureEnabled: true });
  const [command] = sync(at('09:35:00')).commands;
  configure({ privacy: true });
  assert.equal(sync(at('09:35:04')).commands.length, 0);
  assert.equal(store.get('phone_command', command.id).state, 'expired');
});

test('automatic command retention remains bounded and a late receipt after pruning is accepted', (t) => {
  const { store, configure, sync } = fixture(t);
  createPhonePair(store);
  configure({ phoneDepartureEnabled: true });
  const [command] = sync(at('09:35:00')).commands;
  const manual = { id: 'manual_test_command', state: 'executed', createdAt: at('09:35:00') };
  store.put('phone_command', manual);
  const nextWeek = at('09:55:00', '2026-12-07');
  assert.equal(sync(nextWeek).commands.length, 0);
  assert.equal(store.get('phone_command', command.id), null);
  assert.deepEqual(store.get('phone_command', manual.id), manual);
  assert.equal(sync(nextWeek + 4_000, { acks: [{ id: command.id, ok: true, at: command.createdAt }] }).ok, true);
});

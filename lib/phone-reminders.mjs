import { createHash } from 'node:crypto';
import { occurrences } from './calendar.mjs';
import { isoLocal, timeMinutes } from './common.mjs';
import { PHONE_DEPARTURE_ID_PREFIX, phoneCommand, phoneStatus } from './phone.mjs';
/* 根据课程与出门时间判定何时向已配对手机发课前提醒。 */
const minute = 60_000;
const prepareAhead = 5 * minute;
const catchUpWindow = 3 * minute;
const commandRetention = 7 * 24 * 60 * minute;

function isQuiet(settings, now) {
  const current = timeMinutes(isoLocal(now).slice(11));
  const start = timeMinutes(settings.quietStart ?? '23:00');
  const end = timeMinutes(settings.quietEnd ?? '07:00');
  return start < end ? start <= current && current < end : current >= start || current < end;
}

function reminderId(instanceId) {
  const digest = createHash('sha256').update(instanceId).digest('hex').slice(0, 48);
  return PHONE_DEPARTURE_ID_PREFIX + digest;
}

function cardIsOnTray(store, deviceId, now) {
  const device = deviceId ? store.get('device', deviceId) : null;
  const sensor = device && now - device.lastSeen < 30_000 ? device.state?.sensors?.card : null;
  return sensor?.quality === 'ok' && sensor.value === 'present' && Number.isFinite(sensor.at) &&
    now - sensor.at < 7_000 && sensor.at <= now + 3_000;
}
/* 检查用户设置、静默时段和有效课次，并按课次生成去重后的提醒编号。 */
export function queuePhoneDepartureReminders(store, now = Date.now()) {
  const settings = store.meta('settings');
  const phone = phoneStatus(store, now);
  const candidates = new Map();
  if (settings?.phoneDepartureEnabled === true && settings.departureEnabled !== false &&
      !settings.privacy && phone.paired && phone.online && !isQuiet(settings, now)) {
    const dismissed = store.meta('departureDismissed');
    const travelTime = ((settings.walkMinutes ?? 10) + (settings.bufferMinutes ?? 5)) * minute;
    const leadTime = travelTime + prepareAhead;
    const courses = occurrences(store.list('course'), settings, now, now + leadTime + 1, store.list('override'));
    let mustTakeCard;

    for (const course of courses) {
      const departureAt = course.startAt - travelTime;
      const start = departureAt - prepareAhead;
      const validUntil = Math.min(start + catchUpWindow, course.startAt) - 1;
      if (now > validUntil || dismissed === `departure:${course.instanceId}`) continue;
      const departureReminder = {
        startAt: course.startAt, departureAt, validUntil, title: course.title, location: course.location ?? '',
      };
      const time = isoLocal(course.startAt).slice(11);
      const departure = isoLocal(departureAt).slice(11);
      mustTakeCard ??= cardIsOnTray(store, settings.deviceId, now);
      const title = `出门提醒：${time} ${course.title}`;
      const detail = `，建议 ${departure} 出发。${mustTakeCard ? '校园卡还在托盘，记得带上。' : ''}`;
      const room = departureReminder.location.slice(0, 240 - title.length - detail.length - 2);
      const text = `${title}${room ? `（${room}）` : ''}${detail}`;
      candidates.set(reminderId(course.instanceId), { text, departureReminder });
    }
  }

  for (const row of store.list('phone_command')) {
    if (!row.departureReminder) continue;
    if (row.departureReminder.startAt <= now - commandRetention) {
      store.remove('phone_command', row.id);
      continue;
    }
    const candidate = candidates.get(row.id);
    const unchanged = candidate && JSON.stringify(row.departureReminder) === JSON.stringify(candidate.departureReminder);
    if (row.state === 'pending' && !unchanged) {
      store.put('phone_command', { ...row, state: 'expired', expires: now - 1 });
    }
    candidates.delete(row.id);
  }

  return [...candidates].map(([requestId, { text, departureReminder }]) =>
    phoneCommand(store, { action: 'notify', text, requestId }, { now, departureReminder }));
}

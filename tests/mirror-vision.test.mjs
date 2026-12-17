import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../public/mirror.js', import.meta.url), 'utf8');

function fixture({ physical = true } = {}) {
  class Element {
    children = [];
    dataset = {};
    isConnected = true;
    style = { setProperty() {} };
    classList = { toggle() {}, contains: () => false };
    append(...children) {
      for (const child of children) child.parent = this;
      this.children.push(...children);
    }
    replaceChildren(...children) { this.children = []; this.append(...children); }
    remove() { this.parent.children = this.parent.children.filter(child => child !== this); this.isConnected = false; }
    getClientRects() { return this.isConnected ? [{}] : []; }
    querySelector() { return null; }
    querySelectorAll() { return []; }
    setAttribute() {}
    addEventListener() {}
  }
  let now = Date.now(), id = 0;
  const frames = new Map(), timers = new Map(), listeners = new Map(), sent = [];
  const document = {
    createElement: () => new Element(), getElementById: () => null, visibilityState: 'visible',
    addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: name => listeners.delete(name)
  };
  const window = {
    addEventListener() {}, removeEventListener() {},
    requestAnimationFrame(fn) { frames.set(++id, fn); return id; },
    cancelAnimationFrame: frame => frames.delete(frame)
  };
  const Clock = class extends Date { static now() { return now; } };
  vm.runInNewContext(source, {
    window, document, Intl, Date: Clock, Map, Set, JSON, URL,
    setInterval: () => 0, clearInterval() {}, getComputedStyle: () => ({ visibility: 'visible' }),
    setTimeout(fn, delay) { timers.set(++id, { fn, due: now + delay }); return id; },
    clearTimeout: timer => timers.delete(timer)
  });
  const mirror = new window.CampusMirror(new Element());
  mirror.interactions = () => {};
  if (physical) mirror.feedback = value => sent.push(value.cameraNoticeId);
  const view = {
    now, deviceFresh: true, settings: { privacy: false },
    device: { displayMode: 'awake', camera: { available: true, notice: { id: 'one', until: now + 10_000 } } }
  };
  return {
    mirror, view, sent,
    update() { mirror.update(view); },
    paint() { const batch = [...frames.values()]; frames.clear(); for (const callback of batch) callback(); },
    wait(ms) {
      now += ms;
      for (const [timer, { fn, due }] of timers) {
        if (due <= now) { timers.delete(timer); fn(); }
      }
    },
    setVisibility(value) { document.visibilityState = value; listeners.get('visibilitychange')(); }
  };
}

test('physical mirror acknowledges each notice once after paint and 1.5 seconds visible', () => {
  const f = fixture();
  f.update();
  assert.equal(f.mirror.cameraNotice.children[0].textContent, '镜前摄像头即将拍摄');
  f.wait(1000);
  assert.deepEqual(f.sent, []);
  f.paint();
  f.paint();
  f.wait(1499);
  assert.deepEqual(f.sent, []);
  f.wait(1);
  f.update();
  f.wait(1500);
  assert.deepEqual(f.sent, ['one']);
  f.view.device.camera.notice = null;
  f.update();
  assert.equal(f.mirror.cameraNotice, null);
});

test('hiding during the notice restarts the visibility interval', () => {
  const f = fixture();
  f.update(); f.paint(); f.paint(); f.wait(1000);
  f.setVisibility('hidden');
  assert.equal(f.mirror.cameraNotice, null);
  f.wait(2000);
  assert.deepEqual(f.sent, []);
  f.setVisibility('visible');
  f.paint(); f.paint(); f.wait(1500);
  assert.deepEqual(f.sent, ['one']);
});

test('sleep, privacy, expired notice and web preview suppress physical capture acknowledgment', () => {
  const physical = fixture(), preview = fixture({ physical: false });
  preview.update();
  assert.equal(preview.mirror.cameraNotice, null);
  physical.view.device.displayMode = 'sleep';
  physical.update();
  assert.equal(physical.mirror.cameraNotice, null);
  physical.view.device.displayMode = 'awake';
  physical.update(); physical.paint(); physical.paint();
  physical.view.settings.privacy = true;
  physical.update(); physical.wait(1500);
  assert.equal(physical.mirror.cameraNotice, null);
  physical.view.settings.privacy = false;
  physical.wait(10_000);
  physical.update();
  assert.equal(physical.mirror.cameraNotice, null);
  assert.deepEqual(physical.sent, []);
  assert.deepEqual(preview.sent, []);
});

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {sensors, mechanisms, vscodeSourceUrl} from '../public/source-guide.js';

test('VS Code opens the displayed file and exact excerpt line for each sensor', () => {
  const project = '"D:\\课程材料 #1\\小镜 Campus"';
  for (const {sources: [source]} of sensors) {
    const target = new URL(vscodeSourceUrl(project, source));
    assert.equal(target.protocol, 'vscode:');
    assert.equal(target.hostname, 'file');
    assert.equal(decodeURIComponent(target.pathname), `/D:/课程材料 #1/小镜 Campus/${source.file}:${source.line}:1`);
    assert.equal(target.hash, '');
  }
  const [source] = sensors[0].sources;
  assert.equal(vscodeSourceUrl('/home/demo/campus/', source), `vscode://file/home/demo/campus/${source.file}:${source.line}:1`);
  assert.equal(vscodeSourceUrl('小镜Campus', source), null);
});

test('every device has a source entry and all examples match checkout code', () => {
  assert.deepEqual(sensors.map(lesson => lesson.id), ['pir', 'climate', 'light', 'card', 'microphone', 'camera']);
  for (const lesson of sensors) {
    assert.ok(lesson.result && lesson.reason && lesson.use, `${lesson.id} needs a purpose, reason and application`);
  }
  const lessons = [...sensors, ...mechanisms];
  assert.equal(new Set(lessons.map(lesson => lesson.id)).size, lessons.length);
  for (const lesson of lessons) {
    assert.ok(lesson.reason && lesson.sources.length, lesson.id);
    const excerpts = [...lesson.sources];
    if (lesson.related) assert.ok(mechanisms.some(entry => entry.id === lesson.related.id), `${lesson.id} has a broken mechanism link`);
    if (lesson.applicationSource) excerpts.push(lesson.applicationSource);
    if (lesson.parameters) excerpts.push(lesson.parameters);
    for (const {title, body, source} of lesson.steps ?? []) {
      assert.ok(title && body && source.notes?.length, `${lesson.id} has an unexplained step`);
      excerpts.push(source);
    }
    for (const {file, line, code} of excerpts) {
      assert.ok(Number.isInteger(line) && line >= 1, `${file} has no source line`);
      const example = code.split('\n');
      const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').split(/\r?\n/);
      const original = source.slice(line - 1, line - 1 + example.length);
      const label = `${lesson.id} has stale code or line numbers at ${file}:${line}`;
      if (example.length === 1) {
        assert.ok(original[0]?.includes(code), label);
      } else {
        const indent = Math.min(...original.filter(text => text.trim()).map(text => text.search(/\S/)));
        assert.deepEqual(original.map(text => text.slice(indent)), example, label);
      }
    }
  }
});

test('the tray lesson links from HX711 to every line of the detector update', () => {
  const tray = sensors.find(lesson => lesson.id === 'card');
  const algorithm = mechanisms.find(lesson => lesson.id === tray.related.id);
  assert.equal(algorithm.steps.length, 5);
  assert.ok(algorithm.sources.some(({code}) => code.includes('self.detector.update(')));

  const reference = readFileSync(new URL('../edge/card_algorithm.py', import.meta.url), 'utf8').split(/\r?\n/);
  const start = reference.findIndex(line => line.includes("def update(self, raw, at,"));
  assert.ok(start >= 0);
  const end = reference.findIndex((line, index) => index > start && !line.trim());
  assert.ok(end > start);
  let next = start + 1;
  for (const {source} of algorithm.steps) {
    assert.equal(source.file, 'edge/card_algorithm.py');
    assert.equal(source.line, next, 'The lesson must show the algorithm in order without gaps.');
    next += source.code.split('\n').length;
  }
  assert.equal(next, end + 1);
});

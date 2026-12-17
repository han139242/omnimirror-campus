import test from 'node:test';import assert from 'node:assert/strict';
import {reading,bounds,timeTicks,chartValue,usualTrayValues,splitPlot,chartNote} from '../public/telemetry-view.js';
test('constant high PIR has a fixed binary axis, never two labels of one',()=>{assert.deepEqual(bounds('pir','0 / 1',[1,1,1]),{min:0,max:1,ticks:[0,1]});assert.deepEqual(bounds('pir','0 / 1',[0,0]),{min:0,max:1,ticks:[0,1]});});
test('stable humidity is visible inside a non-degenerate axis',()=>{const b=bounds('climate','%',[32,32,32]);assert.ok(b.min<32&&b.max>32);assert.ok(b.min>=0);});
test('PIR note does not claim a constant signal proves working detection',()=>{const rows=[1,2].map(at=>({data:{state:{sensors:{pir:{value:true,quality:'ok',at}}}}}));assert.match(chartNote('pir','0 / 1',rows,s=>Number(s.value)),/持续为高电平/);assert.match(chartNote('pir','0 / 1',rows,s=>Number(s.value)),/核对/);rows[1].data.state.sensors.pir.value=false;assert.match(chartNote('pir','0 / 1',rows,s=>Number(s.value)),/1 次电平变化/);});
test('fresh repeated humidity is explained, missing samples are not fabricated',()=>{const rows=[1,2,3].map(at=>({data:{state:{sensors:{climate:{value:{humidity:32},quality:'ok',at}}}}}));assert.match(chartNote('climate','%',rows,s=>s.value.humidity),/更新 3 次/);assert.equal(reading({},'microphone'),undefined);});
test('microphone is a separate audio channel with digital full-scale units',()=>{const r={data:{state:{microphone:{quality:'ok',value:{dbfs:-20},at:1}}}};assert.equal(reading(r,'microphone').value.dbfs,-20);assert.deepEqual(bounds('microphone','dBFS',[-20]),{min:-96,max:0,ticks:[-96,-72,-48,-24,0]});assert.match(chartNote('microphone','dBFS',[r],s=>s.value.dbfs),/非校准声压分贝/);});

test('numeric axes use equal round steps and cover values within the physical domain', () => {
  assert.deepEqual(bounds('light', 'lx', [19.7, 27.1]).ticks, [18, 20, 22, 24, 26, 28]);
  assert.equal(bounds('light', 'lx', [0, 0.3]).min, 0);
  assert.deepEqual(bounds('climate', '%', [99.9, 100]).ticks, [96, 97, 98, 99, 100]);
  assert.ok(bounds('climate', '°C', [-3, -2]).min <= -3);
  assert.equal(chartValue('climate', '%', {quality: 'ok', value: 104}, s => s.value), null);
  assert.equal(chartValue('card', 'ADC', {quality: 'uncalibrated', raw: 50000}, s => s.raw), 50000);
  assert.equal(chartValue('card', 'ADC', {quality: 'error', raw: 50000}, s => s.raw), null);
});

test('time ticks align to whole minutes across a shared window', () => {
  assert.deepEqual(timeTicks(49_000, 348_000, 5), [60_000, 120_000, 180_000, 240_000, 300_000]);
  assert.deepEqual(timeTicks(49_000, 348_000, 3), [120_000, 240_000]);
});

test('usual tray scale retains both load states and marks extreme genuine samples for the full view', () => {
  const values = [49_450, ...Array.from({length: 62}, (_, i) => 51_900 + i), -1, -24_256];
  const points = values.map((y, i) => ({x: i * 2000, y}));
  const usual = usualTrayValues(values, 2421);
  assert.equal(usual.includes(49_450), true);
  assert.deepEqual(splitPlot(points, bounds('card', 'ADC', usual)).outside.map(point => point.y), [-1, -24_256]);
  assert.deepEqual(splitPlot(points, bounds('card', 'ADC', values)).outside, []);
  assert.deepEqual(usualTrayValues([51_200, -1], 2421), [51_200, -1]);
});

test('the plot does not interpolate through a missing value or a telemetry gap', () => {
  const points = [
    {x: 1000, y: 0}, {x: 3000, y: null}, {x: 5000, y: 1}, {x: 7000, y: 0}, {x: 20_000, y: 1},
  ];
  assert.deepEqual(splitPlot(points, bounds('pir', '', [])).runs, [points.slice(0, 1), points.slice(2, 4), points.slice(4)]);
  const rows = points.slice(0, 3).map(({x, y}) => ({sampledAt: x, data: {state: {sensors: {pir: {
    quality: y === null ? 'error' : 'ok', at: x, value: Boolean(y),
  }}}}}));
  assert.match(chartNote('pir', '', rows, sensor => Number(sensor.value)), /缺测/);
});

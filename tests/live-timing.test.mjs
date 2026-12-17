import test from 'node:test';
import assert from 'node:assert/strict';
import {clockEstimate,latencySummary} from '../public/live-timing.js';

test('overlapping time probes bound the phone to cloud clock offset even with asymmetric requests',()=>{
  const origin=1_794_754_000_000;
  const estimate=clockEstimate([
    {start:100,end:210,serverAt:origin+120},
    {start:300,end:360,serverAt:origin+345},
  ]);
  assert.ok(estimate.offset-estimate.error<=origin);
  assert.ok(estimate.offset+estimate.error>=origin);
  assert.ok(estimate.error<30);
});

test('disjoint clock probes do not produce a mobile latency estimate',()=>{
  assert.throws(()=>clockEstimate([
    {start:10,end:30,serverAt:1000},
    {start:40,end:60,serverAt:2000},
  ]),/校时结果不稳定/);
});

test('latency summary uses the median and nearest-rank P95',()=>{
  assert.deepEqual(latencySummary([41,32,19,86,17,83,23,89]),{median:37,p95:89});
  assert.equal(latencySummary([]),null);
});

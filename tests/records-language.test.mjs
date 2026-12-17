import test from 'node:test';
import assert from 'node:assert/strict';
import {sensorLines,overview,actionLabel,stateLabel,eventText,latestRecord,parameterText} from '../public/records-language.js';

test('sensor explanations use Chinese states and preserve zero and measurement units',()=>{
 const values={card:{quality:'ok',value:'present',raw:0},pir:{quality:'ok',value:false},climate:{quality:'ok',value:{temperature:0,humidity:0}},light:{quality:'ok',value:0},microphone:{quality:'ok',value:{dbfs:-30,clippedPercent:0}}};
 const original=JSON.stringify(values),text=sensorLines(values).join('\n');
 assert.match(text,/已放好/);assert.match(text,/0 ADC/);assert.match(text,/未触发（0，低电平）/);assert.match(text,/0℃/);assert.match(text,/0%/);assert.match(text,/0 lx/);assert.match(text,/-30 dBFS/);assert.doesNotMatch(text,/present|false|temperature|克数|声压/);assert.equal(JSON.stringify(values),original);
});
test('stale or failed measurements do not display old numbers as valid readings',()=>{
 const text=sensorLines({light:{quality:'stale',value:999},climate:{quality:'error',value:{temperature:99,humidity:99}},card:{quality:'uncalibrated',raw:123}}).join('\n');
 assert.match(text,/已过期/);assert.match(text,/读取失败/);assert.match(text,/尚未校准/);assert.doesNotMatch(text,/999|99℃|已放好/);assert.match(text,/123 ADC/);
});
test('PIR constant high warns about pending motion verification instead of claiming a person',()=>{
 const rows=[1,2].map(sampledAt=>({sampledAt,values:{pir:{quality:'ok',value:true}}}));
 const card=overview('telemetry',{rows})[0];assert.equal(card.value,'感应信号持续触发');assert.equal(card.tone,'warn');assert.match(card.note,/待核对/);assert.doesNotMatch(card.value+card.note,/有人|正常|通过/);
});
test('latest real telemetry wins over excluded test data and input ordering',()=>{
 const rows=[{sampledAt:20,values:{light:{quality:'ok',value:12}}},{sampledAt:99,evidenceEligible:false,values:{light:{quality:'ok',value:999}}},{sampledAt:10,values:{light:{quality:'ok',value:2}}}];
 assert.equal(overview('telemetry',{rows})[0].value,'12 lx');assert.equal(latestRecord(rows).sampledAt,99);assert.equal(overview('telemetry',{rows:[rows[1]]})[0].value,'只有测试记录');
});
test('microphone overview explains dBFS without presenting calibrated sound pressure',()=>{
 const card=overview('telemetry',{rows:[{values:{microphone:{quality:'ok',value:{dbfs:-22}}}}]})[0];assert.equal(card.value,'-22 dBFS');assert.match(card.note,/不是声压/);
});
test('command and receipt descriptions retain the distinction between delivery and execution',()=>{
 assert.match(actionLabel('set_volume',{value:20}),/20%/);assert.match(actionLabel('pulse_actuator',{target:'active_buzzer',durationMs:200}),/蜂鸣器.*200毫秒/);assert.equal(actionLabel('set_display_mode',null),'调整镜面状态');assert.match(stateLabel('pending'),/等待/);assert.match(stateLabel('executed'),/回报/);
 const cards=overview('commands',{rows:[{state:'executed'},{state:'pending'},{state:'failed'}]});assert.equal(cards[1].value,'1条');assert.match(cards[1].note,/现场效果/);
 assert.equal(overview('receipts',{rows:[{complete:true,state:'failed'}]})[1].value,'1条');
});
test('sensor change events describe actual stored readings, not only event identifiers',()=>{
 assert.match(eventText({data:{type:'sensor.changed',sensor:'climate',reading:{quality:'ok',value:{temperature:24,humidity:32}}}}),/24℃.*32%/);
 assert.match(eventText({data:{sensor:'pir',reading:{quality:'ok',value:true}}}),/高电平/);
});
test('algorithm overview uses the newest decision and threshold units remain ratios',()=>{
 const cards=overview('parameters',{rows:[{sampledAt:20,algorithm:'B'},{sampledAt:10,algorithm:'A'}]});assert.match(cards[0].value,/B：/);assert.match(cards[0].note,/持续确认/);const params=parameterText({high:.65,confirm_ms:800,window:9});assert.match(params,/比例阈值：0.65/);assert.match(params,/毫秒.*800/);assert.doesNotMatch(params,/克/);
});
test('offline heartbeat and empty results are not presented as current healthy data',()=>{
 assert.equal(overview('devices',{rows:[{liveAt:100}]},100000)[0].value,'暂无近期心跳');assert.deepEqual(overview('telemetry',{rows:[]}),[]);
});

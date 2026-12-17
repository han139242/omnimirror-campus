import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {telemetryPresence} from '../public/live-client.js';
const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
function fixture(){
  const button={},device={id:'fixture',seq:1,sampledAt:100,lastSeen:100,state:{actuator:{available:true,kind:'active_buzzer'}}};
  const state={settings:{deviceId:'fixture'},devices:[device],view:{deviceFresh:true,device:device.state}};
  const calls=[],notices=[];
  let resolve;
  const c=vm.createContext({state,liveSnapshot:null,liveSeenAt:0,liveMode:'live',lastRefreshAt:Date.now(),
    navigator:{onLine:true},telemetryPresence,platformOnline:true,$:()=>button,
    notice:message=>notices.push(message),sendCommand:(...args)=>{calls.push(args);return new Promise(r=>resolve=r);}});
  const functions=[
    source.match(/^function liveDevice\(\) \{[\s\S]*?^\}/m)[0],
    source.match(/^function liveDeviceOnline\(\) \{[\s\S]*?^\}/m)[0],
    source.match(/^function renderActuatorButton\(\).*$/m)[0],
    source.match(/^async function pulseActuator\(\).*$/m)[0],
  ];
  vm.runInContext(['let actuatorBusy=false;',...functions].join('\n'),c);
  return {c,button,calls,notices,finish:()=>resolve()};
}
test('actual type is labelled and explicitly transmitted; refresh cannot repeat pending action',async()=>{const {c,button,calls,finish}=fixture();c.renderActuatorButton();assert.equal(button.textContent,'蜂鸣器短响');const pending=c.pulseActuator();assert.equal(calls.length,1);assert.equal(calls[0][1].target,'active_buzzer');c.renderActuatorButton();assert.equal(button.disabled,true);await c.pulseActuator();assert.equal(calls.length,1);c.platformOnline=false;finish();await pending;assert.equal(button.disabled,true);});
test('unavailable and stale capabilities cannot activate an old button',async()=>{const {c,button,calls}=fixture();c.state.view.deviceFresh=false;c.renderActuatorButton();await c.pulseActuator();assert.equal(calls.length,0);assert.equal(button.disabled,true);c.state.view.deviceFresh=true;c.state.view.device.actuator.available=false;c.renderActuatorButton();assert.equal(button.textContent,'蜂鸣器待核对');});
test('an output failure is visible and does not silently restore success',async()=>{const {c,notices}=fixture();c.sendCommand=async()=>{throw Error('fixture output unavailable');};await assert.rejects(c.pulseActuator(),/unavailable/);assert.deepEqual(notices,['fixture output unavailable']);});
test('an offline update disables the control before the next plan refresh',()=>{
  const {c,button}=fixture(), device=c.state.devices[0];
  c.renderActuatorButton();
  assert.equal(button.disabled,false);
  c.liveSnapshot={online:false,device:{...device,seq:2,sampledAt:200}};
  c.renderActuatorButton();
  assert.equal(button.disabled,true);
});
test('a disconnected browser disables the last online control immediately',()=>{
  const {c,button}=fixture();
  c.renderActuatorButton();
  assert.equal(button.disabled,false);
  c.navigator.onLine=false;
  c.renderActuatorButton();
  assert.equal(button.disabled,true);
});

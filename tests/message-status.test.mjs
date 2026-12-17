import test from 'node:test';
import assert from 'node:assert/strict';
import { messageStatusLabels } from '../public/experience-client.js';

test('message statuses keep read permissions, sending permissions, and connectivity separate',()=>{
 const enabled={phoneDepartureEnabled:true};
 const phone={paired:true,online:true,state:{notificationsEnabled:true}};
 assert.deepEqual(messageStatusLabels(phone,enabled),{
  online:true,connection:'已连接',access:'读取权限已开',reminder:'已开启 · 发送权限请在手机确认',
 });
 assert.equal(messageStatusLabels({...phone,state:{notificationsEnabled:false}},enabled).access,'读取权限未开');
 assert.equal(messageStatusLabels({...phone,online:false},enabled).access,'暂无法确认');
 assert.equal(messageStatusLabels({paired:true,online:false,state:null},enabled).connection,'等待手机上线');
 assert.equal(messageStatusLabels({paired:false,online:false,state:null},enabled).reminder,'已开启 · 待配对');
 assert.equal(messageStatusLabels(null,enabled,{waiting:true}).connection,'正在确认');
 assert.equal(messageStatusLabels(null,enabled).reminder,'已开启 · 手机状态待确认');
 assert.equal(messageStatusLabels(phone,{}).reminder,'未开启');
 assert.equal(messageStatusLabels(phone,{...enabled,privacy:true}).reminder,'暂停 · 隐私模式');
 assert.equal(messageStatusLabels(phone,{...enabled,departureEnabled:false}).reminder,'暂停 · 出门检查未开启');
});

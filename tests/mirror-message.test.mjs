import test from 'node:test';import assert from 'node:assert/strict';import vm from 'node:vm';import {readFileSync} from 'node:fs';
const source=readFileSync(new URL('../public/mirror.js',import.meta.url),'utf8');
function fixture(){class El{constructor(){this.children=[];this.dataset={};this.isConnected=true;this.style={setProperty(){}};this.classList={toggle(){},contains(){return false;}};}append(...x){this.children.push(...x);}replaceChildren(...x){this.children=x;}querySelector(){return null;}querySelectorAll(){return [];}setAttribute(){}addEventListener(){}remove(){this.isConnected=false;}}
const window={addEventListener(){}},document={createElement:()=>new El(),getElementById:()=>null};vm.runInNewContext(source,{window,document,Intl,Date,Map,Set,JSON,URL,setInterval:()=>0,clearInterval(){}});const r=new window.CampusMirror(new El());r.interactions=()=>{};const message={id:'message-one',app:'com.tencent.mm',title:'一个很长的联系人备注',text:'今晚8点开会，带实验报告。',at:Date.now(),expires:Date.now()+60000};const view={now:Date.now(),deviceFresh:true,device:{voice:{status:'ready'}},settings:{privacy:false},messages:[message]};return {r,view,message};}
test('body is primary and sender/app are secondary context',()=>{const {r,view,message}=fixture();r.update(view);const button=r.messageCorner.children[1];assert.equal(button.children[0].textContent,message.text);assert.equal(button.children[0].className,'message-main');assert.ok(button.children[1].textContent.startsWith('微信'));assert.ok(!button.children[1].textContent.includes('com.tencent.mm'));button.onclick();assert.equal(r.messageTitle.className,'message-sender');assert.equal(r.messageText.textContent,message.text);});
test('brief is shown first while original remains in the detail',()=>{const {r,view,message}=fixture();message.brief={text:'约你今晚8点开会，带报告。'};r.update(view);const b=r.messageCorner.children[1];assert.equal(b.children[0].textContent,message.brief.text);b.onclick();assert.equal(r.messageSummary.textContent,message.brief.text);assert.ok(r.messageText.textContent.endsWith(message.text));});
test('privacy hides sender, summary and original and prevents opening',()=>{const {r,view,message}=fixture();message.brief={text:'不应显示的摘要'};view.settings.privacy=true;r.update(view);const b=r.messageCorner.children[1];assert.equal(b.children.length,1);assert.equal(b.children[0].textContent,'你有一条新消息');b.onclick();assert.equal(r.messageDialog,undefined);});

test('an event digest opens each source and retained real excerpts',()=>{
 const {r,view,message}=fixture();
 message.text='[3条] 记得带报告';
 message.recentUpdates=[{at:message.at-5000,title:message.title,text:'晚上开会'}];
 const second={...message,id:'message-two',text:'会议地点是教学楼',recentUpdates:[]};
 view.messages=[message,second];
 view.notificationDigest={at:view.now,events:[{text:'晚上在教学楼开会。',action:'带报告。',sourceIds:[message.id,second.id]}]};
 r.update(view);
 assert.equal(r.messageCorner.children[0].textContent,'消息概述');
 const preview=r.messageCorner.children[1];
 assert.deepEqual(preview.children.map(node=>node.textContent),['晚上在教学楼开会。','带报告。','查看 3 个原文片段']);
 preview.onclick();
 const [headline,action,sources]=r.messageBody.children;
 assert.equal(headline.textContent,'晚上在教学楼开会。');
 assert.equal(action.textContent,'带报告。');
 const [,firstSource,secondSource]=sources.children;
 assert.equal(firstSource.children[1].textContent,'[3条] 记得带报告');
 assert.equal(firstSource.children[2].textContent,'合并通知只展示手机实际提供的片段。');
 assert.equal(firstSource.children[3].children[1].children[1].textContent,'晚上开会');
 assert.equal(secondSource.children[1].textContent,'会议地点是教学楼');
 const id=r.openMessageId;
 r.closeMessage();
 r.showMessageById(id);
 assert.equal(r.openMessageId,id);
});

test('digest and its original dialog disappear if privacy is enabled or a source goes away',()=>{
 const {r,view,message}=fixture();
 const second={...message,id:'message-two'};
 view.messages=[message,second];
 view.notificationDigest={at:view.now,events:[{text:'一项关于两条原始通知的概括',sourceIds:[message.id,second.id]}]};
 r.update(view);
 r.messageCorner.children[1].onclick();
 assert.ok(r.messageDialog);
 r.update({...view,settings:{privacy:true}});
 assert.equal(r.messageDialog,null);
 assert.equal(r.messageCorner.children[0].textContent,'手机消息 · 2条');
 r.update(view);
 r.messageCorner.children[1].onclick();
 r.update({...view,messages:[message]});
 assert.equal(r.messageDialog,null);
 assert.equal(r.messageCorner.children[0].textContent,'手机消息 · 1条');
});

test('sleep closes event details and blocks remote attempts to reopen them',()=>{
 const {r,view,message}=fixture();
 view.notificationDigest={at:view.now,events:[{text:'一项连贯的通知',sourceIds:[message.id]}]};
 r.update(view);
 r.messageCorner.children[1].onclick();
 const id=r.openMessageId;
 assert.ok(r.messageDialog);
 r.update({...view,device:{...view.device,displayMode:'sleep'}});
 r.showMessageById(id);
 assert.equal(r.messageDialog,null);
 assert.equal(r.messageCorner.children.length,0);
});

test('a single grouped notification labels four captured excerpts without inventing the advertised count',()=>{
 const {r,view,message}=fixture();
 message.text='[7条] 片段 4';
 message.recentUpdates=[1,2,3].map((index)=>({at:message.at-1000,title:message.title,text:'片段 '+index}));
 r.update(view);
 assert.ok(r.messageCorner.children[1].children[1].textContent.includes('已收录 4 个片段'));
 view.notificationDigest={at:view.now,events:[{text:'一项连贯的通知',sourceIds:[message.id]}]};
 r.update(view);
 assert.equal(r.messageCorner.children[1].children[1].textContent,'查看 4 个原文片段');
 message.recentUpdates=[];
 r.update(view);
 assert.equal(r.messageCorner.children[1].children[1].textContent,'查看 1 条来源通知');
});

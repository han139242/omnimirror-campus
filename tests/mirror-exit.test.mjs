import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const source=readFileSync(new URL('../public/mirror.js',import.meta.url),'utf8');
function fixture(){
 class El{constructor(){this.children=[];this.dataset={};this.style={setProperty(){}};this.classList={toggle(){},contains(){return false;}};}append(...e){this.children.push(...e);}replaceChildren(...e){this.children=e;}querySelector(){return null;}querySelectorAll(){return [];}setAttribute(){}addEventListener(){}}
 let cancelled=0,spoken=0;const document={createElement:()=>new El(),getElementById:()=>null},window={addEventListener(){},speechSynthesis:{cancel(){cancelled++;},speak(){spoken++;},getVoices(){return [];}}};
 const c=vm.createContext({window,document,Intl,Date,Map,Set,JSON,URL,setInterval:()=>0,clearInterval(){},SpeechSynthesisUtterance:function(text){this.text=text;}});vm.runInContext(source,c);
 const r=new window.CampusMirror(new El());r.renderAnswer=()=>{r.rendered=(r.rendered||0)+1;};r.interactions=()=>{};r.speechEnabled=true;r.speechUtterance={};
 const at=Date.now(),answer={text:'上一条回答',at:at-1000};const view={now:at,deviceFresh:true,settings:{},device:{lastAnswer:answer,voice:{status:'ready',conversation:false,message:'对话已结束',at}},todayAgenda:[],todayCourses:[]};
 return {r,view,at,counts:()=>({cancelled,spoken})};
}
test('ending is visible and stops browser speech without replaying the old answer',()=>{const {r,view,counts}=fixture();r.update(view);assert.equal(counts().cancelled,1);assert.equal(counts().spoken,0);assert.equal(r.rendered||0,0);assert.ok(r.bottomRight.children.some(x=>x.textContent?.includes('对话已结束')));r.speakAnswer(true);assert.equal(counts().spoken,0);});
test('new wake does not replay old answer; a new response can speak normally',()=>{const {r,view,at,counts}=fixture();r.update(view);view.device.voice={status:'listening',conversation:true};r.update(view);assert.equal(counts().spoken,0);view.device.voice={status:'ready'};view.device.lastAnswer={text:'新的回答',at:at+1};r.update(view);assert.equal(r.rendered,1);assert.equal(counts().spoken,1);});

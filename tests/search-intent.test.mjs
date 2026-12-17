import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../lib/store.mjs';
import {Assistant} from '../lib/assistant.mjs';

test('explicit live request cannot be answered as verified when model omits the search tool',async()=>{
 const store=new Store(':memory:'),assistant=new Assistant(store),old={...process.env},original=globalThis.fetch;
 process.env.CAMPUS_AI_APPROVED='yes';process.env.CAMPUS_AI_KEY='fixture';
 globalThis.fetch=async()=>new Response(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content:'我已经联网核实了今日新闻。'}}]}),{status:200});
 try{for(const question of ['联网搜索今天新闻','请上网检索树莓派官方接线图']){const a=await assistant.agent(question,'owner:aaaaaaaaaaaaaaaaaaaaaaaa','intent_search_001');assert.match(a.reply,/联网查询未成功/);assert.doesNotMatch(a.reply,/已经联网核实/);assert.ok(a.toolError);}}finally{globalThis.fetch=original;store.db.close();for(const k of ['CAMPUS_AI_APPROVED','CAMPUS_AI_KEY']){if(old[k]===undefined)delete process.env[k];else process.env[k]=old[k];}}
});
test('explicit offline question excludes all web tools and still answers normally',async()=>{
 const store=new Store(':memory:'),assistant=new Assistant(store),old={...process.env},original=globalThis.fetch;
 process.env.CAMPUS_AI_APPROVED='yes';process.env.CAMPUS_AI_KEY='fixture';
 globalThis.fetch=async(_url,options)=>{const body=JSON.parse(options.body);assert.ok(body.tools.every(t=>!['web_search','read_webpage'].includes(t.function.name)));return new Response(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content:'镜子用半透板叠在显示器前面。'}}]}),{status:200});};
 try{for(const question of ['不要联网，解释魔镜原理','不联网，解释魔镜原理','不能联网，解释魔镜原理','不要使用搜索，解释魔镜原理','离线回答魔镜原理']){const a=await assistant.agent(question,'owner:aaaaaaaaaaaaaaaaaaaaaaaa','intent_search_002');assert.match(a.reply,/半透板/);}}finally{globalThis.fetch=original;store.db.close();for(const k of ['CAMPUS_AI_APPROVED','CAMPUS_AI_KEY']){if(old[k]===undefined)delete process.env[k];else process.env[k]=old[k];}}
});

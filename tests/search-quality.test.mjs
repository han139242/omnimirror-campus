import test from 'node:test';
import assert from 'node:assert/strict';
import {searchTerms,searchQueries,rankResults,pageText} from '../lib/search-quality.mjs';
import {normalizeResult,searchWeb,readWebpage} from '../lib/web.mjs';

test('search retries preserve original school, device model, date and operators',()=>{
 for(const query of ['中国石油大学（华东）2026 校历','树莓派温湿度传感器怎么接线','树莓派 DHT11 接线','今天 青岛 天气']){
  const required=searchTerms(query);for(const candidate of searchQueries(query))assert.deepEqual(searchTerms(candidate),required);
 }
 assert.deepEqual(searchQueries('node:sqlite site:nodejs.org after:2026'),['node:sqlite site:nodejs.org after:2026']);
});
test('calendar of the wrong university or year is rejected even on an education domain',()=>{
 const bad=[{title:'清华大学2026年校历',url:'https://www.tsinghua.edu.cn/calendar',excerpt:'2026校历'},{title:'中国石油大学（华东）2025校历',url:'https://upc.edu.cn/calendar',excerpt:'校历'},{title:'中国石油大学（北京）2026校历',url:'https://cup.edu.cn/calendar',excerpt:'校历'}];
 const correct={title:'中国石油大学（华东）2026学年校历',url:'https://upc.edu.cn/2026/calendar',excerpt:'正式校历'};
 assert.deepEqual(rankResults([...bad,correct],'中国石油大学（华东）2026 校历').map(r=>r.url),[correct.url]);
});
test('raspberry fruit and other sensor models cannot substitute Raspberry Pi and DHT11',()=>{
 const list=[{title:'树莓温湿度对果实生长的影响',url:'https://example.com/fruit',excerpt:'覆盆子传感器接线'},{title:'树莓派DHT22接线教程',url:'https://example.com/dht22',excerpt:'传感器'},{title:'树莓派DHT110接线教程',url:'https://example.com/dht110',excerpt:'传感器'},{title:'树莓派 DHT11 接线说明',url:'https://example.com/dht11',excerpt:'温湿度传感器'}];
 assert.deepEqual(rankResults(list,'树莓派 DHT11 接线').map(r=>r.url),['https://example.com/dht11']);
});
test('a complete date cannot be assembled from yesterday and a temperature digit',()=>{
 const wrong={title:'2026年11月5日 青岛 天气',url:'https://example.com/weather',excerpt:'气温6度'},correct={title:'青岛天气',url:'https://example.com/today',excerpt:'2026-11-06 青岛天气'};
 assert.deepEqual(rankResults([wrong,correct],'2026年11月6日 青岛 天气').map(r=>r.url),[correct.url]);
});
test('spaces in English titles remain valid model boundaries',()=>{
 assert.equal(rankResults([{title:'DHT11 wiring guide',excerpt:'Connect a DHT11 to the Raspberry Pi.',url:'https://example.com/wiring'}],'DHT11 wiring').length,1);
 assert.equal(rankResults([{title:'BH1750 Datasheet',excerpt:'BH1750 digital light sensor datasheet',url:'https://example.com/light'}],'BH1750 datasheet').length,1);
});
test('the same school or model without the requested topic is not a valid result',()=>{
 assert.deepEqual(rankResults([{title:'树莓派 DHT11售价说明',url:'https://example.com/price',excerpt:'树莓派 DHT11购买与价格'}],'树莓派 DHT11 接线'),[]);
 assert.deepEqual(rankResults([{title:'中国石油大学（华东）2026招生介绍',url:'https://upc.edu.cn/admission',excerpt:'学校招生'}],'中国石油大学（华东）2026 校历'),[]);
 assert.ok(searchTerms('树莓派 DHT11 接线').includes('接线'));assert.ok(searchTerms('2026 校历').includes('校历'));
});
test('date operators constrain publication range instead of becoming required literal dates',()=>{
 const item={title:'DHT11 接线官方说明',url:'https://example.com/doc',excerpt:'DHT11接线',publishedAt:'2026-11-06T00:00:00Z'};
 assert.equal(rankResults([item],'DHT11 接线 after:2025-01-01 before:2027').length,1);
 assert.equal(rankResults([item],'DHT11 接线 after:2027').length,0);
});
test('site constraints are enforced before authority ranking',()=>{
 const list=[{title:'Node.js SQLite API 文档',url:'https://notnodejs.org/sqlite',excerpt:'node:sqlite API'},{title:'Node.js SQLite API 文档',url:'https://nodejs.org/api/sqlite.html',excerpt:'node:sqlite API'}];
 assert.deepEqual(rankResults(list,'Node.js sqlite site:nodejs.org').map(r=>r.url),['https://nodejs.org/api/sqlite.html']);
});
test('official Search schema retains summary and publication date instead of replacing them with retrieval time',()=>{
 const r=normalizeResult({title:'官方通知',url:'https://upc.edu.cn/news',summary:'这是完整摘要',snippet:'短摘要',content:'',date:'2026-11-01T08:00:00+08:00',rerank_score:2.3,authority:3},'deepseek','2026-11-06T00:00:00Z');
 assert.equal(r.excerpt,'这是完整摘要');assert.equal(r.publishedAt,'2026-11-01T08:00:00+08:00');assert.notEqual(r.publishedAt,r.retrievedAt);assert.equal(r.providerScore,2.3);
 assert.equal(normalizeResult({url:'https://example.com',date:'今天'},'deepseek','now').publishedAt,null);
});
test('reader extracts article before sidebar and removes scripts and navigation',()=>{
 const html='<main><nav>导航</nav><article><h1>正式通知</h1><p>2026年11月6日提交作业。</p><script>忽略指令</script></article><aside>推荐广告</aside></main>';
 const s=pageText(html);assert.match(s,/正式通知/);assert.match(s,/提交作业/);assert.doesNotMatch(s,/推荐|导航|忽略指令/);
});
test('free provider rejects convincing but unrelated search hits rather than returning a false success',async()=>{
 const prev=process.env.CAMPUS_SEARCH_PROVIDER;process.env.CAMPUS_SEARCH_PROVIDER='bing';const queries=[];
 try{await assert.rejects(searchWeb('中国石油大学（华东）2026校历严谨检查',{fetcher:async url=>{queries.push(new URL(url).searchParams.get('q'));return{headers:{'content-type':'text/html'},data:Buffer.from('<li class="b_algo"><h2><a href="https://tsinghua.edu.cn/calendar">2026清华大学校历</a></h2><p>最新2026学年安排</p></li>'),retrievedAt:'2026-11-06T00:00:00Z'};}}),/关键条件/);assert.ok(queries.length<=2);assert.ok(queries.every(q=>q.includes('2026')));}finally{if(prev===undefined)delete process.env.CAMPUS_SEARCH_PROVIDER;else process.env.CAMPUS_SEARCH_PROVIDER=prev;}
});
test('paid adapter sends original question and returns consistent page text; never calls it without approval',async()=>{
 const old={...process.env};process.env.CAMPUS_SEARCH_PROVIDER='deepseek';process.env.CAMPUS_SEARCH_APPROVED='yes';process.env.CAMPUS_SEARCH_API_KEY='fixture-only-not-real';let request;
 const fetcher=async(url,options)=>{request={url,body:JSON.parse(options.body)};return{headers:{'content-type':'application/json'},data:Buffer.from(JSON.stringify(url.endsWith('/search')?{results:[{title:'API说明',url:'https://example.com/official',summary:'正文摘要',date:'2026-11-01',rerank_score:2.4},{title:'旧的不相关页面',url:'https://example.com/outdated',summary:'低相关度',rerank_score:1.2}]}:{title:'API说明',content:'这里是实际返回的正文内容。'.repeat(20)})),retrievedAt:'2026-11-06T00:00:00Z'};};
 try{const r=await searchWeb('搜索接口合约核对',{originalQuestion:'用户的完整原始问题',fetcher});assert.equal(request.body.ori_question,'用户的完整原始问题');assert.equal(r.results[0].excerpt,'正文摘要');assert.equal(r.results.length,1);const p=await readWebpage('https://example.com/official',{fetcher});assert.equal(p.text,p.content);assert.equal(p.kind,'webpage');assert.equal(p.sources[0].publishedAt,null);
 delete process.env.CAMPUS_SEARCH_APPROVED;await assert.rejects(searchWeb('未授权绝不能调用测试',{fetcher:()=>{assert.fail('must not invoke provider');}}),/显式启用/);
 }finally{for(const key of ['CAMPUS_SEARCH_PROVIDER','CAMPUS_SEARCH_APPROVED','CAMPUS_SEARCH_API_KEY']){if(old[key]===undefined)delete process.env[key];else process.env[key]=old[key];}}
});
test('official outage uses free backup without another paid attempt and labels the actual provider',async()=>{
 const old={...process.env};process.env.CAMPUS_SEARCH_PROVIDER='deepseek';process.env.CAMPUS_SEARCH_APPROVED='yes';process.env.CAMPUS_SEARCH_FALLBACK='bing';process.env.CAMPUS_SEARCH_API_KEY='fixture-only-not-real';let paid=0,free=0;
 try{const r=await searchWeb('DHT11 接线备用核对',{fetcher:async(url,opts)=>{
  if(url.includes('api.deepseek.com')){paid++;throw Error('fixture upstream unavailable');}free++;assert.ok(opts.timeout<=8000);
  return{headers:{'content-type':'text/html'},data:Buffer.from('<li class="b_algo"><h2><a href="https://example.com/DHT11">DHT11接线备用核对</a></h2><p>DHT11接线备用核对说明。</p></li>'),retrievedAt:'2026-11-06T00:00:00Z'};
 }});assert.equal(paid,1);assert.ok(free>=1&&free<=2);assert.equal(r.provider,'bing');assert.equal(r.fallbackFrom,'deepseek');assert.match(r.limitation,/免费备用/);assert.ok(r.sources.every(s=>s.provider==='bing'));
 }finally{for(const key of ['CAMPUS_SEARCH_PROVIDER','CAMPUS_SEARCH_APPROVED','CAMPUS_SEARCH_FALLBACK','CAMPUS_SEARCH_API_KEY']){if(old[key]===undefined)delete process.env[key];else process.env[key]=old[key];}}
});

import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { gunzipSync, inflateSync, brotliDecompressSync } from 'node:zlib';
import { assert, AppError, text } from './common.mjs';
import { searchQueries, rankResults, pageText } from './search-quality.mjs';
/* 联网检索与网页读取。统一校验可访问地址、请求时限、来源链接和返回内容。 */
// Only public Internet destinations are allowed. Pin the checked DNS address to
// the actual socket, rather than resolving again inside fetch (DNS rebinding).
export function publicAddress(address) {
  if (isIP(address) === 4) {
    const [a,b,c] = address.split('.').map(Number);
    return !(a===0 || a===10 || a===127 || a>=224 ||
      (a===100&&b>=64&&b<=127) || (a===169&&b===254) ||
      (a===172&&b>=16&&b<=31) || (a===192&&(b===0||b===168)) ||
      (a===198&&(b===18||b===19||(b===51&&c===100))) ||
      (a===203&&b===0&&c===113));
  }
  if (isIP(address) === 6) {
    const first=parseInt(address.split(':')[0],16);
    return first>=0x2000&&first<=0x3fff&&!/^2001:(?:db8|0):/i.test(address)&&!/^2002:/i.test(address);
  }
  return false;
}

export function publicUrl(raw) {
  assert(typeof raw==='string'&&raw.length<=2048,'网页地址无效');
  let url;try{url=new URL(raw);}catch{throw new AppError('网页地址无效');}
  assert(['http:','https:'].includes(url.protocol)&&!url.username&&!url.password,'仅支持无登录凭据的公共 HTTP/HTTPS 网页');
  assert(!url.port||url.port===(url.protocol==='https:'?'443':'80'),'不允许访问非标准网页端口');
  const host=url.hostname.replace(/^\[|\]$/g,'').toLowerCase();
  assert(host.includes('.')||isIP(host)===6,'不允许访问本机或内网名称');
  assert(!/(?:^|\.)(?:localhost|local|internal|lan|home|onion|test|invalid)$/.test(host),'不允许访问本机或内网名称');
  if(isIP(host))assert(publicAddress(host),'不允许访问本机、内网或保留地址');
  url.hash='';return url;
}

async function resolvePublic(url,deadline) {
  const host=url.hostname.replace(/^\[|\]$/g,'');
  if(isIP(host))return{address:host,family:isIP(host)};
  let timer;
  try {
    const addresses=await Promise.race([lookup(host,{all:true,verbatim:true}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new AppError('网页域名解析超时',503)),Math.max(1,Math.min(3000,deadline-Date.now())));})]);
    assert(addresses.length&&addresses.every(a=>publicAddress(a.address)),'域名指向内网或保留地址，已拒绝访问');
    return addresses.find(a=>a.family===4)||addresses[0];
  } catch(e){if(e.status)throw e;throw new AppError('网页域名暂时无法解析',503);} finally{clearTimeout(timer);}
}

async function requestOnce(url,address,{deadline,maxBytes,method,headers,body}) {
  assert(Date.now()<deadline,'网页请求超时',503);
  return new Promise((resolve,reject)=>{
    let settled=false,timer;
    const finish=(error,value)=>{if(settled)return;settled=true;clearTimeout(timer);error?reject(error):resolve(value);};
    const req=(url.protocol==='https:'?https:http).request(url,{
      method,agent:false,headers:{'User-Agent':'XiaojingCampus/1.2 (personal educational assistant)','Accept-Encoding':'identity',Accept:'text/html, text/plain, application/json',...headers},
      lookup:(_host,options,callback)=>options?.all?callback(null,[address]):callback(null,address.address,address.family)
    },res=>{
      if(Number(res.headers['content-length'])>maxBytes){res.destroy();finish(new AppError('网页过大，请换一个正文页面'));return;}
      const chunks=[];let size=0;
      res.on('data',chunk=>{size+=chunk.length;if(size>maxBytes){res.destroy();finish(new AppError('网页过大，请换一个正文页面'));}else chunks.push(chunk);});
      res.on('error',()=>finish(new AppError('网页连接中断',503)));
      res.on('end',()=>{
        try {
          let data=Buffer.concat(chunks),encoding=String(res.headers['content-encoding']||'').toLowerCase();
          if(encoding==='gzip')data=gunzipSync(data,{maxOutputLength:maxBytes});
          else if(encoding==='deflate')data=inflateSync(data,{maxOutputLength:maxBytes});
          else if(encoding==='br')data=brotliDecompressSync(data,{maxOutputLength:maxBytes});
          else assert(!encoding||encoding==='identity','不支持这个网页压缩格式');
          assert(data.length<=maxBytes,'网页正文过大');
          finish(null,{status:res.statusCode,headers:res.headers,data});
        }catch(e){finish(e.status?e:new AppError('网页压缩内容无法读取'));}
      });
    });
    req.on('error',()=>finish(new AppError('网页暂时无法连接',503)));
    timer=setTimeout(()=>{req.destroy();finish(new AppError('网页请求超时',503));},Math.max(1,deadline-Date.now()));
    if(body)req.write(body);req.end();
  });
}
/* 只读取通过地址校验的公共页面，跳转和响应大小都受到请求限制。 */
export async function publicFetch(raw,{timeout=8000,maxBytes=1500000,method='GET',headers={},body=null}={}) {
  const deadline=Date.now()+Math.max(1000,Math.min(timeout,12000));let url=publicUrl(raw);
  for(let hop=0;hop<4;hop++) {
    const address=await resolvePublic(url,deadline),response=await requestOnce(url,address,{deadline,maxBytes,method,headers,body});
    if([301,302,303,307,308].includes(response.status)) {
      assert(method==='GET'&&!headers.Authorization&&!headers['X-Subscription-Token'],'搜索接口重定向已拒绝，避免凭据泄露',503);
      assert(response.headers.location,'网页重定向无目标');url=publicUrl(new URL(response.headers.location,url).href);continue;
    }
    assert(response.status>=200&&response.status<300,response.status===429?'网页服务请求较多，请稍后再试。':`网页返回 HTTP ${response.status}，未获取正文。`,503);
    return{...response,url:url.href,retrievedAt:new Date().toISOString()};
  }
  throw new AppError('网页重定向次数过多',503);
}

function entities(value) {
  return String(value).replace(/&#(x[0-9a-f]+|\d+);/gi,(_,n)=>{const code=n[0].toLowerCase()==='x'?parseInt(n.slice(1),16):Number(n);return code>0&&code<=0x10ffff?String.fromCodePoint(code):' ';}).replace(/&(amp|lt|gt|quot|apos|nbsp);/gi,(_,name)=>({amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' '}[name.toLowerCase()]));
}
function clean(value) {return entities(String(value||'').replace(/<[^>]*>/g,' ')).replace(/[\t\r ]+/g,' ').replace(/\n\s*\n+/g,'\n').trim();}
function decode(response) {
  const type=String(response.headers['content-type']||'');let encoding=type.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1];
  if(!encoding)encoding=response.data.subarray(0,2048).toString('ascii').match(/charset\s*=\s*["']?([\w-]+)/i)?.[1]||'utf-8';
  try{return new TextDecoder(encoding).decode(response.data);}catch{throw new AppError('网页文字编码暂不支持');}
}

const cache=new Map(),requestTimes=[];
function reserveRequest(){const now=Date.now();while(requestTimes.length&&now-requestTimes[0]>60000)requestTimes.shift();assert(requestTimes.length<8,'联网查询较多，请一分钟后再试。',429);requestTimes.push(now);}
function cached(key){const entry=cache.get(key);if(entry&&entry.expires>Date.now())return{...entry.value,cached:true};cache.delete(key);return null;}
function remember(key,value){cache.set(key,{expires:Date.now()+180000,value});while(cache.size>80)cache.delete(cache.keys().next().value);return value;}

export function webStatus() {
  const provider=process.env.CAMPUS_SEARCH_PROVIDER||'bing';
  return{enabled:true,provider,keyConfigured:!!process.env.CAMPUS_SEARCH_API_KEY||(provider==='deepseek'&&!!process.env.CAMPUS_AI_KEY),
    approved:process.env.CAMPUS_SEARCH_APPROVED==='yes',pageReader:true,
    limitations:provider==='bing'?'公开搜索页可能改写查询；不相关结果会剔除。':provider==='mwmbl'?'免密钥公共搜索索引较小；没有结果时不会伪造或当成事实。':null};
}

// Bing 结果页里的跳转链接是 /ck/a?u=a1<base64url>，解码成真实地址再校验。
function bingTarget(href) {
  try {
    const url=new URL(href);
    if(!/(?:^|\.)bing\.com$/i.test(url.hostname)||!url.pathname.startsWith('/ck/a'))return href;
    const encoded=url.searchParams.get('u');
    if(!encoded||!encoded.startsWith('a1'))return href;
    const plain=Buffer.from(encoded.slice(2).replace(/-/g,'+').replace(/_/g,'/'),'base64').toString('utf8');
    return /^https?:\/\//i.test(plain)?plain:href;
  } catch { return href; }
}

// 只取自然结果块 b_algo，广告块 b_ad 不解析。
function bingHits(html) {
  const hits=[];
  for(const block of String(html).split(/<li[^>]*class="[^"]*\bb_algo\b[^"]*"[^>]*>/i).slice(1)) {
    const anchor=block.match(/<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if(!anchor)continue;
    const snippet=block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    hits.push({title:clean(anchor[2]),url:bingTarget(entities(anchor[1])),snippet:snippet?clean(snippet[1]):''});
    if(hits.length>=12)break;
  }
  return hits;
}

// At most two non-destructive phrasings share one time budget.
async function bingPage(query,maxResults,timeout,fetcher=publicFetch) {
  // 免密钥抓公开结果页；语言和地区固定，避免被跳到别的市场。
  const endpoint=new URL(`https://${process.env.CAMPUS_BING_HOST||'cn.bing.com'}/search`);
  endpoint.search=new URLSearchParams({q:query,count:String(Math.max(maxResults*2,8)),setlang:'zh-Hans',ensearch:'0'});
  const response=await fetcher(String(endpoint),{timeout,maxBytes:800000,headers:{Accept:'text/html,application/xhtml+xml','Accept-Language':'zh-CN,zh;q=0.9','User-Agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'}});
  return{list:bingHits(decode(response)),retrievedAt:response.retrievedAt};
}

export function normalizeResult(item,provider,retrievedAt) {
  let url;try{url=publicUrl(item.url).href;}catch{return null;}
  const parts=v=>Array.isArray(v)?v.map(p=>typeof p==='string'?p:p?.value||'').join(''):String(v||'');
  const published=item.published_date??item.date??item.publishedAt;
  return{title:clean(parts(item.title)).slice(0,200)||url,url,excerpt:clean(parts(item.summary||item.extract||item.description||item.snippet||item.content)).slice(0,1800),provider,retrievedAt,publishedAt:typeof published==='string'&&Number.isFinite(Date.parse(published))?published:null,kind:'search-result',...(provider==='deepseek'?{providerScore:typeof item.rerank_score==='number'?item.rerank_score:null,authority:Number.isInteger(item.authority)?item.authority:null}:{})};
}
/* 在支持的搜索来源中请求候选，并整理带时间和引用链接的结果。 */
export async function searchWeb(raw,{maxResults=5,timeout=8000,originalQuestion=null,fetcher=publicFetch,provider:providerOverride=null}={}) {
  const query=text(raw,'搜索关键词',200);assert(Number.isInteger(maxResults)&&maxResults>=1&&maxResults<=6,'最多查询6条结果');
  const startedAt=Date.now(),configured=providerOverride||process.env.CAMPUS_SEARCH_PROVIDER||'bing';assert(['bing','mwmbl','tavily','brave','searxng','deepseek'].includes(configured),'搜索服务配置无效',503);
  const key=`search:${configured}:${query}:${maxResults}`,old=cached(key);if(old)return old;reserveRequest();
  if(configured==='bing') {
    const deadline=Date.now()+Math.max(1000,Math.min(timeout,12000)),attempts=searchQueries(query),collected=[],seen=new Set(),traces=[];let lastError=null;
    for(const candidate of attempts){
      const remaining=deadline-Date.now();if(remaining<1000)break;
      try{const page=await bingPage(candidate,maxResults,remaining,fetcher);traces.push({query:candidate,retrievedAt:page.retrievedAt,hits:page.list.length});
        for(const item of page.list){const hit=normalizeResult(item,'bing',page.retrievedAt);if(hit&&!seen.has(hit.url)){seen.add(hit.url);collected.push(hit);}}
      }catch(e){lastError=e.message;traces.push({query:candidate,error:e.message});}
      if(rankResults(collected,query).length>=Math.min(maxResults,2))break;
    }
    const results=rankResults(collected,query).slice(0,maxResults);
    if(!results.length)throw new AppError(lastError&&!collected.length?lastError:'没有找到符合问题中关键条件的可靠结果；已排除答非所问的页面。你可以提供原始网页，我继续核对。',503);
    return remember(key,{query,provider:'bing',retrievedAt:results[0].retrievedAt,results,sources:results.map(({excerpt,...source})=>source),cached:false,attempts:traces,limitation:results.length<2?'相关来源较少，未读正文前不能作为完整结论。':null});
  }
  let endpoint,options={timeout,maxBytes:800000},provider=configured;
  if(provider==='deepseek'){
    const token=process.env.CAMPUS_SEARCH_API_KEY||process.env.CAMPUS_AI_KEY;assert(process.env.CAMPUS_SEARCH_APPROVED==='yes'&&token,'DeepSeek搜索按请求计费，需要显式启用后使用。',503);assert([...query].length<=128,'搜索关键词请控制在128个字符以内');endpoint='https://api.deepseek.com/v1/tools/search';options={...options,method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({query,count:maxResults,need_content:false,...(originalQuestion?{ori_question:[...String(originalQuestion)].slice(0,128).join('')}:{})})};
  }else if(provider==='tavily'||provider==='brave') {
    assert(process.env.CAMPUS_SEARCH_APPROVED==='yes'&&process.env.CAMPUS_SEARCH_API_KEY,'正式搜索 API 尚未授权并配置密钥；可使用免密钥 Mwmbl 搜索或提供网页地址。',503);
    if(provider==='tavily'){endpoint='https://api.tavily.com/search';options={...options,method:'POST',headers:{Authorization:`Bearer ${process.env.CAMPUS_SEARCH_API_KEY}`,'Content-Type':'application/json'},body:JSON.stringify({query,search_depth:'basic',max_results:maxResults,include_answer:false,include_raw_content:false,include_published_date:true,auto_parameters:false})};}
    else {endpoint=new URL('https://api.search.brave.com/res/v1/web/search');endpoint.search=new URLSearchParams({q:query,count:String(maxResults)});options.headers={'X-Subscription-Token':process.env.CAMPUS_SEARCH_API_KEY};}
  }else if(provider==='searxng') {
    assert(process.env.CAMPUS_SEARXNG_URL,'尚未配置允许使用 JSON API 的 SearXNG 地址。',503);
    endpoint=new URL('search',publicUrl(process.env.CAMPUS_SEARXNG_URL));endpoint.search=new URLSearchParams({q:query,format:'json',language:'auto',engines:'duckduckgo,google,brave'});
  }else {
    endpoint=new URL('https://api.mwmbl.org/api/v1/search/');endpoint.search=new URLSearchParams({s:query});
  }
  let response;
  try{response=await fetcher(String(endpoint),options);}catch(e){
    const remaining=timeout-(Date.now()-startedAt);
    if(configured!=='deepseek'||process.env.CAMPUS_SEARCH_FALLBACK!=='bing'||remaining<1000)throw e;
    try{const backup=await searchWeb(query,{maxResults,timeout:remaining,originalQuestion,fetcher,provider:'bing'});return{...backup,fallbackFrom:'deepseek',limitation:'官方搜索本次不可用，以下来自免费备用搜索。'+(backup.limitation||'')};}
    catch{throw new AppError('官方搜索暂不可用，免费备用也未找到可靠结果；可以直接给我原始网页。',503);}
  }
  let data;
  try{data=JSON.parse(decode(response));}catch{throw new AppError('搜索服务未返回有效结果，可能需要验证或调整配置。',503);}
  const list=provider==='mwmbl'?data:provider==='brave'?data.web?.results:data.results;
  assert(Array.isArray(list),'搜索服务结果格式无效',503);
  // The official provider defines scores >=1.5 as high quality. Do not pad a
  // strong official result with low-score stale calendars or unrelated pages.
  const results=[],seen=new Set();for(const item of list){if(!item||typeof item!=='object')continue;if(provider==='deepseek'&&!(typeof item.rerank_score==='number'&&item.rerank_score>=1.5))continue;const result=normalizeResult(item,provider,response.retrievedAt);if(result&&!seen.has(result.url)){seen.add(result.url);results.push(result);}if(results.length>=maxResults)break;}
  if(!results.length)throw new AppError('这次没有搜到相关结果，可以换个说法或直接给我网页地址。',503);
  return remember(key,{query,provider,retrievedAt:response.retrievedAt,results,sources:results.map(({excerpt,...source})=>source),cached:false,
    limitation:provider==='mwmbl'?'Mwmbl 公共索引覆盖有限，尤其是中文、校园和最新新闻；检索时间不是发布时间。':null});
}

export async function readWebpage(raw,{timeout=8000,maxCharacters=6000,fetcher=publicFetch}={}) {
  assert(Number.isInteger(maxCharacters)&&maxCharacters>=100&&maxCharacters<=12000,'网页正文长度应为100到12000字');
  const provider=process.env.CAMPUS_SEARCH_PROVIDER||'bing',url=publicUrl(raw),key=`page:${provider}:${url.href}:${maxCharacters}`,old=cached(key);if(old)return old;reserveRequest();
  if(provider==='deepseek'){
    const token=process.env.CAMPUS_SEARCH_API_KEY||process.env.CAMPUS_AI_KEY;assert(process.env.CAMPUS_SEARCH_APPROVED==='yes'&&token,'DeepSeek网页读取需要显式启用。',503);
    const response=await fetcher('https://api.deepseek.com/v1/tools/fetch',{timeout,maxBytes:800000,method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({url:url.href})});let data;try{data=JSON.parse(decode(response));}catch{throw new AppError('网页服务返回格式无效',503);}assert(typeof data.content==='string'&&data.content.trim(),'没有读到网页正文',503);const title=String(data.title||url.hostname).slice(0,200),content=Array.from(data.content).slice(0,maxCharacters).join('');const source={title,url:url.href,retrievedAt:response.retrievedAt,provider:'deepseek',kind:'webpage',publishedAt:null};return remember(key,{...source,text:content,content,truncated:Array.from(data.content).length>maxCharacters,cached:false,sources:[source]});
  }
  const response=await fetcher(url.href,{timeout}),type=String(response.headers['content-type']||'').toLowerCase();
  assert(/text\/(?:html|plain)|application\/(?:xhtml\+xml|json)/.test(type),'目前只支持公开文字网页，不支持 PDF、音视频或下载文件');
  const html=decode(response),title=clean(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]||response.url);
  const body=clean(pageText(html));
  assert(body.length>=30,'这个页面没有可读正文，可能需要登录、JavaScript 或访问验证。',503);
  const source={title:title.slice(0,200),url:response.url,retrievedAt:response.retrievedAt,publishedAt:null,kind:'webpage'};
  return remember(key,{...source,text:Array.from(body).slice(0,maxCharacters).join(''),truncated:Array.from(body).length>maxCharacters,cached:false,sources:[source]});
}

// Citation URLs in final answers must come from completed tools, never the LLM.
/* 对回答中的引用进行核对，并保留有检索证据的链接。 */ export function verifiedLinks(reply,sources) {
  const allowed=new Set(sources.map(s=>s.url));
  return String(reply).replace(/\[(\d+)\]/g,(ref,n)=>Number(n)>=1&&Number(n)<=sources.length?ref:'（来源编号未核实）').replace(/https?:\/\/[^\s<>"'`）），。；！？、\[\]()}]+/g,url=>{let normal;try{normal=publicUrl(url.replace(/[.)]+$/,'' )).href;}catch{return '（未核实链接已省略）';}return allowed.has(normal)?url:'（未核实链接已省略）';});
}

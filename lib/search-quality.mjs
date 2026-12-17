/* 联网结果后处理。根据关键词、相关性和日期整理候选标题及可读内容。 */ // Search rewrites may change phrasing, never the entity, model or time constraint.
const segmenter=new Intl.Segmenter('zh',{granularity:'word'});
const filler=/^(?:请|请问|帮我|给我|查查|查一下|搜一下|搜索|联网|资料|一下|怎么|怎样|如何|什么|的|了|吗|呢|呀|啊|官方|官网|文档)$/;
function hanWords(chunk){
 const out=[];let singles='';const flush=()=>{if(singles.length>1)out.push(singles);singles='';};
 for(const s of segmenter.segment(chunk)){
  if(!s.isWordLike||filler.test(s.segment)){flush();continue;}
  if(s.segment.length===1)singles+=s.segment;else{flush();out.push(s.segment);}
 }
 flush();return out;
}
export function searchTerms(raw){
 const text=String(raw).normalize('NFKC').replace(/https?:\/\/\S+|(?:-?site|lang|after|before):\S+/gi,' ');
 const chunks=text.match(/[A-Za-z][A-Za-z0-9.+#:_-]*|\d+(?:[./-]\d+)*|[\p{Script=Han}]+/gu)||[];
 return [...new Set(chunks.flatMap(chunk=>/^[\p{Script=Han}]+$/u.test(chunk)?hanWords(chunk):[chunk]).map(v=>v.toLowerCase()))].slice(0,24);
}
export function searchQueries(raw){
 const query=String(raw).trim();
 // Keep quoted operators exactly as supplied. There is no shorter-entity retry.
 if(/["“”]|(?:site|after|before|lang):/i.test(query))return [query];
 const split=query.replace(/[\p{Script=Han}]+/gu,s=>hanWords(s).join(' ')).replace(/\s+/g,' ').trim();
 return [...new Set([query,split])].slice(0,2);
}
const fold=s=>String(s).normalize('NFKC').toLowerCase().replace(/\s+/g,'');
const escapeRe=s=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
function dates(raw){return [...String(raw).matchAll(/\b((?:19|20)\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})(?:日)?/g)].map(m=>`${m[1]}-${Number(m[2])}-${Number(m[3])}`);}
export function relevance(item,query){
 const terms=searchTerms(query),hay=fold([item.title,item.excerpt,item.snippet,item.url].filter(Boolean).join(' '));
 const missing=terms.filter(t=>!hay.includes(fold(t))),total=terms.reduce((n,t)=>n+Math.min(t.length,8),0);
 return {score:total?(total-missing.reduce((n,t)=>n+Math.min(t.length,8),0))/total:0,missing};
}
/* 对搜索结果评分和排序，让更贴近原问题的来源优先进入回答。 */ export function rankResults(list,query){
 const plain=String(query).replace(/(?:-?site|lang|after|before):\S+/gi,' ');
 const sites=[...String(query).matchAll(/(?:^|\s)site:([\w.-]+)/gi)].map(m=>m[1].toLowerCase());
 const quotePhrases=[...String(query).matchAll(/["“]([^"”]{2,})["”]/g)].map(m=>fold(m[1]));
 const required=[...plain.matchAll(/\b(?:19|20)\d{2}\b|[A-Za-z]+[-_]?\d+[A-Za-z\d_-]*|[\p{Script=Han}]{2,}(?:大学|学院)|树莓派/gu)].map(m=>fold(m[0]));
 const campuses=[...plain.normalize('NFKC').matchAll(/(?:大学|学院)\s*\(([^)]+)\)/g)].map(m=>fold(m[1]));
 const requiredDates=dates(plain),ranges=[...String(query).matchAll(/\b(after|before):((?:19|20)\d{2}(?:-\d{2}(?:-\d{2})?)?)/g)];
 const technical=/官方|官网|文档|政策|公告|标准|校历|通知|接线|API|SDK/i.test(query);
 return list.map((item,i)=>{
  const {score,missing}=relevance(item,query),hay=fold(item.title+' '+item.excerpt);let host='';try{host=new URL(item.url).hostname.toLowerCase();}catch{}
  const siteOk=!sites.length||sites.some(s=>host===s||host.endsWith('.'+s));
  const evidence=[item.title,item.excerpt,item.publishedAt].filter(Boolean).join(' ').normalize('NFKC').toLowerCase();
  const phraseOk=quotePhrases.every(p=>hay.includes(p))&&campuses.every(p=>hay.includes(p))
    &&required.every(p=>/^\d+$/.test(p)?new RegExp(`(?<![0-9])${p}(?![0-9])`).test(evidence):/[a-z0-9]/i.test(p)?new RegExp(`(?<![a-z0-9_-])${escapeRe(p)}(?![a-z0-9_-])`,'i').test(evidence):hay.includes(p))
    &&requiredDates.every(d=>dates(item.title+' '+item.excerpt+' '+(item.publishedAt||'')).includes(d));
  const at=Date.parse(item.publishedAt||'');
  const dateRangeOk=ranges.every(m=>Number.isFinite(at)&&(m[1]==='after'?at>=Date.parse(m[2]):at<Date.parse(m[2])));
  const trusted=/\.(?:gov\.cn|edu\.cn)$|(?:^|\.)(?:nodejs\.org|python\.org|raspberrypi\.com|raspberrypi\.org|developer\.mozilla\.org|docs\.microsoft\.com|learn\.microsoft\.com|api-docs\.deepseek\.com)$/.test(host);
  const generic=/baike\.|wikipedia\.org/.test(host)&&!/(?:百科|是什么|定义)/.test(query);
  // The free fallback is deliberately conservative: a dropped topic is not a hit.
  return {...item,relevance:score,missingTerms:missing,_order:i,_score:score+(technical&&trusted ? .12 : 0)-(generic ? .1 : 0),_valid:siteOk&&phraseOk&&dateRangeOk&&missing.length===0&&score>0};
 }).filter(i=>i._valid).sort((a,b)=>b._score-a._score||a._order-b._order).map(({_order,_score,_valid,...r})=>r);
}
export function pageText(html){
 const stripped=String(html).replace(/<!--[\s\S]*?-->/g,'').replace(/<(script|style|svg|noscript|template|nav|footer|header|aside)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,' ');
 // Prefer the article itself over a main element full of recommendation links.
 const article=stripped.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i),main=stripped.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
 return (article?.[1]||main?.[1]||stripped).replace(/<\/(?:p|div|section|h[1-6]|li|tr)>|<br\s*\/?>/gi,'\n');
}

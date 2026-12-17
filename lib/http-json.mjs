import { gzipSync } from 'node:zlib';
/* 统一 JSON 响应的写入方式与响应头，便于网页和设备解析成功或拒绝结果。 */
// Compress on the wire only. Database records and the decoded JSON remain exact.
export function sendJson(res,status,payload){
  const raw=Buffer.from(JSON.stringify(payload)),headers={'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Vary':'Accept-Encoding'};
  const accepts=String(res.req?.headers['accept-encoding']||'').split(',').some(part=>{
    const [name,...parameters]=part.trim().split(';');if(name.trim().toLowerCase()!=='gzip')return false;
    const q=parameters.find(p=>p.trim().startsWith('q='));return !q||Number(q.trim().slice(2))>0;
  });
  let body=raw;
  if(accepts&&raw.length>=4096){const compressed=gzipSync(raw,{level:3});if(compressed.length<raw.length){body=compressed;headers['Content-Encoding']='gzip';}}
  headers['Content-Length']=body.length;res.writeHead(status,headers);res.end(body);
}

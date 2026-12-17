import test from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { sendJson } from '../lib/http-json.mjs';
function response(encoding){return {req:{headers:{'accept-encoding':encoding}},writeHead(status,headers){this.status=status;this.headers=headers;},end(body){this.body=body;}};}
const payload={rows:Array.from({length:600},(_,i)=>({seq:i,sampledAt:1793884943892+i,value:{temperature:25.7,humidity:40},quality:'ok',note:'云端原始记录，不修改时间戳'}))};
test('gzip keeps every original JSON byte including Unicode and timestamps',()=>{
 const res=response('gzip, deflate, br');sendJson(res,200,payload);assert.equal(res.headers['Content-Encoding'],'gzip');assert.equal(gunzipSync(res.body).toString(),JSON.stringify(payload));assert.equal(res.headers['Content-Length'],res.body.length);assert.ok(res.body.length<Buffer.byteLength(JSON.stringify(payload))/5);
});
test('identity clients and gzip q=0 receive exact uncompressed data',()=>{
 for(const encoding of ['identity','gzip;q=0','gzip;q=0.0, br','']){const res=response(encoding);sendJson(res,200,payload);assert.equal(res.headers['Content-Encoding'],undefined);assert.equal(res.body.toString(),JSON.stringify(payload));}
});
test('small errors preserve status, content and cache isolation',()=>{
 const res=response('gzip');sendJson(res,401,{error:'请先配对'});assert.equal(res.status,401);assert.equal(res.headers['Content-Encoding'],undefined);assert.equal(res.headers.Vary,'Accept-Encoding');assert.equal(res.headers['Cache-Control'],'no-store');assert.equal(JSON.parse(res.body).error,'请先配对');
});

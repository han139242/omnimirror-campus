/* 云端 MQTT 代理。认证树莓派，路由其遥测、事件和回执，并出站发布设备命令。 */ import { createServer } from 'node:net';
import { createServer as createTlsServer } from 'node:tls';
import { timingSafeEqual } from 'node:crypto';
function equal(a,b){a=Buffer.from(a||'');b=Buffer.from(b||'');return a.length===b.length&&timingSafeEqual(a,b);}
// tls 传入 {key,cert,ca} 时，broker 走 MQTTS，平台自己的客户端也走 mqtts 并校验服务器证书。
export async function startMqtt({host,port,secret,deviceId,telemetry,ack,event,status,receiptFactory,onPublish,commands,tls=null}){
  let mqtt,Aedes;try{mqtt=await import('mqtt');Aedes=(await import('aedes')).Aedes;}catch{return{available:false,reason:'MQTT依赖待安装',publish:()=>{},close:()=>{},tls:false};}
  const broker=await Aedes.createBroker(),prefix=`campus/${deviceId}/`;
  broker.authenticate=(client,user,password,done)=>{client.campusRole=user;done(null,equal(password?.toString(),user==='platform'?secret.mqttToken:secret.deviceToken)&&(user==='platform'||user===deviceId));};
  broker.authorizePublish=(c,p,done)=>{const allowed=c.campusRole==='platform'?['commands','acks']:['telemetry','events','status','acks'];let spoof=false;try{spoof=c.campusRole!=='platform'&&['persisted','rejected'].includes(JSON.parse(p.payload.toString()).kind);}catch{}done(!spoof&&!p.retain&&allowed.some(s=>p.topic===prefix+s)?null:new Error('topic or retain denied'));};
  broker.authorizeSubscribe=(c,sub,done)=>{const allowed=c.campusRole==='platform'?['telemetry','events','status','acks']:['commands','acks'];done(allowed.some(s=>sub.topic===prefix+s)?null:new Error('topic denied'),sub);};
  // MQTT over TLS 用标准的 8883 端口；没配证书时退回明文 18883。
  const secure=Boolean(tls&&tls.key&&tls.cert);
  const listenPort=secure?Number(process.env.CAMPUS_MQTTS_PORT||8883):port;
  const server=secure?createTlsServer({key:tls.key,cert:tls.cert,ca:tls.ca,requestCert:false,rejectUnauthorized:false},broker.handle):createServer(broker.handle);
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(listenPort,host,resolve);});
  const loopback=host==='0.0.0.0'||host==='::'?'127.0.0.1':host;
  const url=secure
    ?`mqtts://${loopback}:${listenPort}`
    :`mqtt://${loopback}:${port}`;
  const options={username:'platform',password:secret.mqttToken,clientId:'campus-platform',reconnectPeriod:2000};
  if(secure)options.rejectUnauthorized=Boolean(tls.ca);
  if(secure&&tls.ca)options.ca=tls.ca;
  const client=mqtt.connect(url,options);
  client.on('error',()=>{});client.on('connect',()=>client.subscribe(['telemetry','events','status','acks'].map(s=>prefix+s),{qos:1}));
  const handlers={telemetry,events:event,status,acks:ack};
  client.on('message',(topic,bytes)=>{
    if(bytes.length>65536)return;let frame;
    try{frame=JSON.parse(bytes.toString());if(['persisted','rejected'].includes(frame.kind))return;
      const handler=handlers[topic.slice(prefix.length)];if(!handler)return;const receipt=handler(frame);
      // 云端提交后才发入库确认。MQTT 的 QoS 1 回执仅表示代理收到了消息。
      if(receipt?.accepted&&receiptFactory)client.publish(prefix+'acks',JSON.stringify(receiptFactory({kind:'persisted',ackSeq:frame.seq,persistedAt:receipt.persistedAt,duplicate:receipt.duplicate})),{qos:1,retain:false});
    }catch(e){console.error(JSON.stringify({kind:'transport.rejected',deviceId,seq:frame?.seq,at:Date.now(),reason:e.message}));if(frame?.deviceId===deviceId&&Number.isSafeInteger(frame.seq)&&[400,404,409,413].includes(e.status)&&receiptFactory)client.publish(prefix+'acks',JSON.stringify({...receiptFactory({kind:'rejected',ackSeq:frame.seq,code:e.status,reason:e.message}),quality:'error'}),{qos:1,retain:false});}
  });
  const inFlight=new Set();const tick=setInterval(()=>{if(!client.connected)return;for(const c of commands()){if(inFlight.has(c.id))continue;inFlight.add(c.id);client.publish(prefix+'commands',JSON.stringify(c),{qos:1,retain:false},error=>{inFlight.delete(c.id);if(!error)onPublish?.(c);});}},1500);tick.unref();
  // MQTT over WebSocket：复用 HTTPS 端口（80/443），用于只放行网页端口的云主机，免开 8883。
  let wss=null;
  /* 复用网页 HTTP(S) 服务的升级入口承载 MQTT over WebSocket。 */ async function attachWs(httpServer){
    if(wss||!httpServer)return false;
    try{
      const wsPkg=await import('ws');
      const WebSocketServer=wsPkg.WebSocketServer||wsPkg.default?.WebSocketServer;
      const createStream=wsPkg.createWebSocketStream||wsPkg.default?.createWebSocketStream;
      /* 映射到公网服务的 /mqtt 路径。树莓派可以复用已经开放的 HTTPS 端口连接。 */ wss=new WebSocketServer({server:httpServer,path:'/mqtt',perMessageDeflate:false,maxPayload:2*1024*1024});
      wss.on('connection',socket=>{socket.on('error',()=>{});const stream=createStream(socket);stream.on('error',()=>{});broker.handle(stream);});
      wss.on('error',e=>console.error(JSON.stringify({kind:'mqtt.ws',at:Date.now(),reason:e.message})));
      return true;
    }catch(e){console.error(JSON.stringify({kind:'mqtt.ws',at:Date.now(),reason:e.message}));return false;}
  }
  return{available:true,publish:()=>{},tls:secure,port:listenPort,attachWs,wsAttached:()=>Boolean(wss),close:()=>{clearInterval(tick);client.end(true);try{wss?.close();}catch{}server.close();broker.close();}};
}

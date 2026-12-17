package cn.campus.mirrorcompanion;
import android.app.*;import android.os.*;import android.content.*;import android.content.pm.*;import android.provider.Settings;import java.net.*;import java.io.*;import java.security.*;import java.security.cert.*;import javax.net.ssl.*;import javax.crypto.*;import javax.crypto.spec.*;import android.security.keystore.*;import android.util.Base64;import org.json.*;import java.util.concurrent.*;
/* 安卓伴侣前台服务。隔离配对配置、通知上行、手机动作执行和回执。 */
public class BridgeService extends Service {
 private static final String MESSAGE_CHANNEL="campus-messages";
 private static final String DEPARTURE_CHANNEL="campus-departure-reminders";
 ScheduledExecutorService worker;static final Object LOCK=new Object();
 static android.content.SharedPreferences prefs(Context c){return c.getSharedPreferences("companion",MODE_PRIVATE);}
 static SecretKey key()throws Exception{KeyStore s=KeyStore.getInstance("AndroidKeyStore");s.load(null);if(s.containsAlias("campus"))return (SecretKey)s.getKey("campus",null);KeyGenerator g=KeyGenerator.getInstance("AES","AndroidKeyStore");g.init(new KeyGenParameterSpec.Builder("campus",KeyProperties.PURPOSE_ENCRYPT|KeyProperties.PURPOSE_DECRYPT).setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());return g.generateKey();}
 static void saveConfig(Context c,JSONObject v)throws Exception{URL u=new URL(v.getString("server"));if(!u.getProtocol().equals("https")||u.getUserInfo()!=null||!u.getPath().matches("/?"))throw new Exception("请输入正确的HTTPS平台地址");String token=v.getString("token"),pin=v.optString("certificateFingerprint","");if(!token.matches("comp_[a-f0-9]{64}"))throw new Exception("连接配置无效");if(!pin.isEmpty()&&!pin.matches("[a-fA-F0-9]{64}"))throw new Exception("证书指纹无效");Cipher x=Cipher.getInstance("AES/GCM/NoPadding");x.init(Cipher.ENCRYPT_MODE,key());String encrypted=Base64.encodeToString(x.getIV(),Base64.NO_WRAP)+":"+Base64.encodeToString(x.doFinal(token.getBytes("UTF-8")),Base64.NO_WRAP);synchronized(LOCK){prefs(c).edit().remove("notifications").remove("acks").putInt("generation",prefs(c).getInt("generation",0)+1).putString("server",v.getString("server").replaceAll("/$","")).putString("secret",encrypted).putString("pin",pin.toLowerCase()).commit();}}
 String token()throws Exception{String[] parts=prefs(this).getString("secret","").split(":");Cipher x=Cipher.getInstance("AES/GCM/NoPadding");x.init(Cipher.DECRYPT_MODE,key(),new GCMParameterSpec(128,Base64.decode(parts[0],Base64.NO_WRAP)));return new String(x.doFinal(Base64.decode(parts[1],Base64.NO_WRAP)),"UTF-8");}
 static JSONArray queue(Context c,String name)throws Exception{return new JSONArray(prefs(c).getString(name,"[]"));}
 /* 将还未同步的通知或回执放入持久化队列，按类型分别限制容量。 */ static void enqueue(Context c,String name,JSONObject row,int limit)throws Exception{synchronized(LOCK){JSONArray old=queue(c,name),next=new JSONArray();if(old.length()>=limit){prefs(c).edit().putInt("queueDropped",prefs(c).getInt("queueDropped",0)+1).putString("status","通知缓冲已满，请打开伴侣检查连接。").commit();return;}for(int i=0;i<old.length();i++)next.put(old.get(i));row.put("_queueId",java.util.UUID.randomUUID().toString());next.put(row);prefs(c).edit().putString(name,next.toString()).commit();}}
 static JSONArray head(JSONArray a,int limit)throws Exception{JSONArray n=new JSONArray();for(int i=0;i<Math.min(a.length(),limit);i++)n.put(a.get(i));return n;}
 static void removeSent(Context c,String name,JSONArray sent)throws Exception{synchronized(LOCK){java.util.Set<String> sentIds=new java.util.HashSet<>();for(int i=0;i<sent.length();i++)sentIds.add(sent.getJSONObject(i).getString("_queueId"));JSONArray a=queue(c,name),n=new JSONArray();for(int i=0;i<a.length();i++)if(!sentIds.contains(a.getJSONObject(i).getString("_queueId")))n.put(a.get(i));prefs(c).edit().putString(name,n.toString()).commit();}}
 Notification notice(String body){return new Notification.Builder(this,"campus-connection").setSmallIcon(android.R.drawable.ic_dialog_info).setContentTitle("小镜手机伴侣").setContentText(body).setOngoing(true).setContentIntent(PendingIntent.getActivity(this,0,new Intent(this,MainActivity.class),PendingIntent.FLAG_IMMUTABLE)).build();}
 /* 初始化通知渠道并启动后台同步工作线程。 */ @Override public void onCreate(){
  super.onCreate();
  NotificationManager manager=getSystemService(NotificationManager.class);
  manager.createNotificationChannel(new NotificationChannel("campus-connection","小镜连接状态",NotificationManager.IMPORTANCE_LOW));
  manager.createNotificationChannel(new NotificationChannel(MESSAGE_CHANNEL,"来自小镜的内容",NotificationManager.IMPORTANCE_LOW));
  NotificationChannel departure=new NotificationChannel(DEPARTURE_CHANNEL,"课前出门提醒",NotificationManager.IMPORTANCE_DEFAULT);
  departure.setSound(null,null);
  departure.setVibrationPattern(new long[]{0,180,140,180});
  manager.createNotificationChannel(departure);
  if(Build.VERSION.SDK_INT>=34)startForeground(1,notice("正在连接"),512);else startForeground(1,notice("正在连接"));
  worker=Executors.newSingleThreadScheduledExecutor();worker.scheduleWithFixedDelay(()->{try{sync();}catch(Exception e){prefs(this).edit().putString("status","连接暂不可用："+e.getClass().getSimpleName()+"。数据仍在本机队列。").apply();}},0,4,TimeUnit.SECONDS);
 }

 private String postNotification(JSONObject command,String id,String text) throws Exception {
  boolean departure=command.optJSONObject("departureReminder")!=null;
  String channelId=departure?DEPARTURE_CHANNEL:MESSAGE_CHANNEL;
  NotificationManager manager=getSystemService(NotificationManager.class);
  if(departure){
   NotificationChannel channel=manager.getNotificationChannel(channelId);
   if(!manager.areNotificationsEnabled()||channel==null||channel.getImportance()==NotificationManager.IMPORTANCE_NONE){
    throw new Exception("手机系统未允许显示课前出门提醒。");
   }
  }
  Notification.Builder builder=new Notification.Builder(this,channelId)
   .setSmallIcon(android.R.drawable.ic_dialog_info).setContentTitle("来自小镜")
   .setContentText(text).setStyle(new Notification.BigTextStyle().bigText(text));
  if(departure)builder.setOnlyAlertOnce(true);
  manager.notify(id.hashCode(),builder.build());
  return departure?"已提交课前出门提醒，振动由手机系统设置控制。":"已提交手机通知。";
 }
 @Override public int onStartCommand(Intent intent,int flags,int startId){return START_NOT_STICKY;}
 @Override public IBinder onBind(Intent i){return null;}
 @Override public void onDestroy(){if(worker!=null)worker.shutdownNow();super.onDestroy();}
 static String hex(byte[] bytes){StringBuilder s=new StringBuilder();for(byte b:bytes)s.append(String.format("%02x",b&255));return s.toString();}
 void sync()throws Exception{sync(false);}
 /* 分批上报通知和回执并获取新动作。只有服务器确认后才移除对应队列项。 */ void sync(boolean flushing)throws Exception{if(!prefs(this).getBoolean("enabled",false))return;int generation=prefs(this).getInt("generation",0);String server=prefs(this).getString("server","");HttpsURLConnection conn=(HttpsURLConnection)new URL(server+"/api/companion/sync").openConnection();conn.setConnectTimeout(8000);conn.setReadTimeout(10000);conn.setInstanceFollowRedirects(false);String pin=prefs(this).getString("pin","");
  if(!pin.isEmpty()){SSLContext ctx=SSLContext.getInstance("TLS");ctx.init(null,new TrustManager[]{new X509TrustManager(){public X509Certificate[]getAcceptedIssuers(){return new X509Certificate[0];}public void checkClientTrusted(X509Certificate[]a,String b)throws CertificateException{throw new CertificateException();}public void checkServerTrusted(X509Certificate[]a,String b)throws CertificateException{try{if(a.length==0||!pin.equals(hex(MessageDigest.getInstance("SHA-256").digest(a[0].getEncoded()))))throw new CertificateException("平台证书已变化");a[0].checkValidity();}catch(GeneralSecurityException e){throw new CertificateException(e);}}}},null);conn.setSSLSocketFactory(ctx.getSocketFactory());conn.setHostnameVerifier((host,session)->{try{return pin.equals(hex(MessageDigest.getInstance("SHA-256").digest(session.getPeerCertificates()[0].getEncoded())));}catch(Exception e){return false;}});}
  conn.setRequestMethod("POST");conn.setRequestProperty("Authorization","Bearer "+token());conn.setRequestProperty("Content-Type","application/json");conn.setDoOutput(true);
  JSONArray ns,acks;synchronized(LOCK){ns=head(queue(this,"notifications"),10);acks=head(queue(this,"acks"),10);}Intent battery=registerReceiver(null,new IntentFilter(Intent.ACTION_BATTERY_CHANGED));int level=battery==null?-1:battery.getIntExtra("level",-1),scale=battery==null?100:battery.getIntExtra("scale",100);String enabled=Settings.Secure.getString(getContentResolver(),"enabled_notification_listeners");
  JSONObject body=new JSONObject().put("name",Build.MANUFACTURER+" "+Build.MODEL).put("sampledAt",System.currentTimeMillis()).put("battery",level<0?JSONObject.NULL:Math.round(level*100f/Math.max(1,scale))).put("notificationsEnabled",enabled!=null&&enabled.contains(getPackageName())).put("notifications",ns).put("acks",acks).put("queueDropped",prefs(this).getInt("queueDropped",0));
  try{if(!prefs(this).getBoolean("enabled",false)||generation!=prefs(this).getInt("generation",0))return;conn.getOutputStream().write(body.toString().getBytes("UTF-8"));int code=conn.getResponseCode();if(code!=200)throw new IOException("HTTP "+code);ByteArrayOutputStream bytes=new ByteArrayOutputStream();try(InputStream in=conn.getInputStream()){byte[] buf=new byte[4096];int n;while((n=in.read(buf))>0){bytes.write(buf,0,n);if(bytes.size()>200000)throw new IOException("response too large");}}JSONObject reply=new JSONObject(bytes.toString("UTF-8"));if(!prefs(this).getBoolean("enabled",false)||generation!=prefs(this).getInt("generation",0))return;removeSent(this,"notifications",ns);removeSent(this,"acks",acks);prefs(this).edit().putString("status","已连接 · "+new java.text.SimpleDateFormat("HH:mm:ss",java.util.Locale.CHINA).format(new java.util.Date())).apply();JSONArray commands=reply.optJSONArray("commands");if(commands!=null)for(int i=0;i<commands.length();i++)execute(commands.getJSONObject(i),generation);if(!flushing&&commands!=null&&commands.length()>0)sync(true);}finally{conn.disconnect();}
 }
 /* 核对动作与配对代次后调用允许的 Android 功能，最终保存本机执行结果。 */ void execute(JSONObject c,int generation)throws Exception{synchronized(LOCK){if(!prefs(this).getBoolean("enabled",false)||generation!=prefs(this).getInt("generation",0))return;String id=c.getString("id"),key="command:"+generation+":"+id;String old=prefs(this).getString(key,null);if(old!=null){JSONObject ack=new JSONObject(old);if(!ack.optBoolean("completed")){ack=new JSONObject().put("id",id).put("at",System.currentTimeMillis()).put("ok",false).put("reply","动作曾中断，未自动重放，请检查手机。");}enqueue(this,"acks",ack,100);return;}
  JSONObject ack=new JSONObject().put("id",id).put("at",System.currentTimeMillis()).put("ok",false).put("completed",false);prefs(this).edit().putString(key,ack.toString()).commit();
  try{if(c.getLong("expires")<System.currentTimeMillis())throw new Exception("手机指令已过期，未执行");String action=c.getString("action");JSONObject p=c.getJSONObject("params");if(action.equals("find_phone")){Vibrator v=getSystemService(Vibrator.class);if(v==null||!v.hasVibrator())throw new Exception("手机没有可用振动器");v.vibrate(VibrationEffect.createWaveform(new long[]{0,300,180,300,180,300},-1));ack.put("reply","手机已发出振动提示。");}else if(action.equals("open_app")){String pkg=p.getString("packageName");if(!pkg.matches("[a-zA-Z][a-zA-Z0-9_]*(\\.[a-zA-Z0-9_]+)+"))throw new Exception("包名无效");if(!Settings.canDrawOverlays(this))throw new Exception("请先在伴侣中允许从镜子打开应用");Intent launch=getPackageManager().getLaunchIntentForPackage(pkg);if(launch==null)throw new Exception("手机没有找到该应用");launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);startActivity(launch);ack.put("reply","已向系统请求打开应用，请确认手机界面。");}else if(action.equals("notify")){ack.put("reply",postNotification(c,id,p.getString("text")));}else throw new Exception("不支持的手机动作");ack.put("ok",true);}catch(Exception e){ack.put("reply",e.getMessage()==null?"手机未完成动作":e.getMessage());}ack.put("completed",true);prefs(this).edit().putString(key,ack.toString()).commit();enqueue(this,"acks",ack,100);
 }}
}

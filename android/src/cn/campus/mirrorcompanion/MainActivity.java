package cn.campus.mirrorcompanion;
import android.app.*;import android.os.*;import android.content.*;import android.graphics.Color;import android.provider.Settings;import android.net.Uri;import android.widget.*;import org.json.*;
/* 安卓伴侣入口。引导用户配对、选择要同步的应用并进入相应系统权限设置。 */
public class MainActivity extends Activity {
 EditText config,apps; TextView status; Handler handler=new Handler(); boolean resumed;
 void button(LinearLayout parent,String title,Runnable action){Button b=new Button(this);b.setText(title);parent.addView(b);b.setOnClickListener(v->{try{action.run();}catch(Exception e){status.setText("未完成："+e.getMessage());}});}
 /* 装配手机界面和相关按钮，显示最近同步状态。 */ @Override public void onCreate(Bundle state){super.onCreate(state);ScrollView scroll=new ScrollView(this);LinearLayout box=new LinearLayout(this);box.setOrientation(1);box.setPadding(32,32,32,32);scroll.addView(box);setContentView(scroll);
 TextView title=new TextView(this);title.setText("小镜 · 手机伴侣");title.setTextSize(25);title.setTextColor(Color.rgb(20,45,60));box.addView(title);
 TextView help=new TextView(this);help.setText("1.在小镜网页“消息→安卓手机伴侣”生成配置并粘贴。\n2.点连接，按需开启通知使用权。\n3.只同步下面选定应用的通知；没有聊天记录读取权限。\n手机控制的实际效果以本机界面为准。");box.addView(help);
 config=new EditText(this);config.setHint("粘贴网页生成的连接配置");config.setMinLines(3);config.setInputType(0x20081);box.addView(config);
 apps=new EditText(this);apps.setHint("允许同步的应用包名，逗号分隔");apps.setText(BridgeService.prefs(this).getString("apps","com.tencent.mm,com.tencent.mobileqq"));box.addView(apps);
 status=new TextView(this);status.setTextSize(16);box.addView(status);
 button(box,"连接小镜",()->{try{String raw=config.getText().toString().trim();if(!raw.isEmpty())BridgeService.saveConfig(this,new JSONObject(raw));BridgeService.prefs(this).edit().putString("apps",apps.getText().toString().trim()).putBoolean("enabled",true).apply();if(Build.VERSION.SDK_INT>=33)requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"},1);startForegroundService(new Intent(this,BridgeService.class));config.setText("");status.setText("正在连接，结果会显示在这里。");}catch(Exception e){throw new RuntimeException(e.getMessage());}});
 button(box,"开启通知使用权",()->startActivity(new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)));
 button(box,"允许从镜子打开手机应用",()->startActivity(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,Uri.parse("package:"+getPackageName()))));
 button(box,"打开小镜网页",()->{String server=BridgeService.prefs(this).getString("server","");if(server.startsWith("https://"))startActivity(new Intent(Intent.ACTION_VIEW,Uri.parse(server)));else status.setText("请先粘贴连接配置。");});
 button(box,"断开并清除连接",()->{synchronized(BridgeService.LOCK){BridgeService.prefs(this).edit().putInt("generation",BridgeService.prefs(this).getInt("generation",0)+1).putBoolean("enabled",false).remove("secret").remove("server").remove("pin").remove("notifications").remove("acks").commit();}stopService(new Intent(this,BridgeService.class));status.setText("已断开，手机不再发送通知。");});
 }
 @Override public void onResume(){super.onResume();resumed=true;handler.post(new Runnable(){public void run(){status.setText(BridgeService.prefs(MainActivity.this).getString("status","尚未连接")+(BridgeService.prefs(MainActivity.this).getInt("queueDropped",0)>0?"\n通知缓冲溢出："+BridgeService.prefs(MainActivity.this).getInt("queueDropped",0)+"条，请检查连接。":""));if(resumed)handler.postDelayed(this,1500);}});}
 @Override public void onPause(){resumed=false;super.onPause();}
}

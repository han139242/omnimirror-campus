import { resolve, join } from 'node:path';
import { realpathSync, existsSync, lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
/* 隔离演示数据与真实运行目录，提供可重复初始化的本地演示环境。 */
// Reset is confined to a separately owned runtime. No real device is paired.
/* 确保演示模式只能使用指定的独立运行路径，防止演示初始化写进正式库。 */ export function assertDemoRuntime(base,runtime){
  const expected=resolve(base,'.demo-v6');
  if(resolve(runtime)!==expected)throw new Error('演示模式只能使用项目内 .demo-v6 隔离目录');
  if(existsSync(expected)&&realpathSync(expected)!==expected)throw new Error('演示目录不能是指向其他数据的链接');
  if(realpathSync(base)!==resolve(base))throw new Error('演示项目目录不能是链接');
  for(const name of ['campus.sqlite','campus.sqlite-wal','campus.sqlite-shm','access.json']){
    const file=join(expected,name);
    if(existsSync(file)){
      const stat=lstatSync(file);
      if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||realpathSync(file)!==file)throw new Error('演示数据文件不能是链接或共享文件');
    }
  }
  const dbPath=join(expected,'campus.sqlite');
  if(existsSync(dbPath)){
    const db=new DatabaseSync(dbPath,{readOnly:true});
    try{
      const row=db.prepare("SELECT value FROM meta WHERE key='settings'").get();
      if(!row||JSON.parse(row.value).deviceId!=='campus-demo-isolated')throw new Error('已有数据库不属于隔离演示，拒绝修改');
    }finally{db.close();}
  }
  return expected;
}
export function resetDemo(store){
  if(store.meta('settings').deviceId!=='campus-demo-isolated')throw new Error('真实设备禁止演示复位');
  const day=new Date(Date.now()+28800000).toISOString().slice(0,10),start=Date.parse(day+'T00:00:00+08:00');
  store.change(store.meta('version'),()=>{
    // This function is reachable only after the server startup path guard.
    store.db.exec('DELETE FROM objects; DELETE FROM commands; DELETE FROM command_hops; DELETE FROM audit;');
    store.putMeta('settings',{...store.meta('settings'),privacy:false,semesterStart:new Date(start+28800000-86400000*((new Date(start+28800000).getUTCDay()+6)%7)).toISOString().slice(0,10)});
    for(const [i,h,title] of [[0,8,'示例：物联网与边缘计算'],[1,14,'示例：软件工程实践'],[2,19,'示例：晚间自习']])store.put('course',{id:'demo-course-'+i,title,source:'ics',uid:'demo-course-'+i,startAt:start+h*3600000,endAt:start+(h+1.5)*3600000,location:'示例教室',reminderMinutes:15});
    for(const [i,h,title,done] of [[0,9,'示例：已完成晨间阅读',true],[1,17,'示例：提交课程作业',false],[2,21,'示例：整理实验记录',false]])store.put('task',{id:'demo-task-'+i,title,kind:'task',due:start+h*3600000,done,completedAt:done?start+h*3600000:null,private:false,reminderMinutes:0});
    store.put('task',{id:'demo-overdue',title:'示例：昨日未完成事项',kind:'task',due:start-3600000,done:false,private:false,reminderMinutes:0});
    store.putMeta('lastAnswer',{text:'今天有三段学习安排。完成后的事项会收起，昨日未完成的事项单独保留。此页使用隔离示例数据。',at:Date.now(),sources:[]});
    store.putMeta('weather',null);store.putMeta('demoSeed',{day,at:Date.now(),simulation:true});
    store.audit('demo.reset',{simulation:true,day});
  });
  return {ok:true,simulation:true,day};
}

/* 启动独立的示例环境，使用与正式数据分隔的运行目录。 */ import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname,join } from 'node:path';
const base=dirname(dirname(fileURLToPath(import.meta.url)));
const child=spawn(process.execPath,[join(base,'server.mjs')],{cwd:base,stdio:'inherit',env:{...process.env,CAMPUS_DEMO:'yes',CAMPUS_DATA_DIR:join(base,'.demo-v6'),CAMPUS_DEVICE_ID:'campus-demo-isolated',CAMPUS_PORT:'8878',CAMPUS_MQTT_PORT:'18878',CAMPUS_HOST:'127.0.0.1',CAMPUS_AI_APPROVED:'no',CAMPUS_AI_KEY:'',DEEPSEEK_API_KEY:'',OPENAI_API_KEY:''}});
child.on('error',e=>{console.error(e.message);process.exitCode=1;});child.on('exit',code=>{process.exitCode=code??1;});
process.on('SIGINT',()=>child.kill('SIGINT'));process.on('SIGTERM',()=>child.kill('SIGTERM'));

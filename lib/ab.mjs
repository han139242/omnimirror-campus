import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AppError } from './common.mjs';
/* 托盘算法回放展示。区分真正带人工标签的评估报告和仅供探索的历史重放。 */
/* 读取独立实验报告，并核对实验来源、样本和版本条件。 */ function labelledReport(base) {
  const file=join(base,'evidence','ab-labelled-report.json');
  if(!existsSync(file))return {status:'missing'};
  try{
    const data=JSON.parse(readFileSync(file,'utf8'));
    const expected={pilot:7,accept:55};
    if(data.type!=='algorithm-report'||data.simulation!==false||data.protocolComplete!==true||
       !Object.hasOwn(expected,data.phase)||data.rounds!==expected[data.phase]||
       !/^[a-f0-9]{64}$/.test(data.input?.sha256||''))return {status:'incomplete'};
    const metrics={};
    for(const name of ['A','B']){
      const m=data.metrics[name],empty=m.confusion.empty,present=m.confusion.present;
      const counts=[empty.empty,empty.present,empty.unknown,present.empty,present.present,present.unknown];
      if(!counts.every(n=>Number.isSafeInteger(n)&&n>=0)||counts.reduce((a,b)=>a+b,0)!==m.labelledSamples||
         m.labelledSamples<=0||!Number.isSafeInteger(m.missedPutDetections)||m.missedPutDetections<0||
         !Number.isSafeInteger(m.missedTakeDetections)||m.missedTakeDetections<0)return {status:'incomplete'};
      metrics[name]={samples:m.labelledSamples,correct:empty.empty+present.present,
        falsePositive:empty.present,falseNegative:present.empty,unknown:empty.unknown+present.unknown,
        missedPut:m.missedPutDetections,missedTake:m.missedTakeDetections,
        medianMs:Number.isFinite(m.latencyMedianMs)&&m.latencyMedianMs>=0?m.latencyMedianMs:null,
        p90Ms:Number.isFinite(m.latencyP90Ms)&&m.latencyP90Ms>=0?m.latencyP90Ms:null};
    }
    if(metrics.A.samples!==metrics.B.samples)return {status:'incomplete'};
    return {status:'available',phase:data.phase,rounds:data.rounds,inputSha256:data.input.sha256,metrics};
  }catch{return {status:'incomplete'};}
}

// A/B 回放结果来自离线脚本 edge/history_replay.py 对真实历史原始读数的重放。
// 平台只读展示，不在这里重算，避免两处实现漂移。
/* 把已存在的对照材料转换成网页能展示的数据，缺少真值时保留限制说明。 */ export function abReplay(base) {
  const file = join(base, 'evidence', 'ab-replay-history.json');
  if (!existsSync(file)) throw new AppError('还没有 A/B 回放结果，请先运行 edge/history_replay.py', 404);
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new AppError('A/B 回放结果文件无法读取', 500);
  }
  return {
    ...data,
    generatedBy: 'edge/history_replay.py',
    evidencePath: '小镜Campus/evidence/ab-replay-history.json',
    labelled: labelledReport(base),
    graded: false,
    gradedReason: '这是对历史原始读数的离线回放，不是人工按键标注的 20 轮调参 + 55 轮验收采集。'
  };
}

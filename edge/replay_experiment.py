"""Replay A/B on identical immutable measurements; missing proof remains unverified."""
import argparse,collections,datetime,json,statistics
from pathlib import Path
from experiment_io import PLANS, REQUIRED, TRUTH, load_lines, digest, code_hash, algorithms, freeze_parameters
from card_calibration import percentile
from card_algorithm import DEFAULTS, adc_valid
# 回放带人工真值的托盘实验记录，在相同输入上比较两种判定方法。
def validate_capture(lines):  # 先验证采集记录的阶段、结束标记和时间关系，再开始计算实验结果。
    s=lines[0];phase=s.get('phase');issues=[]
    if s.get('type')!='session' or s.get('simulation') is not False or phase not in PLANS:raise ValueError('需要真实标注实验文件，不能用模拟数据验收')
    if s.get('algorithmSha256')!=code_hash():issues.append('采集后的算法源码发生变化')
    if s.get('planned')!=PLANS[phase]:issues.append('计划轮次或场景不符合验收协议')
    if phase=='pilot' and s.get('parameters')!=DEFAULTS:issues.append('预实验必须使用预先指定的默认参数')
    calibration_end=max(s['calibration'][key]['summary'].get('lastAt',0) for key in ('empty','card')) if phase=='pilot' else 0
    groups=[]
    for n,kind in enumerate(PLANS[phase],1):
        group=[r for r in lines[1:] if r.get('round')==n];start=[r for r in group if r.get('type')=='round-start'];end=[r for r in group if r.get('type')=='round-end']
        labels=[r for r in group if r.get('type')=='label'];readings=[r for r in group if r.get('type')=='reading' and r.get('countedUnique') is True]
        if len(start)!=1 or len(end)!=1:issues.append(f'第{n}轮未完整开始/结束')
        if [r.get('action') for r in labels]!=REQUIRED[kind]:issues.append(f'第{n}轮动作顺序错误或重复，整轮不得删除')
        if any(r.get('truth')!=TRUTH.get(r.get('action')) for r in labels):issues.append(f'第{n}轮动作和真值标注不一致')
        if phase=='pilot' and (not calibration_end or any(r['at']<=calibration_end for r in labels)):
            issues.append(f'第{n}轮标签时间未晚于校准采样')
        if any(r.get('kind')!=kind for r in group):issues.append(f'第{n}轮场景标签冲突')
        if len(readings)<20:issues.append(f'第{n}轮有效时间戳不足20个')
        if sum(type(r.get('raw')) is int and r.get('rawQuality')=='ok' for r in readings)<20:issues.append(f'第{n}轮真实有效原始读数不足20个')
        if len({r.get('at') for r in readings})!=len(readings):issues.append(f'第{n}轮时间戳重复')
        if phase=='accept' and any(r.get('rawQuality')=='ok' and r.get('onlineParametersMatch') is not True for r in readings):issues.append(f'第{n}轮在线冻结参数不一致或缺校验')
        if phase=='accept' and any(r.get('rawQuality')=='ok' and
            (r.get('decision',{}).get('algorithmSha256')!=s.get('algorithmSha256') or
             r.get('decision',{}).get('frozenSha256')!=s.get('frozenSha256') or
             r.get('decision',{}).get('parameters')!=s.get('parameters')) for r in readings):issues.append(f'第{n}轮在线运行版本或参数证据不一致')
        if len(end)==1 and labels:
            times=[r['at'] for r in labels]+[end[0]['at']]
            if any(b-a<5000 for a,b in zip(times,times[1:])):issues.append(f'第{n}轮每段状态需保持至少5秒')
            for i,label in enumerate(labels):
                stop=times[i+1];segment=[r for r in readings if label['at']<=r['at']<stop]
                if label.get('action')=='disconnect':
                    evidence=[r for r in segment if r.get('rawQuality')=='error' and r.get('reportedQuality')=='error']
                    if len(evidence)<3 or evidence[-1]['at']-evidence[0]['at']<3000 or stop-evidence[-1]['at']>1500:
                        issues.append(f'第{n}轮断线段缺持续传感器错误证据；HTTP不可达不能冒充HX711断线')
                else:
                    evidence=[r for r in segment if type(r.get('raw')) is int and adc_valid(r['raw']) and r.get('rawQuality')=='ok']
                    if len(evidence)<20 or evidence[-1]['at']-evidence[0]['at']<4000 or evidence[0]['at']-label['at']>1000 or stop-evidence[-1]['at']>1000 or any(b['at']-a['at']>1500 for a,b in zip(evidence,evidence[1:])):
                        issues.append(f'第{n}轮{label.get("action")}段有效采样不足或缺首尾覆盖/间隙过大')
        groups.append({'round':n,'kind':kind,'records':group,'labels':labels})
    actual_rounds={r.get('round') for r in lines[1:] if 'round' in r}
    if actual_rounds-set(range(1,len(PLANS[phase])+1)):issues.append('存在计划外轮次')
    if not lines[-1].get('complete') or lines[-1].get('type')!='capture-summary':issues.append('采集没有完整结束')
    return s,groups,issues
# 将算法输出和人工标注对齐，累积误判与响应时间等对照指标。
def analyze(lines,parameters=None):
    s,groups,issues=validate_capture(lines);params=parameters or s['parameters'];trace=[]
    if s['phase']=='pilot' and params!=DEFAULTS:raise ValueError('预实验不能按本批样本调整默认参数')
    metrics={name:{'confusion':{truth:{output:0 for output in ('empty','present','unknown')} for truth in ('empty','present')},
                   'falseRemovalTransitions':0,'missedTakeDetections':0,'missedPutDetections':0,'falseReminders':0,'missedReminders':0,'latencies':[],'failureCases':[]} for name in ('A','B')}
    detectors=algorithms(s['calibration'],params);last_output={'A':None,'B':None}
    # Preserve detector state across rounds as on the real device. Long gaps reset
    # B's pending filter/confirmation through the shared algorithm's gap rule.
    for group in groups:
        labels=group['labels'];samples=[]
        for r in group['records']:
            if r.get('type')=='reading' and r.get('countedUnique') is True:
                at=r['at'];raw=r.get('raw');quality=r.get('rawQuality','error')
            elif r.get('type')=='error':at=r['capturedAt'];raw=None;quality='error'
            else:continue
            if samples and at<=samples[-1]['at']:
                issues.append(f"第{group['round']}轮采样时间倒退");continue
            previous_labels=[l for l in labels if l['at']<=at];truth=previous_labels[-1]['truth'] if previous_labels else None
            row={'round':group['round'],'kind':group['kind'],'at':at,'raw':raw,'quality':quality,'truth':truth}
            for name,detector in detectors.items():
                result=detector.update(raw,at,quality);output=result['value'];row[name]=result
                m=metrics[name]
                if truth in ('empty','present'):m['confusion'][truth][output or 'unknown']+=1
                if last_output[name]=='present' and output=='empty' and truth=='present':
                    m['falseRemovalTransitions']+=1;m['failureCases'].append({'round':group['round'],'at':at,'type':'false-removal','truth':truth,'raw':raw})
                if output is not None:last_output[name]=output
            samples.append(row);trace.append(row)
        for i,label in enumerate(labels):
            if label['action'] not in ('put','take'):continue
            until=labels[i+1]['at'] if i+1<len(labels) else next((r['at'] for r in group['records'] if r.get('type')=='round-end'),label['at'])
            for name in ('A','B'):
                matches=[r for r in samples if label['at']<=r['at']<until and r[name]['value']==label['truth']]
                if matches:metrics[name]['latencies'].append({'round':group['round'],'action':label['action'],'ms':matches[0]['at']-label['at']})
                else:
                    m=metrics[name];m['missedTakeDetections' if label['action']=='take' else 'missedPutDetections']+=1
                    m['failureCases'].append({'round':group['round'],'at':label['at'],'type':'missed-'+label['action'],'truth':label['truth']})
        # Business rule on the deployed mirror: present => "card is still on
        # tray". Count per-labelled-segment false/missing screen reminders in
        # the final one second, after the predeclared five-second settling hold.
        # These are rule-replay results, not measured speaker playback counts.
        for i,label in enumerate(labels):
            if label.get('truth') not in ('empty','present'):continue
            until=labels[i+1]['at'] if i+1<len(labels) else next((r['at'] for r in group['records'] if r.get('type')=='round-end'),label['at'])
            tail=[r for r in samples if max(label['at'],until-1000)<=r['at']<until]
            for name in ('A','B'):
                if not tail:continue
                active=any(r[name]['value']=='present' and r[name]['quality']=='ok' for r in tail)
                if label['truth']=='empty' and active:
                    metrics[name]['falseReminders']+=1;metrics[name]['failureCases'].append({'round':group['round'],'at':tail[-1]['at'],'type':'false-presence-reminder','truth':'empty'})
                elif label['truth']=='present' and not active:
                    metrics[name]['missedReminders']+=1;metrics[name]['failureCases'].append({'round':group['round'],'at':tail[-1]['at'],'type':'missed-presence-reminder','truth':'present'})
    for m in metrics.values():
        matrix=m['confusion'];total=sum(sum(row.values()) for row in matrix.values());correct=matrix['empty']['empty']+matrix['present']['present']
        delays=[d['ms'] for d in m['latencies']]
        m.update(labelledSamples=total,accuracy=correct/total if total else None,latencyMedianMs=statistics.median(delays) if delays else None,
                 latencyP90Ms=percentile(delays,.90) if delays else None)
    failures=[{'algorithm':name,**f} for name,m in metrics.items() for f in m['failureCases']]
    report={'type':'algorithm-report','phase':s['phase'],'at':datetime.datetime.now().astimezone().isoformat(),'simulation':False,
            'protocolComplete':not issues,'issues':issues,'rounds':len(groups),'parameters':params,'calibration':s['calibration'],
            'algorithmSha256':code_hash(),'metrics':metrics,'realFailureCases':failures,
            'failureAnalysisStatus':'待结合原始曲线和现场记录分析' if failures else '未验证：本数据未检出真实失败案例，不编造失败',
            'metricDefinitions':{'reminders':'按镜面present时提示带卡的规则，在每个≥5秒标注段最后1秒回放统计误提醒/漏提醒段数；不代表实际语音次数。','transitions':'falseRemovalTransitions仅统计标注有卡时的错误取卡跳变，missedTake/PutDetections是对应操作段未检测到目标状态。','latency':'首次输出目标状态的采样时间减人工动作完成按键时间，包括放卡和取卡。'},
            'limits':['准确率按人工标注时间段的逐点分类计算；未知输出计入分母。','按键标注有人工反应延迟，时间指标不能作为硬件级延迟。','真实动作需操作者执行，本工具不能替代现场视频核验。']}
    return report,trace

def replay(args):
    lines=load_lines(args.input);s=lines[0];parameters=None
    if s.get('phase')=='accept':
        if not args.frozen:raise ValueError('验收回放必须提供采集时的冻结参数文件')
        frozen=freeze_parameters(args.frozen)
        if s.get('frozenSha256')!=digest(args.frozen) or s.get('parameters')!=frozen['parameters'] or s.get('calibration')!=frozen['calibration']:
            raise ValueError('验收文件与冻结参数不一致，不能重调验收集参数')
        if args.parameters:raise ValueError('验收集不能修改参数')
    elif s.get('phase')=='pilot' and args.parameters:raise ValueError('预实验使用预先指定的默认参数')
    elif args.parameters:parameters=json.loads(Path(args.parameters).read_text(encoding='utf-8'))
    if s.get('phase')=='pilot' and args.freeze:raise ValueError('预实验不能生成冻结参数')
    report,trace=analyze(lines,parameters);report['input']={'file':str(Path(args.input).resolve()),'sha256':digest(args.input)}
    out=Path(args.out);out.mkdir(parents=True,exist_ok=False)
    (out/'report.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
    (out/'trace.jsonl').write_text(''.join(json.dumps(r,ensure_ascii=False)+'\n' for r in trace),encoding='utf-8')
    # Standalone plots only when the plotting library is installed. The report
    # explicitly records unavailable plot tooling instead of claiming a figure.
    try:
        import matplotlib
        matplotlib.use('Agg');import matplotlib.pyplot as plt
        fig,axes=plt.subplots(3,1,figsize=(12,8),sharex=True,layout='constrained')
        if trace:
            origin=trace[0]['at'];x=[(r['at']-origin)/1000 for r in trace]
            axes[0].plot(x,[r['raw'] if r['raw'] is not None else float('nan') for r in trace],lw=.8,color='#555555')
            axes[0].set_ylabel('Raw ADC')
            for ax,name,color in zip(axes[1:],('A','B'),('#D55E00','#0072B2')):
                ax.step(x,[{'empty':0,'present':1}.get(r[name]['value'],float('nan')) for r in trace],where='post',lw=1,label=name,color=color)
                ax.step(x,[{'empty':0,'present':1}.get(r['truth'],float('nan')) for r in trace],where='post',lw=.8,color='black',ls='--',label='Label')
                ax.set_yticks([0,1],['Empty','Present']);ax.legend(loc='upper right')
            axes[-1].set_xlabel('Time from first captured sample (s)');fig.savefig(out/'comparison.svg');fig.savefig(out/'comparison.png',dpi=180);plt.close(fig)
            report['figures']=['comparison.svg','comparison.png']
        else:report['figuresStatus']='未验证：无可绘制数据'
    except ImportError:report['figuresStatus']='未验证：当前解释器未安装matplotlib，可将原始文件在电脑回放'
    (out/'report.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
    if args.freeze:
        if report['phase']!='tune' or not report['protocolComplete']:raise ValueError('只有完整调参集可冻结；问题见report.json')
        frozen={'type':'frozen-parameters','at':report['at'],'tuningComplete':True,'tuningRounds':report['rounds'],
                'tuningInput':report['input'],'parameters':report['parameters'],'calibration':report['calibration'],'algorithmSha256':code_hash()}
        with Path(args.freeze).open('x',encoding='utf-8') as f:json.dump(frozen,f,ensure_ascii=False,indent=2)
    print(json.dumps({'out':str(out.resolve()),'protocolComplete':report['protocolComplete'],'issues':report['issues'],'failureCases':len(report['realFailureCases'])},ensure_ascii=False))
    return report['protocolComplete']

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--input',required=True);p.add_argument('--out',required=True);p.add_argument('--parameters');p.add_argument('--freeze');p.add_argument('--frozen')
    try:ok=replay(p.parse_args())
    except (ValueError,OSError,KeyError) as e:print(str(e));raise SystemExit(2)
    raise SystemExit(0 if ok else 2)

"""Apply measured frozen calibration/parameters to the online detector, preserve recovery."""
import argparse,datetime,json,sqlite3,time
from pathlib import Path
from experiment_io import freeze_parameters,measured_calibration,load_lines,digest,code_hash
from replay_experiment import analyze
# 把已冻结的称重实验参数应用到树莓派校准库，并保留可恢复副本。
def apply(path,root):  # 先校验文件、校准来源和算法版本，再在本地事务中更新参数。
    root=Path(root).resolve();frozen=freeze_parameters(path);cal=frozen['calibration']
    measured=measured_calibration(cal['empty']['file'],cal['card']['file'])
    if measured!=cal:raise ValueError('冻结校准证据与当前原始文件不一致')
    source=frozen['tuningInput']
    if digest(source['file'])!=source['sha256']:raise ValueError('调参原始文件已变更')
    report,_=analyze(load_lines(source['file']),frozen['parameters'])
    if report['phase']!='tune' or not report['protocolComplete']:raise ValueError('完整调参证据不足，未应用')
    dbpath=root/'data/edge.sqlite'
    db=sqlite3.connect('file:'+str(dbpath)+'?mode=rw',uri=True,timeout=10)
    recover=root/'evidence/parameter-recovery'/datetime.datetime.now().strftime('%Y%m%d-%H%M%S-%f');recover.mkdir(parents=True,exist_ok=False)
    try:
        backup=sqlite3.connect(recover/'edge.sqlite');db.backup(backup);backup.close()
        db.execute('BEGIN IMMEDIATE')
        previous=db.execute("SELECT v FROM kv WHERE k='card_calibration'").fetchone()
        (recover/'previous-calibration.json').write_text(previous[0] if previous else 'null',encoding='utf-8')
        next_cal={'empty':cal['empty']['summary']['median'],'card':cal['card']['summary']['median'],'noise':cal['separation']['noise'],
                  'baseline':cal['empty']['summary']['median'],'seen_card':True,'parameters':frozen['parameters'],
                  'frozenSha256':digest(path),'algorithmSha256':code_hash(),'separation':cal['separation'],'proof':{},'appliedAt':int(time.time()*1000)}
        for label in ('empty','card'):
            points=[{'at':r['at'],'raw':r['raw']} for r in load_lines(cal[label]['file']) if r.get('type')=='reading' and r.get('countedUnique') is True]
            next_cal['proof'][label]={'summary':cal[label]['summary'],'points':points,'source':cal[label]['file'],'sha256':cal[label]['sha256'],'simulation':False}
        db.execute("INSERT INTO kv(k,v) VALUES('card_calibration',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v",(json.dumps(next_cal,ensure_ascii=False),));db.commit()
    except Exception:
        db.rollback();raise
    finally:db.close()
    record={'appliedAt':next_cal['appliedAt'],'frozenSha256':next_cal['frozenSha256'],'algorithmSha256':code_hash(),'recovery':str(recover),'scope':'仅更新传感器校准与算法参数，不改任务/课表/消息','runtimeVerification':'未验证：需核对/state card.decision参数哈希与冻结文件一致'}
    (recover/'apply-receipt.json').write_text(json.dumps(record,ensure_ascii=False,indent=2),encoding='utf-8');print(json.dumps(record,ensure_ascii=False))
    return record

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--frozen',required=True);p.add_argument('--root',default=str(Path(__file__).resolve().parent));a=p.parse_args()
    try:apply(a.frozen,a.root)
    except (ValueError,OSError,sqlite3.Error) as e:print(str(e));raise SystemExit(2)

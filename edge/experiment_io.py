"""Immutable raw experiment files and measured calibration provenance."""
import hashlib,json
from pathlib import Path
from card_calibration import summarize,separation
from card_algorithm import DEFAULTS
# 校验算法实验材料、计算文件摘要，并建立可重复使用的校准和参数记录。
PLANS = {
    'pilot': ['card']*5+['touch']*2,
    'tune': ['card']*20,
    'accept': ['card']*30+['touch']*10+['table']*10+['disconnect']*5,
}
REQUIRED = {'card':['empty','put','take'],'touch':['put','touch'],'table':['put','table'],
            'disconnect':['put','disconnect','reconnect']}
TRUTH = {'empty':'empty','put':'present','take':'empty','touch':'present','table':'present',
         'disconnect':None,'reconnect':'present'}

def digest(path):return hashlib.sha256(Path(path).read_bytes()).hexdigest()
def load_lines(path):
    with Path(path).open(encoding='utf-8') as f:return [json.loads(line) for line in f if line.strip()]
# 读取空盘和校园卡两组真实记录，确认来源与数据有效后生成校准输入。
def measured_calibration(empty_path,card_path):
    result={}
    for label,path in [('empty',empty_path),('card',card_path)]:
        lines=load_lines(path)
        session=lines[0]
        if session.get('type')!='session' or session.get('label')!=label or session.get('simulation') is not False:
            raise ValueError('需要对应标签的真实采集文件')
        points=[{'at':r['at'],'raw':r['raw']} for r in lines if r.get('type')=='reading' and r.get('countedUnique') is True]
        accepted=[r for r in lines if r.get('type')=='reading' and r.get('countedUnique') is True]
        if any(r.get('rawQuality','ok')!='ok' or r.get('quality') not in ('ok','uncalibrated','warming','unstable') or
               type(r.get('capturedAt')) is not int or type(r.get('at')) is not int or not 0<=r['capturedAt']-r['at']<2000 for r in accepted):
            raise ValueError('校准点的原始质量或新鲜度无效，不能只信任计数标志')
        if any(points[i]['at']<=points[i-1]['at'] for i in range(1,len(points))):raise ValueError('校准时间倒退')
        final=lines[-1];requested=session.get('requested')
        if type(requested) is not int or requested<200 or final.get('type')!='summary' or final.get('complete') is not True or final.get('label')!=label or final.get('count')!=requested or len(points)!=requested:
            raise ValueError('校准采集未完整结束或点数不一致，保留原始文件但不能进入冻结流程')
        if any(r.get('label')!=label for r in lines if r.get('type')=='reading'):raise ValueError('采集标签不一致')
        result[label]={'summary':summarize(points),'file':str(Path(path).resolve()),'sha256':digest(path)}
    result['separation']=separation(result['empty']['summary'],result['card']['summary'])
    return result

def algorithms(calibration,parameters):
    from card_algorithm import CardDetector,FixedThreshold
    e=calibration['empty']['summary']['median'];c=calibration['card']['summary']['median']
    return {'A':FixedThreshold(e,c),'B':CardDetector(e,c,calibration['separation']['noise'],parameters)}

def code_hash():return digest(Path(__file__).with_name('card_algorithm.py'))
def freeze_parameters(path):  # 保留参数以及其依赖数据和算法版本的摘要，供后续对照实验核验。
    data=json.loads(Path(path).read_text(encoding='utf-8'))
    if data.get('type')!='frozen-parameters' or not data.get('tuningComplete') or data.get('tuningRounds',0)<20:
        raise ValueError('验收前需完成20轮调参并冻结参数')
    if data.get('algorithmSha256')!=code_hash():raise ValueError('算法源码已变更，需要重新冻结并采集验收集')
    algorithms(data['calibration'],data['parameters'])
    return data

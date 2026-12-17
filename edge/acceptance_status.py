"""Read-only acceptance observation; no GPIO claims or calibration changes."""
import argparse
import json
import math
import time
import urllib.request
# 只读取树莓派状态接口，记录验收时各模块的可用性和事件证据。
# 解析实机状态并整理成便于查看的结构化检查结果。
def observe(url):
    with urllib.request.urlopen(url, timeout=4) as response:
        snapshot = json.load(response)
    now = int(time.time() * 1000)
    device = snapshot.get('device') or {}
    result = {}
    for key in ('pir', 'climate', 'light', 'card'):
        sensor = device.get('sensors', {}).get(key, {})
        at, value = sensor.get('at'), sensor.get('value')
        age = now - at if type(at) is int else None
        valid_value = (type(value) is bool if key == 'pir' else
                       type(value) in (int, float) and math.isfinite(value) if key == 'light' else
                       isinstance(value, dict) and all(type(value.get(k)) in (int, float) and math.isfinite(value[k]) for k in ('temperature', 'humidity')) if key == 'climate' else
                       value in ('empty', 'present', 'removed'))
        result[key] = {'quality': sensor.get('quality'), 'value': value, 'at': at, 'ageMs': age,
                       'valid': sensor.get('quality') == 'ok' and valid_value and age is not None and -5000 <= age <= (30000 if key == 'climate' else 7000)}
    network = device.get('network') or {}
    return {'observedAt': now, 'source': url, 'sensors': result,
            'allFourValid': all(s['valid'] for s in result.values()),
            'network': {k: network.get(k) for k in ('lastSync', 'mqtt', 'mqttConnections', 'mqttDisconnects')},
            'physicalResponse': '未验证：需人工移动、遮光、放卡和取卡，并对应观察变化'}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--url', default='http://127.0.0.1:8770/state')
    parser.add_argument('--count', type=int, default=1)
    parser.add_argument('--interval', type=float, default=2)
    args = parser.parse_args()
    if not 1 <= args.count <= 60 or not .2 <= args.interval <= 30:
        parser.error('count应为1–60，interval应为0.2–30秒')
    try:
        for i in range(args.count):
            print(json.dumps(observe(args.url), ensure_ascii=False), flush=True)
            if i + 1 < args.count:
                time.sleep(args.interval)
    except (OSError, ValueError) as error:
        print(json.dumps({'error': str(error), 'verified': False}, ensure_ascii=False))
        raise SystemExit(2)

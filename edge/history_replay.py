"""A/B 回放：用平台历史库里的真实原始读数，分别跑 A（固定阈值）和 B（滤波迟滞）。

重要前提
  平台每约 2 秒才落一帧 telemetry，帧距中位 2061 ms，而 B 的默认 gap_ms 是 1500 ms。
  直接拿冻结默认参数回放，B 会把每一帧都判成「断档」并重置滤波窗口，
  结果全部是「未就绪」——这是回放节奏不匹配，不是算法失效。
  所以本脚本跑两次：
    1) 默认参数（并非已完成实验的冻结参数），记录采样节奏不匹配
    2) gap_ms 调到匹配历史帧距，观察判定行为差异（探索性，不能推断准确率）

这不是人工按键标注的验收实验。20 轮调参 + 55 轮验收必须用 capture_experiment.py 在真终端采。
"""
from __future__ import annotations
# 把数据库中的历史托盘样本取出并重放，以检查算法状态变化和覆盖范围。
import argparse
import json
import sqlite3
import sys
import time
import hashlib
import math
import re
import statistics
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from card_algorithm import DEFAULTS, CardDetector, FixedThreshold  # noqa: E402

DEFAULT_DB = HERE.parent / ".runtime-v6" / "campus.sqlite"
DEFAULT_OUT = HERE.parent / "evidence" / "ab-replay-history.json"
SEGMENT_BREAK_MS = 30_000
MIN_SEGMENT = 20


def load_calibration(path):
    source = Path(path).read_bytes()
    calibration = json.loads(source)
    proof = calibration.get('proof', {})
    summaries = {}
    for name in ('empty', 'card'):
        item = proof.get(name, {})
        points = item.get('points', [])
        if item.get('simulation') is not False or not isinstance(item.get('source'), str) or not item['source'] or len(points) < 200:
            raise ValueError('需要设备原始校准记录，含空盘和校园卡各至少200个实测点；不能手填参考值')
        if any(type(p.get('at')) is not int or type(p.get('raw')) is not int for p in points):
            raise ValueError('校准点时间或原始读数无效')
        if any(b['at'] <= a['at'] for a, b in zip(points, points[1:])):
            raise ValueError('校准点时间重复或倒退')
        median = statistics.median(p['raw'] for p in points)
        if not isinstance(calibration.get(name), (int, float)) or not math.isclose(median, calibration[name], abs_tol=.001):
            raise ValueError('校准参考值与原始点中位数不一致')
        summaries[name] = {'median': median, 'count': len(points), 'lastAt': points[-1]['at']}
    noise = calibration.get('noise')
    if type(noise) not in (int, float) or not math.isfinite(noise) or noise < 0:
        raise ValueError('校准噪声无效')
    CardDetector(summaries['empty']['median'], summaries['card']['median'], noise)
    return {'empty': summaries['empty']['median'], 'card': summaries['card']['median'], 'noise': noise,
            'sha256': hashlib.sha256(source).hexdigest(), 'file': str(Path(path).resolve()),
            'measured': summaries, 'validAfter': max(s['lastAt'] for s in summaries.values())}


def eligible(frame):
    for value in (frame, frame.get('state'), frame.get('status')):
        if not isinstance(value, dict):
            continue
        if any(value.get(k) is True for k in ('simulation', 'synthetic', 'test')):
            return False
        if re.search(r'(?:^|[-_\s])(test|check|fixture|synthetic|demo)(?:$|[-_\s])', str(value.get('source', '')), re.I):
            return False
    return True


def load_points(db_path: Path, device_id, after, before):
    con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        rows = con.execute(
            "SELECT data FROM uplink WHERE deviceId=? AND channel='telemetry' AND sampledAt>=? AND sampledAt<=? ORDER BY sampledAt",
            (device_id, after, before)
        ).fetchall()
    finally:
        con.close()
    raw = []
    excluded = {'testFrames': 0, 'invalidRaw': 0, 'outsideCalibrationWindow': 0, 'duplicateTimestamp': 0}
    for (data,) in rows:
        try:
            obj = json.loads(data)
        except Exception:
            excluded['invalidRaw'] += 1
            continue
        if not eligible(obj):
            excluded['testFrames'] += 1
            continue
        state = obj.get("state") or obj
        card = ((state.get("sensors") or {}).get("card")) or {}
        value, at = card.get("raw"), card.get("at")
        if isinstance(value, int) and isinstance(at, int) and card.get("rawQuality") == "ok":
            if after <= at <= before:
                raw.append((at, value))
            else:
                excluded['outsideCalibrationWindow'] += 1
        else:
            excluded['invalidRaw'] += 1
    seen, clean = set(), []
    for at, value in sorted(raw):
        if at not in seen:
            seen.add(at)
            clean.append((at, value))
        else:
            excluded['duplicateTimestamp'] += 1
    return clean, excluded

# 遇到较长采样间断就拆成新段，避免把跨断点的两笔数据当成连续证据。
def split_segments(points):
    segments, current = [], [points[0]]
    for prev, nxt in zip(points, points[1:]):
        if nxt[0] - prev[0] > SEGMENT_BREAK_MS:
            segments.append(current)
            current = [nxt]
        else:
            current.append(nxt)
    segments.append(current)
    return [s for s in segments if len(s) >= MIN_SEGMENT]

# 逐段应用判卡算法并保留状态变化，供历史探索页对照。
def replay(segments, params, calibration):
    detector = CardDetector(calibration['empty'], calibration['card'], calibration['noise'], dict(params))
    fixed = FixedThreshold(calibration['empty'], calibration['card'])
    total = {"a": {"present": 0, "flips": 0}, "b": {"present": 0, "flips": 0}, "n": 0}
    comparable = agree = 0
    detail = []
    for seg in segments:
        a_seq, b_seq = [], []
        for at, value in seg:
            a_seq.append(fixed.update(value, at)["value"])
            decision = detector.update(value, at)
            b_seq.append(decision["value"] if decision["quality"] == "ok" else None)
        total["n"] += len(seg)
        for name, seq in (("a", a_seq), ("b", b_seq)):
            total[name]["present"] += sum(1 for v in seq if v == "present")
            previous = None
            for v in seq:
                if v is None:
                    continue
                if previous is not None and v != previous:
                    total[name]["flips"] += 1
                previous = v
        for va, vb in zip(a_seq, b_seq):
            if va is not None and vb is not None:
                comparable += 1
                agree += 1 if va == vb else 0
        detail.append({
            "from": time.strftime("%m-%d %H:%M:%S", time.localtime(seg[0][0] / 1000)),
            "to": time.strftime("%m-%d %H:%M:%S", time.localtime(seg[-1][0] / 1000)),
            "samples": len(seg),
            "aFlips": sum(1 for x, y in zip(a_seq, a_seq[1:]) if x is not None and y is not None and x != y),
            "bFlips": sum(1 for x, y in zip(b_seq, b_seq[1:]) if x is not None and y is not None and x != y),
            "bWarming": sum(1 for v in b_seq if v is None),
            "rawRange": [min(v for _, v in seg), max(v for _, v in seg)],
        })
    total["agreement"] = {"same": agree, "comparable": comparable}
    for name in ('a', 'b'):
        # A always classifies a valid input; B explicitly preserves unknown periods.
        unknown = 0 if name == 'a' else sum(d['bWarming'] for d in detail)
        total[name]['unknown'] = unknown
        total[name]['empty'] = total['n'] - total[name]['present'] - unknown
        total[name]['coverage'] = (total['n'] - unknown) / total['n'] if total['n'] else None
    return total, detail


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default=str(DEFAULT_DB))
    ap.add_argument("--out", default=str(DEFAULT_OUT))
    ap.add_argument('--calibration', required=True, help='设备card_calibration的原始JSON导出；不接受手填值')
    ap.add_argument('--device-id', default='magicmirror-pi')
    ap.add_argument('--after', type=int)
    ap.add_argument('--before', type=int)
    args = ap.parse_args()
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")

    db_path, out_path = Path(args.db), Path(args.out)
    if not db_path.exists():
        raise SystemExit(f"平台库不存在：{db_path}")

    calibration = load_calibration(args.calibration)
    after = max(calibration['validAfter'], args.after or 0)
    before = args.before if args.before is not None else int(time.time() * 1000)
    if before < after:
        raise SystemExit('回放结束时间早于校准生效时间')
    points, excluded = load_points(db_path, args.device_id, after, before)
    if len(points) < MIN_SEGMENT * 2:
        raise SystemExit(f"有效原始读数太少（{len(points)} 点），先让设备连续采一段时间。")
    segments = split_segments(points)
    if not segments:
        raise SystemExit('没有至少20点的连续段；不能生成可用回放结论')
    gaps = sorted(b[0] - a[0] for a, b in zip(points, points[1:]))
    cadence = gaps[len(gaps) // 2]

    frozen_stats, _ = replay(segments, DEFAULTS, calibration)
    tuned_params = dict(DEFAULTS, gap_ms=max(DEFAULTS["gap_ms"], int(cadence * 1.25)))
    tuned_stats, detail = replay(segments, tuned_params, calibration)

    result = {
        "type": "history-ab-replay-exploratory",
        'methodologyVersion': 2,
        "note": "真实历史原始读数回放；不是人工标注验收文件，不替代 20 轮调参 + 55 轮验收采集",
        "generatedAt": time.strftime("%Y-%m-%d %H:%M:%S"),
        "source": str(db_path),
        'deviceId': args.device_id,
        'queryWindow': {'after': after, 'before': before},
        'excluded': excluded,
        'shortSegmentPoints': len(points) - tuned_stats['n'],
        "points": tuned_stats['n'],
        "segments": len(segments),
        "cadenceMs": cadence,
        "spanLocal": [
            time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(points[0][0] / 1000)),
            time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(points[-1][0] / 1000)),
        ],
        "calibration": calibration,
        "runWithDefaults": {
            "parameters": DEFAULTS,
            "bPresent": frozen_stats["b"]["present"],
            "n": frozen_stats["n"],
            'unknown': frozen_stats['b']['unknown'],
            "disclosure": (
                f"历史帧距中位 {cadence}ms，默认 gap_ms={DEFAULTS['gap_ms']}ms；"
                f"B 有 {frozen_stats['b']['unknown']}/{frozen_stats['n']} 个样本未判定。"
                "历史快照与在线采集节奏不同；这不是冻结参数验收，也不代表现场表现"
            ),
        },
        "runWithCadenceTuned": {
            "parameters": tuned_params,
            "a": tuned_stats['a'],
            "b": tuned_stats['b'],
            "agreement": tuned_stats["agreement"],
            "disclosure": "gap_ms 仅为匹配回放帧距而调整，属探索性分析，非冻结参数",
        },
        "segmentsDetail": detail,
    }

    out_path.parent.mkdir(parents=True, exist_ok=True)
    input_file = out_path.with_name(out_path.stem + f'-input-{time.time_ns()}.jsonl')
    input_bytes = ''.join(json.dumps({'at': at, 'raw': value}) + '\n' for segment in segments for at, value in segment).encode('utf-8')
    with input_file.open('xb') as f:
        f.write(input_bytes)
    result['inputFile'] = str(input_file.resolve())
    result['inputSha256'] = hashlib.sha256(input_bytes).hexdigest()
    result['algorithmSha256'] = hashlib.sha256((HERE / 'card_algorithm.py').read_bytes()).hexdigest()
    result['limitations'] = ['没有人工真值标签，不能计算准确率、误判率或漏判率',
                            '较少切换可能源于更多未判定，不能当作性能提升',
                            '历史数据为低频快照，回放节奏与在线快速采集不同']
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")

    print(f"历史有效点 {len(points)}，连续段 {len(segments)}，帧距中位 {cadence} ms")
    print(f"[1] 默认 gap_ms={DEFAULTS['gap_ms']}：B 判定有卡 {frozen_stats['b']['present']}/{frozen_stats['n']}；未知 {frozen_stats['b']['unknown']}")
    print(f"[2] gap_ms={tuned_params['gap_ms']}：A 有卡 {tuned_stats['a']['present']}、翻转 {tuned_stats['a']['flips']} 次；"
          f"B 有卡 {tuned_stats['b']['present']}、翻转 {tuned_stats['b']['flips']} 次；"
          f"一致 {tuned_stats['agreement']['same']}/{tuned_stats['agreement']['comparable']}")
    print(f"已写入 {out_path}")


if __name__ == "__main__":
    main()

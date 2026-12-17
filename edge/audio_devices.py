"""Resolve actual ALSA playback capability without opening or changing a device."""
import re
from pathlib import Path
# 从 Linux 的 ALSA 声卡和 PCM 列表整理音频设备，并选择本项目的播放输出。
# 将驱动枚举信息解析为声卡编号、设备名和可用方向。
def inventory(cards, pcm):
    names = {}
    current = None
    for line in cards.splitlines():
        found = re.match(r"^\s*(\d+)\s+\[([^\]]+)\]\s*:\s*(.*)$", line)
        if found:
            current = str(int(found[1]))
            names[current] = {"number": current, "id": found[2].strip(), "description": found[3]}
        elif current is not None and line.strip():
            names[current]["description"] += " " + line.strip()
    outputs = []
    for line in pcm.splitlines():
        found = re.match(r"^(\d+)-(\d+):\s*[^:]+:\s*[^:]+:(.*)$", line)
        if found and re.search(r"\bplayback\s+[1-9]\d*", found[3]):
            card = names.get(str(int(found[1])))
            if card:
                outputs.append({**card, "dev": str(int(found[2]))})
    return outputs

# 优先采用配置指定的输出，结合实际设备列表决定播放和音量控制路径。
def resolve_playback(config, cards=None, pcm=None):
    cfg = config.get("speech", {})
    unavailable = {"available": False, "device": None, "card": None,
                   "reason": "音箱未连接或没有匹配的播放通道，答案在镜面显示"}
    requested = str(cfg.get("playback_device") or "")
    if not requested:
        return {**unavailable, "reason": "还未配置音频输出，答案在镜面显示"}
    try:
        if cards is None:
            cards = Path("/proc/asound/cards").read_text(encoding="utf-8", errors="replace")
        if pcm is None:
            pcm = Path("/proc/asound/pcm").read_text(encoding="utf-8", errors="replace")
    except OSError:
        return unavailable
    outputs = inventory(cards, pcm)
    card_match = re.search(r"CARD=([^,]+)", requested)
    dev_match = re.search(r"DEV=(\d+)", requested)
    numeric = re.fullmatch(r"(?:plug)?hw:(\d+),(\d+)", requested)
    want = card_match[1].strip() if card_match else numeric[1] if numeric else str(cfg.get("mixer_card", ""))
    dev = str(int(dev_match[1] if dev_match else numeric[2] if numeric else "0"))
    identity = str(cfg.get("playback_identity") or "").strip().casefold()
    if identity:
        candidates = [o for o in outputs if o["dev"] == dev and identity in o["description"].casefold()]
    else:
        candidates = [o for o in outputs if o["dev"] == dev and want in (o["id"], o["number"])]
        # Legacy generic USB card IDs can swap after hotplug. Only an unambiguous
        # playback-capable member of that same family is eligible as a fallback.
        if not candidates and want:
            base = re.sub(r"_\d+$", "", want)
            candidates = [o for o in outputs if o["dev"] == dev and "usb" in o["description"].casefold()
                          and re.sub(r"_\d+$", "", o["id"]) == base]
    if len(candidates) != 1:
        return {**unavailable, "reason": "检测到多个匹配音箱，请明确选择输出设备"} if candidates else unavailable
    chosen = candidates[0]
    return {"available": True, "device": "plughw:CARD=%s,DEV=%s" % (chosen["id"], chosen["dev"]),
            "card": chosen["id"], "reason": None}

"""Fixed spoken feedback cached with the exact voice configuration."""
import hashlib
import json
# 将常用语音提示映射到预制音频文件，让唤醒反馈等短句能直接播放。
def prompt_path(root, config, text):  # 按提示文本和配置查找允许使用的音频资源，供树莓派播报逻辑复用。
    if text not in ("我在", "再见"):
        return None
    cfg = config.get("speech", {})
    signature = {k: cfg.get(k) for k in ("engine", "voice", "rate", "pitch", "filter", "sample_rate", "channels")}
    key = hashlib.sha256(json.dumps([1, text, signature], ensure_ascii=False, sort_keys=True).encode()).hexdigest()[:24]
    return root / "assets" / "voice" / (key + ".wav")

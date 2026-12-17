"""Second-pass recognizer: sherpa-onnx Paraformer.

Vosk 负责流式唤醒词（它必须边听边出字），Paraformer 只重听已经缓存的这一句，
用来把"小金/和水/李三林"这类同音错字纠正过来。模型不在就自动退回 Vosk。
"""
from pathlib import Path
# 封装树莓派端的 Paraformer 模型，把 PCM 录音转换为文本。

class Paraformer:
    def __init__(self, model_dir, threads=2):  # 从配置目录载入模型和词表，限制推理线程数量，供语音会话复用。
        import sherpa_onnx

        folder = Path(model_dir)
        model = folder / "model.int8.onnx"
        if not model.exists():
            model = folder / "model.onnx"
        tokens = folder / "tokens.txt"
        if not model.exists() or not tokens.exists():
            raise ValueError("paraformer model missing")
        self.recognizer = sherpa_onnx.OfflineRecognizer.from_paraformer(
            paraformer=str(model), tokens=str(tokens),
            num_threads=int(threads), sample_rate=16000,
            feature_dim=80, decoding_method="greedy_search")
    # 把 16 位采样转换成模型输入，再运行一次识别并返回转写。
    def text(self, pcm, sample_rate=16000):
        if not pcm:
            return ""
        import numpy

        samples = numpy.frombuffer(pcm[:len(pcm) - (len(pcm) % 2)], dtype=numpy.int16)
        if samples.size < sample_rate // 5:
            return ""
        stream = self.recognizer.create_stream()
        stream.accept_waveform(sample_rate, samples.astype(numpy.float32) / 32768.0)
        self.recognizer.decode_stream(stream)
        return (stream.result.text or "").strip()

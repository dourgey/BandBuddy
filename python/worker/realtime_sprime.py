"""Stateful S′ v2 inference. Only load the adapter shipped with the audio host."""
import ctypes as ct
import hashlib
from pathlib import Path
import sys

import numpy as np

from realtime_model import RATE

CHECKSUM = "ab8ad67d615a227551bb202962c43492ee6d13bfdc5bd74a96668c53a79e4638"
FILENAME = "sprime_v2_f16.gguf"
LIBRARY = "bandbuddy-sprime.dll" if sys.platform == "win32" else "libbandbuddy-sprime.dylib"
# Step and maximum device latency in milliseconds. Lookahead lives in the DSP.
LIMITS = {"lowLatency": (80, 300), "balanced": (80, 400), "smooth": (160, 500), "buffered": (240, 850)}


class StreamingSeparator:
    future = 0

    def __init__(self, model_root, device, profile, audio_library):
        self.hop = LIMITS[profile][0] * RATE // 1000
        self.profile = profile
        file = Path(model_root) / "subroformer" / FILENAME
        if not file.is_file():
            raise FileNotFoundError(f"缺少 S′ v2 权重，请重试或导入 {FILENAME}")
        with file.open("rb") as source:
            if hashlib.file_digest(source, "sha256").hexdigest() != CHECKSUM:
                raise ValueError("S′ v2 权重校验失败，请重试或导入匹配的 FP16 文件")
        try:
            self.lib = ct.CDLL(str(Path(audio_library).resolve().with_name(LIBRARY)))
        except OSError as error:
            raise RuntimeError("无法加载 S′ v2 原生组件，请检查安装和显卡驱动，或选择 Base") from error
        handle, text = ct.c_void_p, ct.c_char_p
        errors = [text, ct.c_size_t]
        audio = np.ctypeslib.ndpointer(dtype=np.float32, ndim=2, flags="C_CONTIGUOUS")
        self.lib.bb_sprime_open.argtypes = [ct.POINTER(handle), text, ct.c_int, text, *errors]
        self.lib.bb_sprime_reset.argtypes = [handle, *errors]
        self.lib.bb_sprime_step.argtypes = [handle, audio, audio, ct.c_int, *errors]
        self.lib.bb_sprime_close.argtypes = [handle]
        self.lib.bb_sprime_close.restype = None
        self.stream = handle()
        self.error = ct.create_string_buffer(1024)
        self.output = np.empty((self.hop, 8), np.float32)
        self._call(self.lib.bb_sprime_open, ct.byref(self.stream), str(file).encode("utf-8"),
                   LIMITS[profile][0] // 40, device.encode("ascii"))

    def _call(self, method, *args):
        count = method(*args, self.error, len(self.error))
        if count < 0:
            detail = self.error.value.decode("utf-8", errors="replace")
            raise RuntimeError(f"S′ v2 推理失败，请检查计算后端或改用 Base。{detail}")
        return count

    def reset(self):
        self._call(self.lib.bb_sprime_reset, self.stream)

    def step(self, data):
        if data.shape != (self.hop, 2) or not self.stream:
            raise ValueError("S′ v2 输入帧数或会话状态异常")
        count = self._call(self.lib.bb_sprime_step, self.stream, np.ascontiguousarray(data, np.float32),
                           self.output, self.hop)
        if count > self.hop or not np.isfinite(self.output[:count]).all():
            raise ValueError("S′ v2 输出无效，请切换计算后端后重试")
        return self.output[:count].copy()

    def close(self):
        if self.stream:
            self.lib.bb_sprime_close(self.stream)
            self.stream = ct.c_void_p()

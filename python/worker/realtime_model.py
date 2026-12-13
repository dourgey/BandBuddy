"""Four-source SubRoFormer adapter. Model channel order follows the released config."""
from contextlib import nullcontext
import hashlib
from pathlib import Path

import numpy as np

RATE = 48000
STEMS = ("vocals", "bass", "drums", "other")
CHECKSUM = "c0ac06e4a16ce7e765ea6622b7d58bfa58957a03cab0fc42b15387a399c6c177"
# History, emitted centre, lookahead, admission limit in milliseconds.
PROFILES = {
    "lowLatency": (420, 60, 20, 300),
    "smooth": (500, 320, 180, 1000),
    "buffered": (750, 500, 750, 2000),
}


class Separator:
    def __init__(self, model_root, device, profile):
        import torch
        import yaml
        from safetensors.torch import load_file
        from subroformer.model import SBRoformer

        checkpoint = Path(model_root) / "subroformer/perceptual-fp16.safetensors"
        with checkpoint.open("rb") as source:
            if hashlib.file_digest(source, "sha256").hexdigest() != CHECKSUM:
                raise ValueError("SubRoFormer 权重校验失败，请重新开始分轨以修复")
        config_path = Path(__file__).parent / "subroformer/configs/sbroformer_base_4stem_silu.yaml"
        config = yaml.safe_load(config_path.read_text(encoding="utf-8"))
        if tuple(config["training"]["instruments"]) != STEMS or config["audio"]["sample_rate"] != RATE:
            raise ValueError("SubRoFormer 模型配置不匹配")
        kwargs = config["model"]
        kwargs.pop("name")
        torch.set_num_threads(4)
        self.model = SBRoformer(**kwargs)
        self.model.load_state_dict(load_file(str(checkpoint)), strict=True)
        self.model.eval().to(device)
        self.torch, self.device = torch, device
        self.amp_dtype = None
        if device == "cuda":
            self.amp_dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
        elif device == "mps":
            self.amp_dtype = torch.float16
        self.reset(profile)

    def reset(self, profile):
        self.past, self.hop, self.future = [int(n * RATE / 1000) for n in PROFILES[profile][:3]]
        self.window = np.zeros((self.past + self.hop + self.future, 2), np.float32)
        self.fade = np.linspace(0, 1, RATE // 100, dtype=np.float32)[:, None]
        self.previous = None

    def estimate(self, audio):
        torch = self.torch
        x = torch.from_numpy(audio.T.copy()).to(self.device)[None]
        precision = torch.autocast(self.device, dtype=self.amp_dtype) if self.amp_dtype else nullcontext()
        with torch.inference_mode(), precision:
            result = self.model(x)
        stems = result[0].float().cpu().numpy().transpose(2, 0, 1).reshape(len(audio), 8)
        if not np.isfinite(stems).all():
            raise ValueError("SubRoFormer 输出无效，请切换计算后端后重试")
        return stems

    def step(self, data):
        self.window[:-self.hop] = self.window[self.hop:]
        self.window[-self.hop:] = data
        block = self.estimate(self.window)[self.past:self.past + self.hop + len(self.fade)].copy()
        if self.previous is not None:
            block[:len(self.fade)] = self.previous * (1 - self.fade) + block[:len(self.fade)] * self.fade
        self.previous = block[self.hop:].copy()
        return block[:self.hop]

"""HTDemucs six-source adapter for the same native mixer as SubRoFormer."""
import os
from pathlib import Path
import sys

RATE = 44100
STEMS = ("vocals", "bass", "drums", "other", "guitar", "piano")
PROFILES = {"smooth": (1200, 120, 100, 1000), "lowLatency": (420, 60, 20, 300)}


def capture_block(torch, block, inputs, stream):
    """Capture one fixed-shape Demucs layer. Integer lengths and None stay constant."""
    graph = torch.cuda.CUDAGraph()
    with torch.cuda.graph(graph, stream=stream):
        output = block(*inputs)
    buffers = [(i, value) for i, value in enumerate(inputs) if torch.is_tensor(value)]

    def replay(*args):
        for index, buffer in buffers:
            buffer.copy_(args[index])
        graph.replay()
        return output

    return replay


class DemucsSeparator:
    def __init__(self, model_root, device, profile):
        import numpy as np
        import torch
        from demucs.pretrained import get_model
        from worker import verified_bundle
        self.torch = torch
        torch.set_num_threads(min(4, max(1, os.cpu_count() or 1)))
        self.model = get_model("htdemucs_6s", repo=verified_bundle(Path(model_root), ("six_stem",)))
        if hasattr(self.model, "models"):
            self.model = self.model.models[0]
        self.model = self.model.eval().to(device)
        self.model.use_train_segment = False
        self.device = device
        p, h, r, _ = PROFILES[profile]
        self.past, self.hop, self.future = [round(n * RATE / 1000) for n in (p, h, r)]
        self.window = np.zeros((self.past + self.hop + self.future, 2), np.float32)
        self.fade = np.linspace(0, 1, RATE // 100, dtype=np.float32)[:, None]
        self.previous = None
        self.indices = [self.model.sources.index(name) for name in STEMS]

    def prepare_cuda(self):
        # Keep STFT, positional embeddings and iSTFT outside capture: they can
        # synchronize with the host. Only replace the fixed-shape neural blocks
        # of this worker's own model, after warming them on a side stream.
        torch = self.torch
        model = self.model
        inputs = {}
        original = {}

        def remember(block, args):
            inputs[block] = tuple(x.clone() if torch.is_tensor(x) else x for x in args)

        try:
            blocks = [*model.encoder, *model.tencoder, *model.decoder, *model.tdecoder,
                      *model.crosstransformer.layers, *model.crosstransformer.layers_t]
            stream = torch.cuda.Stream()
            stream.wait_stream(torch.cuda.current_stream())
            with torch.cuda.stream(stream), torch.inference_mode():
                shape = (1, 2, len(self.window))
                example = torch.zeros(shape, device=self.device)
                for _ in range(2):
                    model(example)
                hooks = [block.register_forward_pre_hook(remember) for block in blocks]
                try:
                    model(example)
                finally:
                    for hook in hooks:
                        hook.remove()
                probe = torch.randn(shape, device=self.device)
                expected = model(probe)
                for block in blocks:
                    original[block] = block.forward
                    block.forward = capture_block(torch, block, inputs[block], stream)
                # Validate with a different input so stale buffers cannot pass.
                if not torch.allclose(model(probe), expected, rtol=1e-5, atol=1e-6):
                    raise RuntimeError("CUDA replay output mismatch")
            torch.cuda.current_stream().wait_stream(stream)
            return True
        except (RuntimeError, ValueError, TypeError, AttributeError, KeyError) as error:
            for block, forward in original.items():
                block.forward = forward
            print(f"CUDA graph unavailable, using eager inference: {error}", file=sys.stderr)
            return False

    def estimate(self, end):
        torch = self.torch
        with torch.inference_mode():
            x = torch.from_numpy(self.window.T.copy()).to(self.device)
            ref = x.mean(0)
            mean, std = ref.mean(), ref.std().clamp_min(1e-5)
            result = self.model(((x - mean) / std)[None])
            return (result[0, :, :, self.past:end] * std + mean).cpu().numpy().transpose(0, 2, 1)


    def step(self, data):
        import numpy as np
        self.window[:-self.hop] = self.window[self.hop:]
        self.window[-self.hop:] = data
        end = self.past + self.hop + len(self.fade)
        stems = self.estimate(end)[self.indices]
        block = stems.transpose(1, 0, 2).reshape(len(stems[0]), len(STEMS) * 2)
        if not np.isfinite(block).all():
            raise ValueError("Demucs 输出无效，请切换计算后端后重试")
        if self.previous is not None:
            block[:len(self.fade)] = self.previous * (1 - self.fade) + block[:len(self.fade)] * self.fade
        self.previous = block[self.hop:].copy()
        return block[:self.hop]

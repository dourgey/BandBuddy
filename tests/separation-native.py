"""Windows CPU runner checks. Default tests use only zero-valued input.

--reference explicitly opts into the project's single hash-pinned local
MUSDB fixture. All WAVs are temporary. No audio playback or model downloads.
"""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import random
import struct
import subprocess
import sys
import tempfile
from time import monotonic
from unittest.mock import patch

sys.dont_write_bytecode = True
os.environ.update(CUDA_VISIBLE_DEVICES="-1", OMP_NUM_THREADS="2", OMP_THREAD_LIMIT="2",
                  OPENBLAS_NUM_THREADS="2", MKL_NUM_THREADS="2", NUMEXPR_MAX_THREADS="2")
ROOT = Path(__file__).resolve().parents[1]
BIN = ROOT / "resources/separation/win32-x64"
EXE = BIN / "bandbuddy-separate.exe"
GRAPH = BIN / "htdemucs_6s.onnx"
NAMES = ["vocals", "drums", "bass", "guitar", "piano", "other"]
CASE = "67a7f1353855648eae07"
CHECKSUM = "3d636777d99e5e741c925e48f25a7b19a972d94e5d3bff4753f1f271e7b4aa80"


def sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def execute(wav, output, offset, expect_success=True, model=GRAPH):
    command = [str(EXE), "--input", str(wav), "--model", str(model), "--output", str(output)]
    if offset is not None:
        command.extend(["--shift-offset", str(offset)])
    t = monotonic()
    run = subprocess.run(command, capture_output=True, timeout=300)
    elapsed = monotonic() - t
    events = [json.loads(row) for row in run.stdout.splitlines()]
    if not expect_success:
        assert run.returncode != 0 and run.stderr and not any("frames" in row for row in events)
        return
    if run.returncode != 0:
        raise RuntimeError(run.stderr.decode("utf-8", errors="replace"))
    values = [event["progress"] for event in events[:-1]]
    assert values == sorted(values) and values[0] == 0 and values[-1] == 1
    summary = events[-1]
    assert sorted(summary["peaks"]) == sorted(NAMES)
    assert sorted(p.name for p in output.iterdir()) == sorted(k+".wav" for k in NAMES)
    summary.update(seconds_including_startup=elapsed, progress=values)
    return summary


def wave_header(size, codec=3, rf64=False):
    fmt = struct.pack("<4sIHHIIHH", b"fmt ", 16, codec, 2, 44100, 352800, 8, 32)
    if codec == 0xfffe:
        fmt = fmt[:4]+struct.pack("<I",40)+fmt[8:]+struct.pack("<HHI",22,32,3)
        fmt += bytes.fromhex("0300000000001000800000aa00389b71")
    if rf64:
        head = struct.pack("<4sI4s4sIQQQI", b"RF64", 0xffffffff, b"WAVE", b"ds64", 28,
                           size+72, size, size//8, 0)
    else:
        head = struct.pack("<4sI4s", b"RIFF", size+12+len(fmt), b"WAVE")
    return head+fmt+struct.pack("<4sI", b"data", 0xffffffff if rf64 else size)


def smoke(tmp):
    wav = tmp / "静音 校验.wav"
    output = tmp / "输出目录"
    output.mkdir()
    for malformed in (b"broken", wave_header(128), wave_header(16, codec=1)+bytes(16),
                      wave_header(16)+struct.pack("<4f", math.nan,0,0,0)):
        wav.write_bytes(malformed)
        execute(wav,output,None,False)
        assert not list(output.iterdir())
    wav.write_bytes(wave_header(512)+bytes(512))
    execute(wav,output,22051,False)
    execute(wav,output,0,False,model=tmp / "missing.onnx")
    sentinel = output / "vocals.wav"
    sentinel.write_bytes(b"keep")
    execute(wav,output,None,False)
    assert sentinel.read_bytes() == b"keep"
    # Exercise standard float WAV and RF64 parsing with short inputs.
    for label, codec, rf in (("RIFF",3,False),("EXTENSIBLE",0xfffe,False),("RF64",3,True)):
        wav.write_bytes(wave_header(512,codec=codec,rf64=rf)+bytes(512))
        folder = tmp / label
        summary = execute(wav,folder,22050 if rf else None)
        assert summary["frames"] == 64
        for name in NAMES:
            raw = (folder/(name+".wav")).read_bytes()
            assert raw[:4] == b"RIFF" and raw[8:12] == b"WAVE"
            assert struct.unpack_from("<HHI",raw,20) == (3,2,44100)
            assert raw[48:52] == b"data" and raw[56:] == bytes(512)
            assert summary["peaks"][name] == 0
    return {"invalid_input_checks":7,"silence_formats":["RIFF","EXTENSIBLE","RF64"],"status":"passed"}


def reference(tmp):
    import numpy as np
    import soundfile as sf
    import torch
    torch.set_num_threads(2)
    torch.set_num_interop_threads(1)
    sys.path.insert(0,str(ROOT / "python/worker"))
    from worker import make_separator
    mixture = Path.home() / "BandBuddy-distillation/benchmarks/musdb18-7s-decoded/test" / CASE / "mixture.flac"
    assert sha(mixture) == CHECKSUM
    wav = tmp / "测试片段.wav"
    subprocess.run([str(ROOT / "resources/bin/ffmpeg.exe"), "-nostdin", "-v", "error",
                    "-threads", "2", "-i", str(mixture), "-map_metadata","-1",
                    "-ac", "2", "-ar", "44100", "-c:a", "pcm_f32le", "-threads", "2", str(wav)], check=True)
    with wav.open("rb") as stream:
        header=stream.read(128)
        format_tag=struct.unpack_from("<H",header,header.index(b"fmt ")+8)[0]
        assert format_tag in (3,0xfffe)
    original, rate = sf.read(wav,dtype="float32",always_2d=True)
    offset = random.Random(20261223).randint(0,22050)
    folder = tmp / "分离结果"
    report = execute(wav,folder,offset)
    assert report["frames"] == len(original) and rate == 44100
    print("Native", report, flush=True)
    sep = make_separator(Path(os.environ["LOCALAPPDATA"]) / "BandBuddy/envs/models", "cpu")
    t = monotonic()
    with torch.no_grad(), patch("demucs.apply.random.randint",return_value=offset) as select:
        _, tracks = sep.separate_tensor(torch.from_numpy(original.T.copy()),sr=rate)
        select.assert_called_once_with(0,22050)
    report.update(reference_seconds_excluding_startup=monotonic()-t,reference_torch=str(torch.__version__),
                  case_id=CASE, shift_offset=offset, input_format_tag=format_tag, precision={})
    sq_error = sq_signal = 0.0
    for name in NAMES:
        path = folder/(name+".wav")
        assert sf.info(path).subtype == "FLOAT"
        audio,sr = sf.read(path,dtype="float32",always_2d=True)
        assert sr == rate and audio.shape == original.shape and np.isfinite(audio).all()
        assert np.float32(report["peaks"][name]) == np.max(np.abs(audio))
        ref = tracks[name].numpy().T.astype(np.float64)
        error = audio - ref
        signal, residual = np.sum(ref**2), np.sum(error**2)
        sq_error += residual
        sq_signal += signal
        report["precision"][name] = dict(max_abs=float(np.max(np.abs(error))),
            rmse=float(np.sqrt(residual/ref.size)), agreement_db=float(10*np.log10(signal/residual)),
            allclose=bool(np.allclose(audio,ref,atol=1e-4,rtol=1e-4)))
    report.update(rmse=float(np.sqrt(sq_error / (len(NAMES)*original.size))),
                  max_abs=max(row["max_abs"] for row in report["precision"].values()),
                  agreement_db=float(10*np.log10(sq_signal/sq_error)))
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--reference",action="store_true")
    parser.add_argument("--report",type=Path)
    args = parser.parse_args()
    runtime = json.loads(subprocess.check_output([str(EXE),"--version"]))
    assert runtime["device"] == "cpu" and runtime["threads"] == 2
    info = {"runtime":runtime, "model_sha256":sha(GRAPH),"executable_sha256":sha(EXE)}
    with tempfile.TemporaryDirectory(prefix="BandBuddy 六轨测试 ") as directory:
        info["results"] = (reference if args.reference else smoke)(Path(directory))
    text = json.dumps(info,indent=2)
    print(text)
    if args.report:
        args.report.write_text(text,encoding="utf-8")
    if args.reference:
        assert all(item["allclose"] for item in info["results"]["precision"].values())


if __name__ == "__main__":
    main()

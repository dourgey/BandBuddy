# BandBuddy 离线六轨分离程序

Windows x64 命令行程序。运行时使用 C++、ONNX Runtime CPU 和本项目实现的 4096 点 FFT。程序只读写本地文件，不调用声卡、Python、PyTorch、CUDA 或模型下载服务。每次运行只创建一个模型会话，CPU 算子使用两个线程。

GitHub 的 Windows x64 公开包包含原生引擎，不含 `htdemucs_6s.onnx`。支持按需下载的桌面版本在分轨任务首次需要「兼容六轨」时，依次检查引擎目录和用户模型目录里的本地文件。若没有校验通过的模型，桌面应用会从 ModelScope 下载约 109 MiB 的文件，按下表校验大小和 SHA-256。启动应用和检查原生引擎都不会触发模型下载。

下载后的文件位于用户模型目录下的 `onnx/htdemucs_6s.onnx`，后续可离线使用。离线电脑也可以将已授权且校验一致的文件预先放到这个位置。默认路径为 `%LOCALAPPDATA%\BandBuddy\envs\models\onnx\htdemucs_6s.onnx`，自定义模型目录时以应用设置为准。

客户端锁定 [ModelScope 版本 5d9e7ff](https://modelscope.cn/models/Zzzzzzorz/BandBuddy-Models/files?Revision=5d9e7ff5e6e78aa7afc47b5c1aa088ac4414b3ea)，并在启动原生分轨进程前校验文件。模型下载中断后可重试，校验失败的文件不会交给推理引擎。

[上游维护者说明](https://github.com/facebookresearch/demucs/issues/327#issuecomment-1134828611)预训练权重只供研究使用。使用模型前请确认授权范围。

## 构建

在仓库根目录用 PowerShell 执行。需要 x64 Node.js、Visual Studio Build Tools 的 MSVC x64 工具和 Windows SDK、CMake 3.23 或更高版本、系统 curl。此次验证环境为 Node.js 24.19.0、Visual Studio 2026 Build Tools、MSVC 19.51.36256、Windows SDK 10.0.26100.0、CMake 4.3.1。

只构建引擎时不需要模型。构建脚本会检查已有的本地权重，不会联网获取权重。

```powershell
node scripts/build-separation.mjs
```

若本地离线构建需要预置模型，可用 `--model` 指定已授权的 ONNX 文件。脚本校验后将其放到 `resources/separation/win32-x64/htdemucs_6s.onnx`。指定的文件缺失、大小或摘要不匹配都会中止构建。

```powershell
node scripts/build-separation.mjs --model .\htdemucs_6s.onnx
```

运行 `node scripts/verify-resources.mjs` 时，设置 `BANDBUDDY_REQUIRE_NATIVE_SIX=1` 可强制检查引擎和相关文件，即使引擎目录完全缺失也会报错。设置 `BANDBUDDY_REQUIRE_NATIVE_SIX_MODEL=1` 可在构建和资源检查时额外要求本地权重。已有权重始终要通过校验。GitHub 打包配置 `electron-builder.github.cjs` 会排除公开包内的模型，不影响本地文件。

| 输入 | SHA-256 |
| --- | --- |
| 桌面七秒版 ONNX，114,628,114 字节 | `23b8998567e2db1757c2ffe2956aaefbbdb9209e13112c2831c740aaeecf24fc` |
| [微软 ONNX Runtime 1.28.0 Windows x64 CPU 压缩包](https://github.com/microsoft/onnxruntime/releases/download/v1.28.0/onnxruntime-win-x64-1.28.0.zip) | `abef733dacbe2f571547a7150b479b5cb9cc0df22f96c24983a42cadb1b4f8bc` |
| `onnxruntime.dll` | `18370c375f07357fa5874344a9d9ac17e6b6fe1eb18b1dd209d79483b4470257` |
| `onnxruntime_providers_shared.dll` | `599629fa643707defe9156140ae5edd73531f221aa97b7585b1c9bb0a93586f8` |

默认缓存位于 `native/separation/build/win32-x64/`。首次运行会下载锁定版本的运行库并校验压缩包和两个 DLL。若已有官方压缩包，可在上述命令前指定以下环境变量，离线构建。

```powershell
$env:BANDBUDDY_ORT_ARCHIVE = 'D:\cache\onnxruntime-win-x64-1.28.0.zip'
```

构建脚本通过 vswhere 选择本机的 MSVC 和可再发行文件，可用 `CMAKE_EXECUTABLE` 指定 CMake。构建完成后 `resources/separation/win32-x64/` 包含可执行文件、两个 ORT DLL、四个 VC++ 运行库 DLL、许可证和第三方声明，模型为可选文件。工具链版本会影响可执行文件的字节内容。

## 运行接口

命令行程序的 `--version` 自检无需模型。直接运行分轨时，`--model` 须指向可读取的本地 ONNX 文件。输入为 44,100 Hz 双声道、交错 float32 小端 WAV，支持 IEEE_FLOAT、WAVE_FORMAT_EXTENSIBLE IEEE float 及带 ds64 的 RF64。输出目录可以不存在或为空。程序拒绝覆盖非空目录。

```powershell
$bin = 'resources\separation\win32-x64'
& "$bin\bandbuddy-separate.exe" --version
& "$bin\bandbuddy-separate.exe" --model "$bin\htdemucs_6s.onnx" --input .\input.wav --output .\stems
```

成功后得到 `vocals.wav`、`drums.wav`、`bass.wav`、`guitar.wav`、`piano.wav`、`other.wav`，保持输入采样率、声道数和帧数。样本不削波，后续编码可使用各轨绝对峰值决定增益。标准输出每行一个 JSON 对象，最后一行只在成功生成并核对六个文件后写出。示例为短静音输入。

```jsonl
{"progress":0}
{"progress":0.02}
{"progress":0.05}
{"progress":0.99}
{"progress":1}
{"frames":64,"peaks":{"drums":0,"bass":0,"other":0,"vocals":0,"guitar":0,"piano":0}}
```

失败时退出码非零，错误写入 stderr。未完成的输出使用 `.part` 后缀。程序正常抛错会清除本次创建的文件，调用方强制结束进程后仍需清理专用临时目录。输入和输出不应指向用户已有的录音目录。

模型为 Demucs 4.1.0 `htdemucs_6s` 的双分支神经网络，导出时将 STFT 与 iSTFT 移至图外。桌面输入窗长 308,700 帧，模型内部按训练窗右补零至 343,980 帧。频域输入为 `[1,4,2048,336]`，时域输入为 `[1,2,308700]`。第一遍扫描整首歌曲的单声道均值和样本标准差，第二遍按 25% 重叠、三角权重和一次随机位移逐窗处理。只保存当前窗口和重叠区缓冲，内存占用不随歌曲时长线性增长。要复核结果，可指定 `--shift-offset 21878`，有效范围为 0 到 22050。默认随机位移会使不同运行的输出有差别。

## 验证

以下回归测试需要在引擎目录预置已校验的 `htdemucs_6s.onnx`。默认回归仅使用全零输入。它检查三种 WAV 头、中文路径、进度与峰值、损坏数据、非有限值、非法偏移、模型缺失和非空目录保护。

```powershell
python -B tests/separation-native.py
```

可选数值对照只接受项目已获准用于本地测试的 MUSDB18 七秒样本 `67a7f1353855648eae07`，读取前验证 SHA-256。需要现有桌面 Python 环境、原模型及项目 FFmpeg。测试只使用临时文件，退出后清除 WAV，不播放或分发测试音频。

```powershell
$py = "$env:LOCALAPPDATA\BandBuddy\envs\env\Scripts\python.exe"
& $py -B tests/separation-native.py --reference --report "$env:TEMP\bandbuddy-native-reference.json"
```

本机以 PyTorch 2.11.0、Demucs 4.1.0 的桌面分离器为对照，两个程序均在 CPU 上使用两个线程。300,032 帧的六路输出全部通过绝对及相对容差 `1e-4` 检查，峰值与文件一致。最大绝对误差 `2.344e-5`，均方根误差 `1.703e-6`。这项测试仅说明一个短片段与原实现的数值一致性，不能推断分离质量或整曲吞吐。

## 依赖和授权

- 本项目实现的 FFT 不依赖外部 FFT 库。ONNX Runtime CPU 使用 MIT 许可，随程序保留运行库发行包的 `onnxruntime-LICENSE`、`onnxruntime-ThirdPartyNotices.txt` 和 `onnxruntime-Privacy.md`。[ONNX Runtime 上游许可](https://github.com/microsoft/onnxruntime/blob/v1.28.0/LICENSE)
- Demucs 代码使用 MIT 许可，随程序保留 `Demucs-LICENSE.txt`。模型由现有 `htdemucs_6s` 权重转换而来，交付模型前应核对权重的来源和相应使用、再分发授权。文件摘要只验证版本及完整性。[Demucs 上游许可](https://github.com/facebookresearch/demucs/blob/main/LICENSE)
- `msvcp140.dll`、`msvcp140_1.dll`、`vcruntime140.dll`、`vcruntime140_1.dll` 来自构建工具的 `VC/Redist/MSVC` 目录。发布者须具有适用的 Visual Studio 或 Build Tools 许可，并按微软条款分发未修改的可再发行组件。[Visual Studio 2026 可再发行文件清单](https://learn.microsoft.com/en-us/visualstudio/releases/2026/redistribution)

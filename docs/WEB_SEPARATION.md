# 网页分离

从官网的「工具箱」进入[音轨分离](https://tool.bandbuddy.cn/separate/)。选择或拖入音频，点「开始分离」，即可在原曲、人声、鼓、贝斯和其他乐器间切换试听。各轨共用播放位置。WAV 按钮逐轨导出 48 kHz、双声道、16 位 PCM。六秒示例来自官网原创吉他、鼓和贝斯的混音，没有人声，运行同一套分离流程。

## 本地运行

从仓库根目录启动静态文件服务。默认从魔搭获取模型，可以直接运行。

```powershell
python -m http.server 8766 --bind 127.0.0.1 --directory site
```

用启用图形加速的桌面版 Chrome 或 Edge 打开 [本地页面](http://127.0.0.1:8766/separate/)。部署到其他机器时使用 HTTPS。直接双击 HTML 或通过普通 HTTP 局域网地址打开会受到浏览器安全上下文限制。分离需要 WebGPU 硬件适配器，不支持时会提示。无需安装推理服务、Python 运行环境或浏览器插件到使用者的设备。

## 模型来源与备用文件

网页优先读取已校验的浏览器缓存。未命中时从 [ModelScope 镜像](https://modelscope.cn/models/Zzzzzzorz/BandBuddy-Models/files) 的固定标签 `srf-v1.0` 匿名下载 [FP16 权重](https://modelscope.cn/models/Zzzzzzorz/BandBuddy-Models/resolve/srf-v1.0/subroformer_base_4stem_1400000_ema_perceptual_finetuned_200000_fp16.safetensors)。模型仓库还提供 `sbroformer_base_4stem_silu.yaml`、`SUBROFORMER.md` 和上游许可。配置已写入网页推理代码，使用时只下载一个权重文件。请求不携带账号凭据或来源页地址。网络失败、连续 20 秒未收到数据或校验失败时，尝试同源的 `./models/perceptual-fp16.safetensors`。

运行 `node scripts/prepare-web-separation.mjs` 可准备同源备用文件。脚本依次检查站点内已准备的模型、Windows 桌面版的默认模型目录，找不到时从上述魔搭版本下载，再失败时尝试固定的 [Hugging Face 版本](https://huggingface.co/archimickey/SubRoformer/tree/391ad82f0db325724fcefd40850d51ae27a9c115/checkpoints)。也可把本机权重路径作为第一个参数传入。权重路径 `site/separate/models/perceptual-fp16.safetensors` 被 Git 忽略。只在 `site/separate/` 下放置公开的网页资源和该模型。

用 `python scripts/package-web-separation.py` 在 `output/` 生成独立的 `BandBuddy-Web.zip`。这个小包不含备用权重，若魔搭不可用，可从「使用帮助」里的「离线缓存」手动导入。准备过备用文件后，加 `--bundled` 生成 `BandBuddy-Web-Offline.zip`，内含模型且不请求魔搭。解压后在包含 `index.html` 的目录启动静态服务。部署时若设有内容安全策略，允许分离线程从 `https://modelscope.cn` 和 `https://*.modelscope.cn` 获取权重，参见 [Nginx 模板](../deploy/website/tool.bandbuddy.cn.conf)。

## 计算与缓存

- 权重采用 [SubRoFormer Base 感知微调版](https://github.com/ArchiMickey/SubRoformer/blob/main/docs/checkpoints.md)，FP16 存储，SiLU 配置。大小 207,349,784 字节，SHA-256 为 `c0ac06e4a16ce7e765ea6622b7d58bfa58957a03cab0fc42b15387a399c6c177`。
- 首次分离时自动获取权重。也可以在「使用帮助」里的「离线缓存」预下载或导入本机权重。每次使用都校验 SHA-256，错误的导入不会覆盖已有缓存。不同来源的同一权重共用一份缓存。「清除缓存」只删除权重的 Cache Storage。
- `offline.js` 的作用域限于网页分离目录。它缓存页面、运行代码、图标和示例，模型单独按哈希缓存。修改离线资源后要更新 `offline.js` 的缓存版本。浏览器完成离线资源缓存并存好模型后，可用原地址断网刷新。浏览器、用户配置、域名和端口变化会影响缓存复用。清理站点数据或空间不足时可能需要重新加载。
- 浏览器解码音频并重采样到 48 kHz。单声道复制到左右声道，多声道混到立体声。`worker.js` 在专用线程运行子带滤波、STFT、WebGPU 神经网络和波形还原。网络使用 FP32 运算，输出顺序为人声、贝斯、鼓、其他。2 秒窗口以 1 秒步进，使用周期 Hamming 窗归一化重叠相加，末尾补零后截回原始长度。
- 原曲与分轨不上传，不写入网页离线缓存。请在换歌或关闭页面前下载所需的 WAV。导出超出满幅的样本会限幅。分离可能有串音，长音频会占用更多内存。桌面版实时分轨不依赖这些网页文件。

## 验证

运行浏览器测试需要 Python 3.11 以上、Python Playwright、本机 Chrome 或 Edge 及已准备的静态模型。测试启动临时本机静态服务，使用全新的浏览器上下文，检查缓存、离线刷新、取消、重新分离、试听、跳转、四轨 WAV 和请求范围。默认模拟魔搭文件不完整并检查同源回退。加 `--modelscope` 会实际下载一次约 198 MiB 的权重，并要求全程不读取同源权重。

```powershell
node scripts/prepare-web-separation.mjs
python scripts/test-web-separation.py --channel chrome --modelscope
python scripts/test-web-separation.py --channel msedge
python scripts/test-web-separation.py --channel chrome --live --modelscope
```

模型和 DSP 的来源见[项目内来源说明](../python/worker/subroformer/PROVENANCE.md)，网页附带[上游许可](../site/separate/license.txt)。

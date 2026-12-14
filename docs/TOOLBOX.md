# BandBuddy 工具箱

官网的桌面导航和手机菜单提供「工具箱」入口。工具箱提供音轨分离、节拍器和乐器可视化。工具说明在各工具的使用帮助中。[打开工具箱](https://bandbuddy.cn/tool)

## 目录与发布包

- `site/tool/` 是工具箱入口，`site/toolbox/` 存放共享样式和点云插画。工具箱、乐器可视化和官网使用同一个明暗偏好。
- `site/separate/` 在本机执行音频处理。详见[网页分离说明](WEB_SEPARATION.md)。如修改已缓存文件，包括共享的 `toolbox/common.css`，请同步递增 `site/separate/offline.js` 的缓存版本。
- `site/metronome/` 使用 AudioWorklet 在音频线程逐采样计时，跨块保留小数余量。调整速度时保留当前拍的相对位置。BPM 表示每分钟点击数，6/8 每小节响六下。设置保存在当前浏览器，重新打开时保持停止状态。
- `site/visualize/` 是乐器可视化入口，`site/guitar/` 存放脚本和模型。吉他、贝斯和鼓组支持独奏、合奏、变速循环及跟随播放的双行谱。[工具说明](../scripts/guitar-web/README.md)

在仓库根目录执行以下命令。预览地址为 [localhost 工具箱](http://127.0.0.1:8766/tool/)。

```powershell
python -m http.server 8766 --bind 127.0.0.1 --directory site
```

先用 `python -m pip install Pillow` 安装模型贴图压缩依赖。`python scripts/package-web-separation.py --website` 生成同域部署使用的 `output/BandBuddy-Website.zip`。单独分发工具箱时使用 `--toolbox`，生成可独立解压运行的 `output/BandBuddy-Toolbox.zip`。[官网部署](WEBSITE_DEPLOYMENT.md)

## 线上配置与回退

工具箱于 2026-12-14 并入官网。入口为 `/tool`，乐器可视化为 `/visualize`，音轨分离和节拍器分别为 `/separate/` 和 `/metronome/`。

| 项目 | 路径或版本 |
| --- | --- |
| 官网和工具箱根目录 | `/home/admin/apps/nginx/bandbuddy` |
| 官网和工具箱当前版本 | `releases/20261214T1433Z-visualize-perf-01a27277` |
| 同域迁移完成时的版本 | `releases/20261214T021420Z-same-origin-tools` |
| 迁移前的官网版本 | `releases/20261213T185639Z-toolbox-a9fbcacb967c` |
| 迁移前的独立工具箱版本 | `bandbuddy-tools/releases/20261214T015510Z-toolbox-240528d` |
| 备用权重 | `bandbuddy-tools/static/perceptual-fp16.safetensors`，通过主域名的 `/separate/models/perceptual-fp16.safetensors` 提供 |
| 旧子域跳转 | [tool.bandbuddy.cn.conf](../deploy/website/tool.bandbuddy.cn.conf)，继续使用原证书及 Certbot webroot |

回退同域迁移时，将官网 `current` 指到迁移前的官网版本，并从 `bandbuddy/backups/20261214T021420Z-same-origin-tools/` 恢复官网和旧子域的两份 Nginx 配置。恢复后用 `sudo docker exec nginx nginx -t` 验证，再用 `sudo docker exec nginx nginx -s reload` 重载。

浏览器联网后会注销旧子域的音轨分离 Service Worker，下次打开旧链接时会跳转到主域名。新地址会重新建立离线缓存。CSP 只对分离 Worker 开放 ModelScope 连接。

## 验证

用 Python Playwright 和已安装的 Chrome、Edge 执行。分离测试需要可用的 WebGPU 显卡，线上分离测试将下载约 198 MiB，并在独立浏览器上下文中测试缓存、断网刷新和 WAV 导出。

```powershell
node scripts/prepare-web-separation.mjs
python scripts/test-web-separation.py --live --modelscope
python scripts/test-web-metronome.py --url https://bandbuddy.cn/metronome/ --channel chrome
python scripts/test-web-metronome.py --url https://bandbuddy.cn/metronome/ --channel msedge
python scripts/test-web-visualize.py --url https://bandbuddy.cn/visualize --channel chrome
```

可视化检查需要先打包官网。省略 `--url` 时只校验模型传输体积、几何数据及版本号。提供线上地址后，再用手机视口检查简洁鼓垫、三维鼓组并行加载和回访缓存。

首发验证覆盖两个权威 DNS、两个公共 DNS、HTTPS 及 HTTP 跳转、24 个发布文件逐字节比对、站点备用文件范围请求、主站桌面和手机菜单往返。节拍器以 48 kHz 离线渲染三组 5 秒音频并检查拍点、峰值和重拍，随后测试实时节奏指示、变速、拍号、音色、音量、测速、停止和重新启动。离线渲染结果不代表扬声器或蓝牙设备的硬件延迟。

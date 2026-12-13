# BandBuddy 工具箱

[官网](https://bandbuddy.cn/)的桌面导航和手机菜单提供「工具箱」入口。工具站单独发布在 [tool.bandbuddy.cn](https://tool.bandbuddy.cn/)，首页仅列出[音轨分离](https://tool.bandbuddy.cn/separate/)和[节拍器](https://tool.bandbuddy.cn/metronome/)。用户说明和缓存管理在各工具右上角的使用帮助中。

## 目录与发布包

- `site/toolbox/` 包含入口、共享样式和两幅点云插画组成的 WebP。首页使用背景定位分别展示插画。
- `site/separate/` 在本机执行音频处理。详见[网页分离说明](WEB_SEPARATION.md)。如修改已缓存文件，包括共享的 `toolbox/common.css`，请同步递增 `site/separate/offline.js` 的缓存版本。
- `site/metronome/` 使用 AudioWorklet 在音频线程逐采样计时，跨块保留小数余量。调整速度时保留当前拍的相对位置。BPM 表示每分钟点击数，6/8 每小节响六下。设置保存在当前浏览器，重新打开时保持停止状态。

在仓库根目录执行以下命令。预览地址为 [localhost 工具箱](http://127.0.0.1:8766/toolbox/)。

```powershell
python scripts/package-web-separation.py --toolbox
python -m http.server 8766 --bind 127.0.0.1 --directory site
```

`output/BandBuddy-Toolbox.zip` 仅包含工具站资源。打包时将工具箱入口置于站点根目录，修正两个子页的返回路径。部署到 HTTPS 静态站点。发布新版本时在服务器创建空的版本目录，解压并校验包内资源，再原子替换 `current` 相对符号链接。保留旧目录以便回切。主站维护步骤见[官网部署](WEBSITE_DEPLOYMENT.md)。

## 线上配置与回退

2026-12-13 首次发布，主机 `47.80.22.102`。GoDaddy 添加 A 记录 `tool`，TTL 600 秒。工具站与主站使用独立的 Nginx 配置、证书和版本目录。

| 项目 | 路径或版本 |
| --- | --- |
| 工具站根目录 | `/home/admin/apps/nginx/bandbuddy-tools` |
| 工具站 current | `releases/tools-f7888c951cd7` |
| 工具站配置 | [tool.bandbuddy.cn.conf](../deploy/website/tool.bandbuddy.cn.conf)，服务器上位于 `/home/admin/apps/nginx/conf.d/` |
| 备用权重 | `bandbuddy-tools/static/perceptual-fp16.safetensors`，经 Nginx 单文件映射，不在 ZIP 内 |
| 证书目录 | `/etc/letsencrypt/live/tool.bandbuddy.cn` |
| 变更前的配置及链接记录 | `bandbuddy-tools/backups/tools-f7888c951cd7/` |
| 主站本次版本 | `releases/20261213T092018Z-tools-f7888c951cd7` |
| 主站上一版本 | `releases/20261212T073512Z-stage-8hR3Mj` |

首次上线以前没有工具站版本。若需撤销本次发布，先将主站链接切回上一版本，再用备份的 `previous.conf` 恢复工具子域到主站的临时跳转。配置变更后在宿主机运行 `sudo docker exec nginx nginx -t`，检查通过后用 `sudo docker exec nginx nginx -s reload` 重载。静态文件更新本身无需重载。

工具站使用 Certbot webroot `/home/admin/apps/nginx`。续期由 `certbot.timer` 驱动，复用现有的 [Nginx 续期钩子](../deploy/website/renew-nginx.sh)。通过 `sudo certbot renew --cert-name tool.bandbuddy.cn --dry-run --no-random-sleep-on-renew` 验证。CSP 仅允许音轨分离线程从外部获取权重。

## 验证

用 Python Playwright 和已安装的 Chrome、Edge 执行。分离测试需要可用的 WebGPU 显卡，线上分离测试将下载约 198 MiB，并在独立浏览器上下文中测试缓存、断网刷新和 WAV 导出。

```powershell
node scripts/prepare-web-separation.mjs
python scripts/test-web-separation.py --live --modelscope
python scripts/test-web-metronome.py --url https://tool.bandbuddy.cn/metronome/ --channel chrome
python scripts/test-web-metronome.py --url https://tool.bandbuddy.cn/metronome/ --channel msedge
```

首发验证覆盖两个权威 DNS、两个公共 DNS、HTTPS 及 HTTP 跳转、24 个发布文件逐字节比对、站点备用文件范围请求、主站桌面和手机菜单往返。节拍器以 48 kHz 离线渲染三组 5 秒音频并检查拍点、峰值和重拍，随后测试实时节奏指示、变速、拍号、音色、音量、测速、停止和重新启动。离线渲染结果不代表扬声器或蓝牙设备的硬件延迟。

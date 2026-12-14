# 乐器可视化

[页面](../../site/visualize/index.html) 随工具箱一同部署。演示曲为四轨练习曲 Midnight Drive，含主音吉他、节奏吉他、电贝斯及鼓组。上传的文件留在本机，Web Worker 一次解析并返回吉他和伴奏数据，切换轨道时无需重新读谱。无需配置后端。

## 播放与练习

- 默认试听当前音轨。可以选择吉他、贝斯和鼓组，也可直接打开仅有贝斯或鼓组的谱。「全部音轨」加入其余乐器，切换所选轨道时合奏继续。谱面上行显示当前段落，下行预览下一段，播完自动上移。循环时预览也会回到循环起点。
- 每条吉他轨有独立的 Distortion 设置，0% 为清音。切换吉他轨、播放范围或琴型都保留当前谱的设置。重新导入曲谱或刷新页面后恢复默认值。
- 速度支持 0.25× 至 2× 连续调节。选中滑杆后用方向键按 0.01× 微调，点击倍速数值回到 1×。

## 本地预览

从仓库根目录执行下面的命令，打开 [乐器可视化](http://127.0.0.1:4179/visualize/)。直接双击 HTML 可能会被本地文件的模块和 Worker 限制拦截。

```powershell
python -m http.server 4179 --bind 127.0.0.1 --directory site
```

可选的初始视图参数可组合使用，例如 [Tele 全指板](http://127.0.0.1:4179/visualize/?model=tele&range=neck)。

| 参数 | 值 |
| --- | --- |
| `mode` | 默认「吉他英雄」，`grid` 使用简洁指板 |
| `model` | 示例曲默认为 Goldtop，可指定 `tele`、`prs`、`jem`、`bass`、`drums` |
| `range` | 默认跟随演奏区，`neck` 为全指板，`whole` 为整琴或全鼓组 |
| `label` | 默认级数，`play` 仅标出演奏位置与技巧目标 |

## 构建和验证

网页依赖保存在 [vendor](../../site/guitar/vendor/) 下，并附有各库的许可文件。只有升级依赖或修改打包配置时才需要重新生成它们。以下命令从仓库根目录运行。测试使用仓库的 Vitest。

```powershell
npm --prefix scripts/guitar-web ci
npm --prefix scripts/guitar-web run build
pnpm exec vitest run tests/guitar-score.test.ts tests/guitar-performance.test.ts tests/guitar-player.test.ts
```

详见 [Blender 模型和做旧分布](../guitar-models/README.md)。模型使用毫米坐标。两把琴的上弦枕、琴桥、弦距、品位坐标必须和 `guitar3d.js` 一致。

## 兼容范围

- 读谱使用 alphaTab 导入 GP3、GP4、GP5、GPX 和 GP。旧版 GTP 支持部分 GP1、GP2 文件，仍在实验阶段。单个文件上限为 32 MB。
- 按乐器音色、轨名和弦品数据选择吉他轨。可视化弦号从高音弦 1 开始，谱面品位相对变调夹。
- 吉他使用 Web Audio 拨弦合成。合奏中有其他乐器时，浏览器按需载入站内的 [SONiVOX 音色库](../../site/guitar/vendor/sonivox-LICENSE.txt)，用 General MIDI 音色播放伴奏。合奏采用谱面初始音量和声像，未重现 Guitar Pro 的专有效果器或完整混音自动化。
- 吉他支持 Goldtop、Telecaster（22 品）及 PRS、JEM7VP（24 品）。谱中使用第 23 或 24 品时，默认切到能显示该品位的琴。贝斯保留原谱弦品，缺少指法时按音高估算。Fender Precision Bass 可显示四弦 20 品，其余弦数和超出模型范围的品位使用简洁指板。镜头平移尊重系统的减少动态效果设置。画面中的弦振动频率已降低，音频和指板使用同一条推弦曲线。
- TAMA 鼓组按 GM 打击乐音符生成鼓棒动作、踏板和镲片振动。可切换鼓手视角、全鼓组和简洁鼓垫。鼓谱分六个区域，吊镲和叮叮镲共用一行，高嗵和中嗵共用一行。常规鼓组以外的打击乐保留音色，在模型上用接近的鼓件代示。WebGL 2 不可用时回退为简洁指板或鼓垫。
- 谱面缺少和弦时，按同一时刻发声的音尝试推断，并以 ≈ 标记。CAGED 根据当前把位估算，特殊弦间关系下关闭。
- 「吉他英雄」与简洁指板的全指板视图从空弦或变调夹标到最高品，支持五声音阶、自然音阶、和弦音和 CAGED。选择 CAGED 时突出当前把位，其他把位仍显示五声音阶。整琴视图和「仅演奏」只标当前音。窄屏的立体全指板在弦距不足时显示色点，按住指板左右拖动可放大查看级数、音名或品位。

# 吉他模型

网站直接加载 [lp.glb](../../site/tools/guitar/models/lp.glb) 与 [tele.glb](../../site/tools/guitar/models/tele.glb)。两个文件均内嵌材质和贴图，部署网站无需安装 Blender。

| 模型 | 弦长 | 三角面 | 材质 | 造型 |
| --- | ---: | ---: | ---: | --- |
| LP Goldtop | 628 mm | 51,052 | 19 | 拱形金色面板、玫瑰木指板、梯形镶嵌、双线圈拾音器、半透明琥珀色旋钮 |
| Telecaster | 648 mm | 32,443 | 16 | 奶油糖色琴体、枫木指板、黑色护板、钢制琴桥、三组黄铜弦鞍 |

两把琴都按演奏者视角建模。琴体和琴头的轮廓参考了 [1957 Les Paul Goldtop 复刻款](https://wildwestguitars.com/product/gibson-custom-shop-1957-les-paul-goldtop-reissue-vos-double-gold-8-65-lbs/) 和 [1952 Telecaster 复刻款](https://www.humbuckermusic.com/products/fender-custom-shop-1952-telecaster-time-capsule-faded-nocaster-blonde-1) 的正面照片。Tele 的漆色和做旧另参考了[这把 Butterscotch Blonde](https://guitarpoint.de/product/fender-custom-shop-1952-telecaster-aa-flamed-neck-journeyman-relic-butterscotch-318kg/)。

照片用于比对造型和配件位置，模型中的几何体和纹理由脚本生成。琴头字样由曲线和本机字体近似绘制，琴桥编号为装饰。为覆盖 22 品乐谱，Tele 的指板末端延长了一品。琴体背面细节做了简化。

## 指板磨损分布

`surfaces.py` 中的 `CONTACT` 表示各品的相对接触强度。每行按第 1 弦至第 6 弦排列。分布模拟长期演奏习惯，随模型保存，导入乐谱或播放时保持不变。

| 品位 | 模拟的常见演奏动作 |
| --- | --- |
| 1、2、3 | 开放和弦。磨损集中在 1 品 2 弦、2 品 3 至 5 弦和 3 品常按位置 |
| 5、7、8 | A 小调五声音阶常用把位。5 品高音弦与 7 品 3 弦有较明显的接触痕迹 |
| 12、14、15 | 高把位独奏。主要影响 12 品 1、2 弦，14 品 3 弦和 15 品 2 弦 |

接触点集中在品丝靠近琴枕的一侧。`BEND_WEAR` 为指定弦品增加朝低音弦方向的推弦痕迹，单位为毫米。LP 的玫瑰木在常按区域略微变亮、变光滑。Tele 的枫木漆面在常按区域失去光泽，磨损最重处露出灰褐色木质。修改任一表后需重新生成对应模型。

## 重新生成

在仓库根目录用独立 Python 环境运行。构建时使用了 Python 3.12 和 Blender 5.2.1。Windows 默认使用 Blender 5.2 的标准安装位置，其他平台从 PATH 查找 `blender`。可用环境变量 `BLENDER` 指定可执行文件路径。

```powershell
python -m pip install numpy scipy opencv-python-headless pillow
python scripts/guitar-models/surfaces.py
```

脚本会覆盖网站中的对应 GLB。命令末尾加 `lp` 或 `tele` 可只重建一把琴。缺少 Windows 字体时会尝试使用 DejaVu Sans，字样可能有差异。

如需同时生成可编辑的 Blender 文件或检查渲染图，先设置输出目录再执行脚本。

```powershell
$env:GUITAR_BLEND_DIR = "$env:TEMP\bandbuddy-guitars"
$env:GUITAR_PREVIEW = "$env:TEMP\bandbuddy-guitars"
python scripts/guitar-models/surfaces.py lp
```

## 模型和播放的坐标约定

- `shapes.py` 定义轮廓、品位和配件坐标。`surfaces.py` 生成临时贴图和面板三角网格，再调用 Blender 中的 `build.py` 建模并按材质合并网格。
- 坐标以毫米计，保留 Blender 轴向。上弦枕处 X 为 0，琴桥处 X 为弦长 L。高音 E 弦位于 +Y，指板朝向 +Z。22 个品丝的位置按 `x = L * (1 - 2 ** (-fret / 12))` 计算。
- 琴弦在上弦枕和琴桥处的总弦距分别为 35 和 52 mm，高度为 1.7 和 4 mm。GLB 只保存弦钮到上弦枕、琴桥到尾端的固定弦段。[浏览器渲染器](../../site/tools/guitar/guitar3d.js) 根据乐谱实时生成并驱动中间的六根弦。
- Blender 源文件和预览图包含六根静止的琴弦。从源文件手动导出网页模型时隐藏并排除 `Open strings (preview)`，以免和动态琴弦重叠。用脚本生成时会自动排除。

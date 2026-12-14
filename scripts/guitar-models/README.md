# 吉他、贝斯和鼓组模型

网站按需加载 [GLB 模型](../../site/guitar/models/)。所有文件均内嵌材质和贴图，部署网站无需安装 Blender。

## 新琴和鼓组

以下模型不做旧，表面细节来自程序生成的木纹、镶嵌、珠光纹理、鼓皮和金属加工纹理。

| 模型与外观参考 | 弦长和品数 | 建模与演奏 |
| --- | --- | --- |
| [PRS McCarty Wood Library](https://www.davesguitar.com/products/mccarty-wood-library-limited-dark-cherry-sunburst-w-brazilian) | 635 mm，24 品 | 参考 Dark Cherry Sunburst，保留双切角、虎纹枫木、鸟形镶嵌和单体琴桥。按演奏需求延长指板并调整琴颈拾音器的位置。 |
| [Ibanez JEM7VP](https://www.ibanez.com/cn/products/detail/jem7vp_1p_01.html) | 648 mm，24 品 | 实孔提把、白色珠光护板、HSH、金色双摇琴桥及生命树镶嵌。 |
| [Fender Player II Precision Bass](https://www.fender.com/products/player-ii-precision-bass?variant=45947062550750) | 864 mm，20 品 | Birch Green、枫木指板、四弦、分体拾音器。轮廓与配件按 SKU 0140472565 的正面图标定。 |
| [TAMA Starclassic Walnut/Birch](https://www.tama.com/usa/products/drum_kits/starclassic_performer_wb_drumkit.html) | 鼓手视角 | 22 英寸底鼓、10 和 12 英寸嗵鼓、16 英寸地嗵，另配军鼓、镲片和双鼓棒。按部件保留局部坐标系，由 `drums3d.js` 驱动。 |

## 原有琴型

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
python scripts/guitar-models/prs.py
python scripts/guitar-models/jem.py
python scripts/guitar-models/bass.py
python scripts/guitar-models/tama.py
```

脚本会覆盖网站中的对应 GLB。在 `surfaces.py` 命令末尾加 `lp` 或 `tele` 可只重建一把琴。缺少 Windows 字体时会尝试使用 DejaVu Sans，字样可能有差异。

如需同时生成可编辑的 Blender 文件或检查渲染图，先设置输出目录再执行脚本。

```powershell
$env:GUITAR_BLEND_DIR = "$env:TEMP\bandbuddy-guitars"
$env:GUITAR_PREVIEW = "$env:TEMP\bandbuddy-guitars"
python scripts/guitar-models/surfaces.py lp
```

## 模型和播放的坐标约定

- `shapes.py` 定义轮廓、品位和配件坐标。`surfaces.py` 生成临时贴图和面板三角网格，再调用 Blender 中的 `build.py` 建模并按材质合并网格。
- 坐标以毫米计，保留 Blender 轴向。上弦枕处 X 为 0，琴桥处 X 为弦长 L。最高音弦位于 +Y，指板朝向 +Z。品丝的位置按 `x = L * (1 - 2 ** (-fret / 12))` 计算。
- 琴弦在上弦枕和琴桥处的总弦距分别为 35 和 52 mm，JEM7VP 为 35 和 54 mm，Precision Bass 为 33 和 57 mm。高度为 1.7 和 4 mm。GLB 只保存弦钮到上弦枕、琴桥到尾端的固定弦段。[浏览器渲染器](../../site/guitar/guitar3d.js) 根据乐谱实时生成并驱动中间的四根或六根弦。
- Blender 源文件和预览图包含静止的琴弦。从源文件手动导出网页模型时隐藏并排除 `Open strings (preview)`，以免和动态琴弦重叠。用脚本生成时会自动排除。

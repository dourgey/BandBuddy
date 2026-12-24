# BandBuddy third-party notices

BandBuddy bundles or installs the following third-party software. The application itself is not endorsed by these projects.

- Electron 43.1.1 — MIT License — https://github.com/electron/electron
- React 19.2.7 — MIT License — https://github.com/facebook/react
- react-markdown 10.1.0 and remark-gfm 4.0.1 — MIT License — https://github.com/remarkjs/react-markdown and https://github.com/remarkjs/remark-gfm
- Signalsmith Stretch 1.3.2 — MIT License — https://github.com/Signalsmith-Audio/signalsmith-stretch
- Signalsmith Linear 0.3.1 — MIT License — https://github.com/Signalsmith-Audio/linear
- NeuralAmpModelerCore v0.5.4 — MIT License — https://github.com/sdatkinson/NeuralAmpModelerCore. BandBuddy uses its A2-capable DSP core for local NAM model inference; NAM models remain user-imported. The separately licensed bundled cabinet IR library is described below.
- AudioDSPTools — MIT, with the retained iPlug2/WDL notices and Lanczos resampler MIT/BSD exception — https://github.com/sdatkinson/AudioDSPTools. NAM sample-rate conversion uses the upstream Lanczos filter; full notices are installed in `audio-host/<platform>/licenses/AudioDSPTools-NOTICES.txt`.
- better-sqlite3 / SQLite — MIT / Public Domain — https://github.com/WiseLibs/better-sqlite3
- FFmpeg n8.1.2 Windows x64 LGPL shared build — LGPL 2.1 or later — https://ffmpeg.org and https://github.com/BtbN/FFmpeg-Builds. The full build license is installed as `resources/bin/FFmpeg-LICENSE.txt`; the build deliberately uses shared libraries.
- FFmpeg/FFprobe macOS arm64 static builds from `ffmpeg-static` release `b6.1.1` — GPL 3.0 or later — https://ffmpeg.org and https://github.com/eugeneware/ffmpeg-static. Each macOS package includes the upstream build README and license in its `Resources/bin` directory; corresponding source and build provenance are linked from those files and the upstream release.
- uv 0.11.29 — Apache-2.0 OR MIT — https://github.com/astral-sh/uv
- CPython 3.12 — Python Software Foundation License — installed on demand by uv.
- PyTorch and torchaudio 2.11.0 — BSD-3-Clause — installed on demand into the private Windows x64 or macOS arm64 runtime.
- Demucs 4.1.0 — MIT License — installed on demand into the private runtime. Its copyright and license notice are reproduced below.
- BandBuddy separation weights are downloaded separately. The desktop application verifies each of the six files against the byte count and SHA-256 in `resources/model-catalog.json`. The default mirror is the public [ModelScope release v2.0.1](https://modelscope.cn/models/Zzzzzzorz/BandBuddy-Models/files?Revision=v2.0.1). The repository lists GPL-3.0 for the collection. Individual upstream materials retain their own terms.
- MODO DRUM STUDIO one-shot audio (optional source tests only) — rendered from IK Multimedia MODO DRUM 1.5.0 and stored as lossless FLAC for the Woodshed drum machine. IK Multimedia's EULA restricts redistribution of sound-library derivatives; inclusion in a local build does not grant third-party redistribution rights: https://www.ikmultimedia.com/legal/index.php?R=license-agreement
- Music-Source-Separation-Training model architecture code (pinned commit `0e5f1159fc5ea87fc13b957584e178b4977e5dd3`) — MIT License — https://github.com/ZFTurbo/Music-Source-Separation-Training. The vendored subset retains its upstream license at `python/guitar_separator_hq/_vendor/msst/LICENSE`.
- HTDemucs six-stem checkpoint — [Demucs model list](https://github.com/facebookresearch/demucs/blob/main/demucs/remote/files.txt). The optional Windows x64 offline CPU engine can use a fixed-window ONNX conversion of 5c90dfd2-34c22ccb.th. The public Windows release excludes this checkpoint. The [upstream maintainer](https://github.com/facebookresearch/demucs/issues/327#issuecomment-1134828611) identifies the weights as research-only, outside the code's MIT license.
- ONNX Runtime CPU 1.28.0 — MIT License — the Windows x64 offline engine includes the runtime, license and third-party notices under resources/separation/win32-x64. [Upstream](https://github.com/microsoft/onnxruntime)
- Shared acoustic/electric guitar checkpoint — built from two [MVSep Mega 53-stem checkpoints](https://huggingface.co/noblebarkrr/BS-Roformer-MVSep-Mega-53-stems/tree/0677941f9cdfd891a6bc3336229244e197035327) using `scripts/build-v2.0.1-model-bundle.py`. The shared layers and both original mask heads are preserved. Both download addresses point to the same rebuilt file on ModelScope.
- Lead/rhythm Mel-Band RoFormer by listra92, acoustic and electric MDX-Net models by anvuew and lead/rhythm HTDemucs by drypaint — [upstream checkpoint collection](https://huggingface.co/noblebarkrr/mvsepless_resources/tree/46ca65d52c07635a4992fadb9c6b1644eb51fe7f). The catalog includes the upstream files as alternate sources.

The generated dependency lockfile is the authoritative list of JavaScript packages. Redistribution must retain the applicable license texts and attributions.

## Bundled cabinet impulse responses

BandBuddy includes 72 WAV responses under their individual CC0-1.0 or CC-BY-4.0 licenses. These asset licenses are independent of the application license. Jester Dyne Productions (jesterdyne) authored the Emerald, Brutal, ENGL, H&K, Jensen and Korg AX1500g responses; the Korg files are digital cabinet-simulator responses, not measurements of named physical cabinets.

Mesa 2x12 V30 impulse responses by Dark Days — https://darkdays.net (CC BY 4.0). Source: https://www.tone3000.com/tones/messa-boogie-2x12-vintage-30-dark-days-82664 . Jester Dyne sources: https://www.jester-dyne-productions.com/emerald-ir-pack/ , https://www.jester-dyne-productions.com/brutal-ir-pack/ and https://freesound.org/people/jesterdyne/packs/6385/ .

Changes by BandBuddy: files renamed by SHA-256; audio bytes otherwise unchanged. For the Freesound set, the unchanged Rustortion mirror version is used; historical differences from the original download have not been verified. Full per-file credits, source links, mirror revision, archive checksums, original manuals and license texts are distributed in cabinet-irs/README.md, cabinet-irs/manifest.json, cabinet-irs/sources.json and cabinet-irs/licenses/ (under resources/cabinet-irs/ in the source tree). Official licenses: https://creativecommons.org/publicdomain/zero/1.0/ and https://creativecommons.org/licenses/by/4.0/ . No additional restrictions are imposed on these IR assets. Use of cabinet, speaker and microphone names describes the publisher's capture; it does not imply endorsement.

## Signalsmith Stretch MIT License

Copyright (c) 2022 Geraint Luff / Signalsmith Audio Ltd.

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## Signalsmith Linear MIT License

Copyright (c) 2025 Signalsmith Audio

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## Demucs MIT License

Copyright (c) Meta Platforms, Inc. and affiliates.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.


## VexFlow MIT License

VexFlow 5.0.0 — https://github.com/vexflow/vexflow

VexFlow - A JavaScript library for rendering music notation.

Copyright (c) 2023-present VexFlow contributors (see AUTHORS.md).
Copyright (c) 2010-2022 Mohit Muthanna Cheppudira

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.

## Bravura bundled font — SIL Open Font License 1.1

Copyright © 2019, Steinberg Media Technologies GmbH (http://www.steinberg.net/),
with Reserved Font Name "Bravura".

This Font Software is licensed under the SIL Open Font License, Version 1.1.
This license is copied below, and is also available with a FAQ at:
http://scripts.sil.org/OFL

-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION AND CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.


## Academico bundled font — SIL Open Font License 1.1

Copyright © 2022, Steinberg Media Technologies GmbH (http://www.steinberg.net/),
with Reserved Font Name "Academico".

This Font Software is licensed under the SIL Open Font License, Version 1.1.
This license is copied below, and is also available with a FAQ at:
http://scripts.sil.org/OFL

-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION AND CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.

## OpenSheetMusicDisplay BSD 3-Clause License

OpenSheetMusicDisplay 2.2.0 — https://github.com/opensheetmusicdisplay/opensheetmusicdisplay

Copyright 2019 PhonicScore

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its contributors may be used to endorse or promote products derived from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.


## Steinberg VST 3 SDK

The isolated BandBuddy plugin host uses VST 3 SDK 3.8.0, pinned to commit
`9fad9770f2ae8542ab1a548a68c1ad1ac690abe0`, under the MIT license.
Source: https://github.com/steinbergmedia/vst3sdk
The complete SDK license is distributed with the native runtime in
`audio-host/<platform-architecture>/licenses/VST3-SDK-LICENSE.txt`.
Third-party plugins remain subject to their respective publishers' licenses.

## Optional lead/backing vocal models

The application can download the following optional checkpoints on demand:

- Karaoke Mel-Band RoFormer by aufr33 / viperx, from https://github.com/TRvlvr/model_repo/releases/tag/all_public_uvr_models
- Karaoke BS-RoFormer by frazer / becruily, from https://huggingface.co/becruily/bs-roformer-karaoke

Checkpoint and configuration revisions, source URLs, sizes and SHA-256 hashes
are recorded in `resources/vocal-model-catalog.json`. Checkpoints are not bundled
with the application. The default source is the public ModelScope repository
`Zzzzzzorz/BandBuddy-Models`, tag `vocal-v1.0`. The original GitHub and Hugging
Face downloads listed above are alternate sources. The mirrored checkpoints
and bundled configurations retain the original filenames and byte contents.


## Beat This!

Beat This! 1.1.0 by Francesco Foscarin, Jan Schlüter and Gerhard Widmer,
https://github.com/CPJKU/beat_this, is distributed as an unmodified pure Python
wheel in `beat-this/`. The `final0` checkpoint is downloaded on demand from
the [ModelScope mirror](https://modelscope.cn/models/Zzzzzzorz/BandBuddy-Models/resolve/21bca986212932da93630973f78af5b9579bbe61/BEAT_THIS_LICENSE.txt)
or the [official JKU host](https://cloud.cp.jku.at/index.php/s/7ik4RrBKTS273gp).
The two sources serve identical weights. Code and published weights use the MIT
license. The complete license is included in `beat-this/LICENSE` and reproduced below.
Artifact versions, URLs and SHA-256 hashes are pinned in `beat-this/manifest.json`.

MIT License

Copyright (c) 2024 Institute of Computational Perception, JKU Linz, Austria

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.


## Muscriptor / SpessaSynth (source modules only)

Muscriptor 0.4.0 source (commit 8a1ef88672cc23c26619adaff37ec48d82c0b906), copyright (c) 2026 Kyutai x Mirelo, is distributed under MIT. Its source and full license are in python/worker/muscriptor. Model weights are subject to CC BY-NC 4.0 and gated access. See https://huggingface.co/MuScriptor/muscriptor-medium .

SpessaSynth Library 4.4.5 and Core 4.4.7 are distributed under Apache-2.0; the repository includes the full license under resources/score-runtime/spessasynth-LICENSE. MuseScore_General.sf3 from https://huggingface.co/MuScriptor/assets is marked MIT by its publisher. Detailed sources and checksums are available in resources/score-runtime/LICENSES.md and models.json.

MIT License

Copyright (c) 2026 Kyutai x Mirelo

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.


## SubRoFormer

The default source for both real-time four-stem checkpoints is the public
ModelScope repository `Zzzzzzorz/BandBuddy-Models`, tag `srf-v1.1`. The Base
checkpoint is also available from the pinned upstream Hugging Face revision.
The alternate S′ v2 addresses select the same ModelScope commit by its full ID
and the [original Separatit checkpoint](https://github.com/open-string/Separatit/tree/4c7eb67d75196f39414077865f549011c85a135c/models).
The upstream [model provenance record](https://github.com/open-string/Separatit/blob/main/docs/model-provenance.md)
identifies the S′ v2 weight license and redistribution permissions as unverified.
The checkpoint remains separate from the application and its native code licenses.

The optional native S′ v2 component links the SRF streaming network and DSP (copyright © 2026 Yihui Xiong) and ggml (copyright © 2023–2026 The ggml authors). Builds containing this component include `SRF-LICENSE.txt` and `ggml-LICENSE.txt` beside the native library. The first use downloads and verifies the FP16 GGUF checkpoint unless an existing local copy passes verification.

The realtime mixer uses the four-stem SubRoFormer architecture and its DSP front end, copyright © 2026 ArchiMickey. The bundled source includes the upstream MIT license, the DSP3 license and the original DSP3 source manifest. BandBuddy downloads the perceptual-finetuned FP16 checkpoint separately and verifies its SHA-256 before use. See [upstream source](https://github.com/ArchiMickey/SubRoFormer/tree/bf4e35aff7905c8cd43b8d7365ffd1bcc7d1df02) and [checkpoint distribution](https://huggingface.co/archimickey/SubRoformer/tree/391ad82f0db325724fcefd40850d51ae27a9c115/checkpoints).

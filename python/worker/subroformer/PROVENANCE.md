# SubRoFormer inference source

The model, stereo DSP frontend, DSP3 kernels and SiLU four-stem configuration are from [ArchiMickey/SubRoformer revision bf4e35a](https://github.com/ArchiMickey/SubRoformer/tree/bf4e35aff7905c8cd43b8d7365ffd1bcc7d1df02). License files accompany the model and DSP3 sources.

BandBuddy pairs this configuration with the 207,349,784-byte perceptual-finetuned FP16 checkpoint from [Hugging Face revision 391ad82](https://huggingface.co/archimickey/SubRoformer/blob/391ad82f0db325724fcefd40850d51ae27a9c115/checkpoints/subroformer_base_4stem_1400000_ema_perceptual_finetuned_200000_fp16.safetensors). Its SHA-256 is `c0ac06e4a16ce7e765ea6622b7d58bfa58957a03cab0fc42b15387a399c6c177`. The desktop service downloads it on first use.

# 内蔵の終了音

`tools/render-sounds.mjs` で合成した WAV ファイル（16 ビット・モノラル・22,050 Hz）。ファイル名は `ui/audio.mjs` の `BUILT_IN_SOUNDS` と一致させる。Android の通知の音（raw リソース）にも同じファイルを使い、`tests/assets.test.mjs` が一覧の一致を確かめる。

- `chime.wav` はチャイム。ド・ミ・ソの3音。
- `bell.wav` はベル。高い3音。
- `marimba.wav` は木琴。短く減衰する4音。
- `digital.wav` は電子音。高い短音を3回ずつ2組。
- `gong.wav` はゴング。低く長く響く音。
- `harp.wav` はハープ。7音の上りの分散和音。

作り直すときは、リポジトリの最上位で `node tools/render-sounds.mjs ui/sounds` を実行する。

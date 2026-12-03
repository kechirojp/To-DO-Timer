# 開発用の道具

アプリには同梱しない、素材を作るためのスクリプトを置く。

- `render-sounds.mjs` は内蔵の終了音を合成し、WAV ファイルとして書き出す。使い方は `node tools/render-sounds.mjs ui/sounds`。音の種類を増やすときは、このファイル、`ui/audio.mjs` の `BUILT_IN_SOUNDS`、Android の `MainActivity.cs` の許可リストと `Reminders.cs` の一覧、`ui/i18n.mjs` の `sound_<名前>` をそろえる。

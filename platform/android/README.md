# Android アプリ

- `TodoTimer.Android.csproj` は Android アプリの依存関係を設定し、共通画面を同梱する。内蔵の終了音（`ui/sounds/*.wav`）は、画面用のファイルと通知の音用の raw リソース（`timer_<名前>`）の両方として入れる。
- `global.json` は Android ビルドで選ぶ .NET SDK を指定する。
- `AndroidManifest.xml` はアイコン、バックアップ、通信の基本設定を指定する。
- `MainActivity.cs` は Android WebView に画面を表示し、通知許可と Android 端末操作の窓口を提供する。
- `AndroidState.cs` は通知と接続状態を端末に保存し、認証情報を Android の鍵で暗号化する。
- `BackgroundSync.cs` は画面を閉じている間の変更受信、同期、通知操作の送信を行う。
- `Reminders.cs` は端末のアラーム予約と通知表示、通知からの実施状況の登録を行う。タイマー終了の通知は、選んだ内蔵の音ごとの通知チャンネル（`timer2-<名前>`）で鳴らす。
- `Resources/` はアプリと通知のアイコンを保管する。

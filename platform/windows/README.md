# Windows アプリ

- `TodoTimer.Windows.csproj` は Windows アプリの依存関係を設定し、共通画面、内蔵の終了音、ブラウザーの拡張機能（`browser` フォルダ）を同梱する。
- `app-icon.ico` は実行ファイル、ウィンドウ、通知領域に表示するマークを複数の大きさで収める。原画は [共通画面のアイコン](../../ui/app-icon.svg)。
- `Program.cs` は Microsoft Edge WebView2 に画面を表示し、最前面固定、接続情報の保護、Windows の通知を扱う。タイマーの終了時刻を見張り、別の窓を使っているあいだに終わったら Windows の標準の通知（アプリのアイコン付き）を出す。
- `FocusHost.cs` は拡張機能に集中の締め切りと対象サイトを伝え、拡張機能から接続があった時刻を記録する。
- `ExtensionLink.cs` は Chrome・Edge の拡張機能とアプリをつなぐ登録（native messaging。今の Windows 利用者の設定に書く）の作成・更新・解除と、拡張機能の画面やフォルダを開く処理を持つ。

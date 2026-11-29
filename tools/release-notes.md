JavaScript で SCPI コマンドを送受信し、TCP (raw socket) で接続した測定器をリモート制御する IDE です。

## 主な機能
- Monaco エディタ、ブレークポイント、ステップオーバー / イン / アウト、一時停止、停止
- 変数・ウォッチ式・コールスタック表示、例外発生時の停止
- SCPI 通信ログ (CSV 保存可)、SCPI コンソール
- 同期的に書ける SCPI API (`query` / `queryNumber(s)` / `queryBlock` / `queryBinary` / `opc` / `errors` など)

## ダウンロード
`{{ZIP}}` を展開し、`ScpiIde.exe` を起動してください。
- .NET ランタイムは同梱済み (self-contained) なので、別途インストールは不要です
- Microsoft Edge WebView2 Runtime が必要です (Windows 11 には標準で入っています)
- 実機がない場合は、同梱の `FakeInstrument\FakeInstrument.exe` (127.0.0.1:5025 で待ち受け) を起動して試せます

SHA-256: `{{SHA256}}`

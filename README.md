# SCPI.js IDE

JavaScript で SCPI コマンドを送受信し、TCP (raw socket, 通常 port 5025) や GPIB (VISA 経由) で接続した測定器をリモート制御する IDE です。
Node.js は使いません。C# (.NET 10, WinForms) + WebView2 のデスクトップアプリで、エディタは Monaco です。

![sweep.js をデバッグ中の画面 (measure() にステップインして一時停止)](docs/screenshot.png)

- ブレークポイント (F9 / ガターをクリック)、ステップオーバー / イン / アウト、一時停止、停止
- 変数・ウォッチ式・コールスタック表示 (停止中はホバーで値も表示)、例外で停止
- SCPI 通信ログ (時刻・方向・所要時間、CSV 保存)
- SCPI コンソール (手入力でコマンドを送受信。末尾が `?` なら応答を読む)

## 必要なもの

- .NET SDK 10
- Microsoft Edge WebView2 Runtime (Windows 11 には標準で入っています)
- GPIB / USB-TMC / シリアルを使う場合: NI-VISA または Keysight IO Libraries Suite (visa64.dll)

## ビルドと起動

```powershell
powershell -ExecutionPolicy Bypass -File tools\fetch-libs.ps1   # 初回のみ: Monaco / acorn / astring を取得
dotnet build ScpiIde.sln
dotnet run --project src\ScpiIde.Host
```

実機がなくても試せるよう、疑似測定器を用意しています (127.0.0.1:5025)。

```powershell
dotnet run --project tools\FakeInstrument
```

ツールバーの「サンプル…」から例を開けます。

## スクリプト API

スクリプトはワーカースレッドで **同期的に** 実行されます。`await` は不要です (書いても動きます)。

```js
const inst = scpi.open("192.168.0.10", 5025, { timeout: 5000 });  // TCP。terminator: "\n" も指定可
const dmm  = scpi.open("GPIB0::22::INSTR", { timeout: 5000 });     // VISA リソース (GPIB / USB / シリアル)
scpi.find("GPIB?*INSTR");                    // VISA リソースを検索 → string[]
inst.write("*RST");
const idn = inst.query("*IDN?");             // 文字列 1 行
const v   = inst.queryNumber("MEAS:VOLT?");  // 数値
const arr = inst.queryNumbers("TRAC:DATA?"); // カンマ区切り → number[]
const raw = inst.queryBlock("CURV?");        // IEEE 488.2 ブロック → Uint8Array
const wav = inst.queryBinary("CURV?", "float32", true); // → Float32Array (リトルエンディアン)
inst.opc();                                  // *OPC? で完了待ち
inst.errors();                               // SYST:ERR? を空になるまで読む → string[]
inst.checkErrors();                          // エラーがあれば ScpiError を投げる
inst.clear();                                // 未読データを捨てる (VISA ではデバイスクリア)
inst.close();                                // 終了・停止時には自動で閉じられます

print("値:", v); warn("注意"); sleep(100);   // console.log も出力パネルへ
```

### GPIB (VISA) 接続

`scpi.open` の第 1 引数に `::` を含む VISA リソース名を渡すと、VISA ライブラリ (visa64.dll / visa32.dll) 経由で開きます。
GPIB のほか `USB0::0x0957::0x1796::MY123::INSTR` (USB-TMC)、`ASRL3::INSTR` (シリアル)、
`TCPIP0::192.168.0.10::inst0::INSTR` (VXI-11) なども同じ API で使えます。
SCPI コンソールでも、接続先に VISA リソース名を入力するか「検索」ボタンで選んで接続できます。

GPIB では応答の終わりを EOI で判定するので、LF を付けない測定器も 1 行の応答として読めます。

## キー操作

| キー | 動作 |
|---|---|
| F5 | デバッグ開始 / 続行 |
| Ctrl+F5 | 実行 (ブレークポイント無視) |
| Shift+F5 | 停止 |
| F6 | 一時停止 |
| F9 | ブレークポイント切替 |
| F10 / F11 / Shift+F11 | ステップオーバー / イン / アウト (未実行時の F10/F11 は先頭で停止) |
| Ctrl+N / Ctrl+O / Ctrl+S / Ctrl+Shift+S | 新規 / 開く / 保存 / 名前を付けて保存 |

## 仕組み

```
WebView2 (https://app.local/)
  UI スレッド : Monaco, パネル, debugger/session.js
  Worker      : debugger/worker.js がユーザースクリプトを同期実行
                └ 一時停止・SCPI 応答待ち・sleep は SharedArrayBuffer 上の Atomics.wait でブロック
        ↕ postMessage (JSON)
C# ホスト : Bridge.cs → SessionManager.cs ┬ TcpSession  (TcpClient)        → 測定器
                                          └ VisaSession (visa64.dll P/Invoke) → GPIB / USB / シリアル
```

- `debugger/instrument.js` が acorn でスクリプトを解析し、各文の前にフック
  `__dbg.s(site, e => eval(e))` を、各関数にコールスタック用の enter/leave を挿入します (astring で再生成)。
  フック内の direct eval で、停止中のローカル変数表示とウォッチ式の評価を行います。
- SharedArrayBuffer のために、ホストは wwwroot を COOP/COEP ヘッダ付きで配信しています (`MainForm.Serve`)。
- ブレークポイントは共有メモリ上にあるため、実行中に変更しても即座に反映されます。

### 制限

- スクリプトから DOM は使えません (ワーカー内で実行)。
- `setTimeout` やプロミスのコールバックは、メインの処理が終わった時点で打ち切られます。
- 測定器のタイムアウト後に遅れて届いた応答は、次の読み取りで返ることがあります。必要に応じて `inst.clear()` を呼んでください。
- 生成器関数 (`function*`) の中ではコールスタック表示が呼び出し元のものになります。

## テスト

疑似測定器と IDE を起動し、ページ内で E2E テスト (`tests/smoke.js`) を実行します。
GPIB のテストには、疑似測定器へ中継するテスト用 VISA ライブラリ `tools/FakeVisa` (NativeAOT でビルド。Visual Studio の C++ ビルドツールが必要) を使います。
ビルドできない環境では GPIB のテストは省略されます。

```powershell
powershell -ExecutionPolicy Bypass -File tests\run-smoke.ps1
```

## リリース

self-contained (win-x64) の zip を作り、その中のバイナリでスモークテストを実行します。
`-Publish` を付けると、現在のコミットにタグ `v<Version>` を付けて GitHub Release を作成します
(未コミットの変更がある・タグが既にある・HEAD が push されていない場合は中止します)。

```powershell
powershell -ExecutionPolicy Bypass -File tools\release.ps1 -Version 0.2.0            # ビルドとテストのみ
powershell -ExecutionPolicy Bypass -File tools\release.ps1 -Version 0.2.0 -Publish   # リリースまで
```

成果物は `artifacts\release\` に出力されます。
IDE は単一ファイル (`ScpiIde.exe` 1 つ) で発行され、.NET ランタイム・各 DLL・画面ファイル (`wwwroot` を zip にして埋め込み) をすべて含みます。
ネイティブ DLL (WebView2Loader など) は初回起動時に `%TEMP%\.net\ScpiIde\` へ展開されます。
開発ビルドでは exe の隣の `wwwroot` フォルダがあればそちらを優先して使います。リリースノートは `tools\release-notes.md` から生成します。

## 開発モード

`SCPIIDE_CDP_PORT` 環境変数を設定すると、DevTools Protocol のポートを開いた開発モードで起動します
(`tools/dev/cdp-eval.ps1` で式評価やスクリーンショットが可能)。開発モードは通常とは別のプロファイルを使います。

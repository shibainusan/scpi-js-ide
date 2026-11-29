// 測定器エラーと JavaScript 例外の扱い
// ツールバーの「例外で停止」を ON にしてデバッグすると、例外の場所で止まります
const inst = scpi.open("127.0.0.1", 5025);
inst.write("*CLS");

inst.write("BOGUS:COMMAND 1");     // 疑似測定器は -113 Undefined header を積む
const errs = inst.errors();
print("エラーキュー:", errs);

try {
  inst.write("ANOTHER:BAD");
  inst.checkErrors();              // ScpiError を投げる
} catch (e) {
  warn("捕捉:", e.message);
}

function parseReading(text) {
  const v = Number(text);
  if (Number.isNaN(v)) throw new Error(`数値に変換できません: ${text}`);
  return v;
}

print(parseReading(inst.query("MEAS:VOLT?")));
print(parseReading(inst.query("*IDN?")));   // ← ここで例外

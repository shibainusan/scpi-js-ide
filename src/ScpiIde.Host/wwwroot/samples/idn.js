// 測定器に接続して識別情報を読む
// 疑似測定器: dotnet run --project tools/FakeInstrument
const HOST = "127.0.0.1";

const inst = scpi.open(HOST, 5025, { timeout: 3000 });
const idn = inst.query("*IDN?");
const [maker, model, serial, firmware] = idn.split(",");

print("メーカー :", maker);
print("モデル   :", model);
print("シリアル :", serial);
print("FW       :", firmware);

inst.close();

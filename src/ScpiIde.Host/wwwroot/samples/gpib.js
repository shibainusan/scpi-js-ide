// GPIB (VISA 経由) で測定器に接続する
// NI-VISA または Keysight IO Libraries Suite が必要です。
// USB-TMC ("USB0::...::INSTR") やシリアル ("ASRL3::INSTR") も同じ書き方で開けます。

// 接続されている GPIB 機器を探す
const found = scpi.find("GPIB?*INSTR");
print("GPIB リソース:", found);

// GPIB ボード 0、アドレス 22 の測定器
const RESOURCE = found.length ? found[0] : "GPIB0::22::INSTR";
const dmm = scpi.open(RESOURCE, { timeout: 5000 });

print("接続先:", dmm.name);
print("*IDN? :", dmm.query("*IDN?"));

dmm.write("*CLS");
const v = dmm.queryNumber("MEAS:VOLT?");
print("電圧  :", v.toFixed(6), "V");
dmm.checkErrors();

dmm.close();

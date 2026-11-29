// 周波数スイープ: F9 でブレークポイント、F11 で measure() にステップイン
const gen = scpi.open("127.0.0.1", 5025);
gen.write("*RST");
gen.write("VOLT 1.0");
gen.write("OUTP ON");

function measure(freq) {
  gen.write(`FREQ ${freq}`);
  gen.opc();
  const f = gen.queryNumber("MEAS:FREQ?");
  const v = gen.queryNumber("MEAS:VOLT?");
  return { freq, measured: f, volt: v };
}

const results = [];
for (let freq = 1e3; freq <= 1e6; freq *= 10) {
  const r = measure(freq);
  results.push(r);
  print(`${(freq / 1e3).toFixed(0).padStart(5)} kHz  →  ${r.measured.toExponential(6)} Hz, ${r.volt.toFixed(4)} V`);
}

gen.write("OUTP OFF");
gen.checkErrors();
print("測定点数:", results.length);

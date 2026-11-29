// バイナリブロック (#<n><len><data>) で波形を取得して統計を計算
const scope = scpi.open("127.0.0.1", 5025, { timeout: 10000 });
scope.write("VOLT 0.8");

const wave = scope.queryBinary("CURV?", "float32", true);  // Float32Array
print("サンプル数:", wave.length);

let min = Infinity, max = -Infinity, sum2 = 0;
for (const x of wave) {
  if (x < min) min = x;
  if (x > max) max = x;
  sum2 += x * x;
}
const rms = Math.sqrt(sum2 / wave.length);
print(`min=${min.toFixed(4)}  max=${max.toFixed(4)}  rms=${rms.toFixed(4)}`);

// テキスト形式のトレース
const trace = scope.queryNumbers("TRAC:DATA?");
print("trace:", trace.map((v) => v.toFixed(3)).join(", "));

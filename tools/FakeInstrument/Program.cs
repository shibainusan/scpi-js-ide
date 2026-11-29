// Fake SCPI instrument for testing SCPI.js IDE without hardware.
// Usage: dotnet run --project tools/FakeInstrument [-- port]   (default 5025)
using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;

int port = args.Length > 0 ? int.Parse(args[0]) : 5025;
var listener = new TcpListener(IPAddress.Loopback, port);
listener.Start();
Console.WriteLine($"FakeInstrument listening on 127.0.0.1:{port}  (Ctrl+C で終了)");

while (true)
{
    var client = await listener.AcceptTcpClientAsync();
    _ = Task.Run(() => new FakeInstrument().ServeAsync(client));
}

sealed class FakeInstrument
{
    private static readonly CultureInfo Inv = CultureInfo.InvariantCulture;
    private readonly Queue<string> _errors = new();
    private readonly Random _rng = new();
    private double _freq = 1e3, _volt = 1.0;
    private bool _output;

    public async Task ServeAsync(TcpClient client)
    {
        var ep = client.Client.RemoteEndPoint;
        Console.WriteLine($"[{ep}] connected");
        using var _ = client;
        var stream = client.GetStream();
        var reader = new StreamReader(stream, Encoding.Latin1);
        try
        {
            string? line;
            while ((line = await reader.ReadLineAsync()) != null)
            {
                Console.WriteLine($"[{ep}] << {line}");
                foreach (var cmd in line.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
                {
                    var reply = Handle(cmd);
                    if (reply is null) continue;
                    await stream.WriteAsync(reply);
                    Console.WriteLine($"[{ep}] >> {(reply.Length > 80 ? $"<{reply.Length} bytes>" : Encoding.Latin1.GetString(reply).TrimEnd())}");
                }
            }
        }
        catch (IOException) { }
        Console.WriteLine($"[{ep}] disconnected");
    }

    private byte[]? Handle(string cmd)
    {
        var c = cmd.ToUpperInvariant();
        string? arg = null;
        int sp = c.IndexOf(' ');
        if (sp > 0) { arg = cmd[(sp + 1)..].Trim(); c = c[..sp]; }

        bool Is(string pattern) => Regex.IsMatch(c, "^" + pattern + "$");
        byte[] Text(string s) => Encoding.Latin1.GetBytes(s + "\n");
        string Num(double v) => v.ToString("E6", Inv);

        if (Is(@"\*IDN\?")) return Text("FAKE,SCPI-SIM,SN000001,1.0");
        if (Is(@"\*RST")) { _freq = 1e3; _volt = 1.0; _output = false; return null; }
        if (Is(@"\*CLS")) { _errors.Clear(); return null; }
        if (Is(@"\*OPC\?")) { Thread.Sleep(50); return Text("1"); }
        if (Is(@"\*OPC|\*WAI")) return null;
        if (Is(@"\*ESR\?|\*STB\?")) return Text("0");
        if (Is(@"SYST(EM)?:ERR(OR)?(:NEXT)?\?"))
            return Text(_errors.Count > 0 ? _errors.Dequeue() : "+0,\"No error\"");

        if (Is(@"(SOUR(CE)?:)?FREQ(UENCY)?(:CW)?\?")) return Text(Num(_freq));
        if (Is(@"(SOUR(CE)?:)?FREQ(UENCY)?(:CW)?") && TryNum(arg, out var f)) { _freq = f; return null; }
        if (Is(@"(SOUR(CE)?:)?VOLT(AGE)?\?")) return Text(Num(_volt));
        if (Is(@"(SOUR(CE)?:)?VOLT(AGE)?") && TryNum(arg, out var v)) { _volt = v; return null; }
        if (Is(@"OUTP(UT)?(:STAT(E)?)?\?")) return Text(_output ? "1" : "0");
        if (Is(@"OUTP(UT)?(:STAT(E)?)?") && arg != null) { _output = arg.ToUpperInvariant() is "ON" or "1"; return null; }

        if (Is(@"MEAS(URE)?:VOLT(AGE)?(:DC)?\?"))
            return Text(Num((_output ? _volt : 0) + (_rng.NextDouble() - 0.5) * 1e-3));
        if (Is(@"MEAS(URE)?:FREQ(UENCY)?\?"))
            return Text(Num(_output ? _freq * (1 + (_rng.NextDouble() - 0.5) * 1e-6) : 0));

        if (Is(@"TRAC(E)?:DATA\?"))
            return Text(string.Join(",", Enumerable.Range(0, 10).Select(i => Num(_volt * Math.Sin(i / 10.0 * 2 * Math.PI)))));

        if (Is(@"CURV(E)?\?|WAV(EFORM)?:DATA\?"))
        {
            const int n = 1000;
            var data = new byte[n * 4];
            for (int i = 0; i < n; i++)
                BitConverter.TryWriteBytes(data.AsSpan(i * 4), (float)(_volt * Math.Sin(2 * Math.PI * i / 100.0)));
            var len = data.Length.ToString(Inv);
            var header = Encoding.ASCII.GetBytes($"#{len.Length}{len}");
            return [.. header, .. data, (byte)'\n'];
        }

        _errors.Enqueue($"-113,\"Undefined header;{cmd}\"");
        return null;
    }

    private static bool TryNum(string? s, out double v)
    {
        v = 0;
        if (s is null) return false;
        var m = Regex.Match(s.ToUpperInvariant(), @"^([-+]?[\d.]+(E[-+]?\d+)?)\s*(K|M|MEG|G)?(HZ|V)?$");
        if (!m.Success || !double.TryParse(m.Groups[1].Value, NumberStyles.Float, Inv, out v)) return false;
        v *= m.Groups[3].Value switch { "K" => 1e3, "M" => 1e-3, "MEG" => 1e6, "G" => 1e9, _ => 1 };
        return true;
    }
}

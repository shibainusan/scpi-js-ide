using System.Runtime.InteropServices;
using System.Text;

namespace ScpiIde.Host;

/// <summary>
/// Connection through VISA (NI-VISA / Keysight IO Libraries): GPIB, USB-TMC, serial, VXI-11, ...
/// Resource strings like "GPIB0::22::INSTR", "USB0::0x0957::0x1796::MY123::INSTR", "ASRL3::INSTR".
/// </summary>
public sealed class VisaSession : InstrumentSession
{
    private readonly uint _vi;
    private int _closed;

    public override string Kind => "visa";

    private VisaSession(int handle, string resource, uint vi) : base(handle, resource) => _vi = vi;

    public static Task<VisaSession> OpenAsync(int handle, string resource, int timeoutMs) => Task.Run(() =>
    {
        uint vi = Visa.Open(resource, timeoutMs);
        try
        {
            // Byte-stream resources (raw socket, serial) have no EOI, so reads must stop at LF.
            // GPIB / USB / VXI-11 end a message with END; there LF must not stop a binary block.
            var upper = resource.ToUpperInvariant();
            bool stream = upper.EndsWith("::SOCKET") || upper.StartsWith("ASRL");
            Visa.SetAttribute(vi, Visa.ATTR_TERMCHAR, '\n');
            Visa.SetAttribute(vi, Visa.ATTR_TERMCHAR_EN, stream ? 1u : 0u);
            Visa.SetAttribute(vi, Visa.ATTR_SEND_END_EN, 1);
        }
        catch
        {
            Visa.Close(vi);
            throw;
        }
        return new VisaSession(handle, resource, vi);
    });

    public override Task WriteAsync(byte[] data, int timeoutMs) => Task.Run(() =>
    {
        Visa.SetAttribute(_vi, Visa.ATTR_TMO_VALUE, (uint)timeoutMs);
        Visa.Write(_vi, data);
    });

    protected override Task<(int count, bool end)> ReadChunkAsync(byte[] buffer, int timeoutMs) => Task.Run(() =>
    {
        Visa.SetAttribute(_vi, Visa.ATTR_TMO_VALUE, (uint)timeoutMs);
        return Visa.Read(_vi, buffer);
    });

    /// <summary>Sends a device clear (GPIB SDC / USBTMC INITIATE_CLEAR), which also flushes the I/O buffers.</summary>
    protected override int DiscardInput()
    {
        Visa.Clear(_vi);
        return 0;
    }

    public override void Dispose()
    {
        if (Interlocked.Exchange(ref _closed, 1) != 0) return;
        // A blocking viRead/viWrite may still be running on another thread: close once it has returned.
        _ = Task.Run(async () =>
        {
            bool got = await Lock.WaitAsync(TimeSpan.FromSeconds(60));
            try { Visa.Close(_vi); }
            catch { /* already gone */ }
            if (got) Lock.Release();
        });
    }
}

/// <summary>Minimal binding to the VISA C library (visa64.dll / visa32.dll), loaded on first use.</summary>
internal static unsafe class Visa
{
    public const uint ATTR_TMO_VALUE = 0x3FFF001A;
    public const uint ATTR_SEND_END_EN = 0x3FFF0016;
    public const uint ATTR_TERMCHAR = 0x3FFF0018;
    public const uint ATTR_TERMCHAR_EN = 0x3FFF0038;

    private const int SUCCESS = 0;
    private const int SUCCESS_TERM_CHAR = 0x3FFF0005;
    private const int SUCCESS_MAX_CNT = 0x3FFF0006;
    private const int ERROR_TMO = unchecked((int)0xBFFF0015);
    private const int ERROR_RSRC_NFOUND = unchecked((int)0xBFFF0011);

    private static readonly object Gate = new();
    private static bool _loaded;
    private static uint _rm;

    private static delegate* unmanaged<uint*, int> _openDefaultRM;
    private static delegate* unmanaged<uint, byte*, uint, uint, uint*, int> _open;
    private static delegate* unmanaged<uint, int> _close;
    private static delegate* unmanaged<uint, uint, nuint, int> _setAttribute;
    private static delegate* unmanaged<uint, byte*, uint, uint*, int> _read;
    private static delegate* unmanaged<uint, byte*, uint, uint*, int> _write;
    private static delegate* unmanaged<uint, int> _clear;
    private static delegate* unmanaged<uint, byte*, uint*, uint*, byte*, int> _findRsrc;
    private static delegate* unmanaged<uint, byte*, int> _findNext;
    private static delegate* unmanaged<uint, int, byte*, int> _statusDesc;

    /// <summary>Path of the loaded library, or null if VISA is not installed.</summary>
    public static string? LibraryName { get; private set; }

    /// <summary>True when a VISA library could be loaded.</summary>
    public static bool IsAvailable
    {
        get
        {
            try { EnsureLoaded(); return true; }
            catch (DllNotFoundException) { return false; }
        }
    }

    private static uint ResourceManager()
    {
        EnsureLoaded();
        lock (Gate)
        {
            if (_rm == 0)
            {
                uint rm;
                Check(_openDefaultRM(&rm), 0);
                _rm = rm;
            }
            return _rm;
        }
    }

    private static void EnsureLoaded()
    {
        lock (Gate)
        {
            if (_loaded) return;
            // SCPIIDE_VISA_DLL lets tests substitute a fake VISA implementation.
            var candidates = new[] { Environment.GetEnvironmentVariable("SCPIIDE_VISA_DLL"), "visa64.dll", "visa32.dll" };
            nint lib = 0;
            foreach (var name in candidates)
            {
                if (string.IsNullOrEmpty(name)) continue;
                if (NativeLibrary.TryLoad(name, out lib)) { LibraryName = name; break; }
            }
            if (lib == 0)
                throw new DllNotFoundException(
                    "VISA ライブラリ (visa64.dll / visa32.dll) が見つかりません。NI-VISA または Keysight IO Libraries Suite をインストールしてください。");

            _openDefaultRM = (delegate* unmanaged<uint*, int>)NativeLibrary.GetExport(lib, "viOpenDefaultRM");
            _open = (delegate* unmanaged<uint, byte*, uint, uint, uint*, int>)NativeLibrary.GetExport(lib, "viOpen");
            _close = (delegate* unmanaged<uint, int>)NativeLibrary.GetExport(lib, "viClose");
            _setAttribute = (delegate* unmanaged<uint, uint, nuint, int>)NativeLibrary.GetExport(lib, "viSetAttribute");
            _read = (delegate* unmanaged<uint, byte*, uint, uint*, int>)NativeLibrary.GetExport(lib, "viRead");
            _write = (delegate* unmanaged<uint, byte*, uint, uint*, int>)NativeLibrary.GetExport(lib, "viWrite");
            _clear = (delegate* unmanaged<uint, int>)NativeLibrary.GetExport(lib, "viClear");
            _findRsrc = (delegate* unmanaged<uint, byte*, uint*, uint*, byte*, int>)NativeLibrary.GetExport(lib, "viFindRsrc");
            _findNext = (delegate* unmanaged<uint, byte*, int>)NativeLibrary.GetExport(lib, "viFindNext");
            _statusDesc = (delegate* unmanaged<uint, int, byte*, int>)NativeLibrary.GetExport(lib, "viStatusDesc");
            _loaded = true;
        }
    }

    public static uint Open(string resource, int timeoutMs)
    {
        uint rm = ResourceManager();
        byte[] name = Ascii(resource);
        uint vi;
        fixed (byte* p = name)
        {
            int st = _open(rm, p, 0, (uint)Math.Max(0, timeoutMs), &vi);
            if (st < 0)
            {
                if (st == ERROR_RSRC_NFOUND) throw new IOException($"VISA リソースが見つかりません: {resource}");
                Check(st, rm);
            }
        }
        return vi;
    }

    public static void Close(uint vi) => _close(vi);

    public static void SetAttribute(uint vi, uint attr, uint value) => Check(_setAttribute(vi, attr, value), vi);

    public static void Write(uint vi, byte[] data)
    {
        fixed (byte* p = data)
        {
            uint done = 0;
            while (done < data.Length)
            {
                uint n;
                Check(_write(vi, p + done, (uint)data.Length - done, &n), vi);
                if (n == 0) throw new IOException("VISA: 送信できませんでした");
                done += n;
            }
        }
    }

    public static (int count, bool end) Read(uint vi, byte[] buffer)
    {
        uint n;
        int st;
        fixed (byte* p = buffer) st = _read(vi, p, (uint)buffer.Length, &n);
        if (st == ERROR_TMO) throw new TimeoutException();
        Check(st, vi);
        // SUCCESS = END (EOI) received; TERM_CHAR / MAX_CNT = more may follow.
        return ((int)n, st == SUCCESS);
    }

    public static void Clear(uint vi) => Check(_clear(vi), vi);

    /// <summary>Lists resources matching a VISA expression such as "?*INSTR" or "GPIB?*INSTR".</summary>
    public static string[] Find(string expr)
    {
        uint rm = ResourceManager();
        var result = new List<string>();
        byte[] e = Ascii(expr);
        byte* desc = stackalloc byte[256];
        uint list, count;
        int st;
        fixed (byte* p = e) st = _findRsrc(rm, p, &list, &count, desc);
        if (st == ERROR_RSRC_NFOUND) return [];
        Check(st, rm);
        try
        {
            result.Add(FromAscii(desc));
            for (uint i = 1; i < count; i++)
            {
                Check(_findNext(list, desc), rm);
                result.Add(FromAscii(desc));
            }
        }
        finally { _close(list); }
        return result.ToArray();
    }

    private static void Check(int status, uint vi)
    {
        if (status >= 0) return;
        if (status == ERROR_TMO) throw new TimeoutException("VISA タイムアウト");
        string text = "";
        try
        {
            byte* desc = stackalloc byte[256];
            if (_statusDesc(vi, status, desc) >= 0) text = FromAscii(desc);
        }
        catch { /* ignore */ }
        throw new IOException($"VISA エラー 0x{status:X8}{(text.Length > 0 ? ": " + text : "")}");
    }

    private static byte[] Ascii(string s) => Encoding.ASCII.GetBytes(s + "\0");

    private static string FromAscii(byte* p) => Marshal.PtrToStringAnsi((nint)p) ?? "";
}

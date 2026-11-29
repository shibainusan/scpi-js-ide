using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;

namespace FakeVisa;

/// <summary>
/// Minimal VISA C API for tests. "GPIB&lt;n&gt;::&lt;addr&gt;::INSTR" is forwarded to the FakeInstrument
/// (127.0.0.1, port from FAKEVISA_PORT or 5025) with GPIB-like message semantics:
/// each response is returned without its trailing LF and the last chunk reports END (VI_SUCCESS),
/// as an instrument that ends messages with EOI only. Reads return at most 1024 bytes
/// (VI_SUCCESS_MAX_CNT for the earlier chunks) to exercise multi-chunk reads.
/// </summary>
public static unsafe class Exports
{
    private const int VI_SUCCESS = 0;
    private const int VI_SUCCESS_MAX_CNT = 0x3FFF0006;
    private const int VI_ERROR_INV_OBJECT = unchecked((int)0xBFFF000E);
    private const int VI_ERROR_RSRC_NFOUND = unchecked((int)0xBFFF0011);
    private const int VI_ERROR_TMO = unchecked((int)0xBFFF0015);
    private const int VI_ERROR_CONN_LOST = unchecked((int)0xBFFF00A6);
    private const uint ATTR_TMO_VALUE = 0x3FFF001A;
    private const uint RM = 1;
    private const uint FIND_LIST = 2;
    private const int MaxChunk = 1024;

    private sealed class Session
    {
        public required Socket Socket;
        public readonly List<byte> Message = new();
        public int Timeout = 2000;
    }

    private static readonly Dictionary<uint, Session> Sessions = new();
    private static uint _next = 100;

    private static Session? Get(uint vi)
    {
        lock (Sessions) return Sessions.GetValueOrDefault(vi);
    }

    [UnmanagedCallersOnly(EntryPoint = "viOpenDefaultRM")]
    public static int OpenDefaultRM(uint* rm)
    {
        *rm = RM;
        return VI_SUCCESS;
    }

    [UnmanagedCallersOnly(EntryPoint = "viOpen")]
    public static int Open(uint rm, byte* rsrc, uint mode, uint timeout, uint* vi)
    {
        string name = Marshal.PtrToStringAnsi((nint)rsrc) ?? "";
        var parts = name.ToUpperInvariant().Split("::");
        if (parts.Length != 3 || !parts[0].StartsWith("GPIB") || parts[2] != "INSTR") return VI_ERROR_RSRC_NFOUND;
        int port = int.TryParse(Environment.GetEnvironmentVariable("FAKEVISA_PORT"), out var p) ? p : 5025;
        var sock = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
        try { sock.Connect("127.0.0.1", port); }
        catch { sock.Dispose(); return VI_ERROR_RSRC_NFOUND; }
        lock (Sessions)
        {
            uint id = _next++;
            Sessions[id] = new Session { Socket = sock };
            *vi = id;
        }
        return VI_SUCCESS;
    }

    [UnmanagedCallersOnly(EntryPoint = "viClose")]
    public static int Close(uint vi)
    {
        if (vi == RM || vi == FIND_LIST) return VI_SUCCESS;
        Session? s;
        lock (Sessions) { if (Sessions.Remove(vi, out s)) { } }
        if (s is null) return VI_ERROR_INV_OBJECT;
        s.Socket.Dispose();
        return VI_SUCCESS;
    }

    [UnmanagedCallersOnly(EntryPoint = "viSetAttribute")]
    public static int SetAttribute(uint vi, uint attr, nuint value)
    {
        var s = Get(vi);
        if (s is null) return VI_ERROR_INV_OBJECT;
        if (attr == ATTR_TMO_VALUE) s.Timeout = (int)Math.Min(value, int.MaxValue);
        return VI_SUCCESS;
    }

    [UnmanagedCallersOnly(EntryPoint = "viWrite")]
    public static int Write(uint vi, byte* buf, uint count, uint* ret)
    {
        var s = Get(vi);
        if (s is null) return VI_ERROR_INV_OBJECT;
        try
        {
            s.Socket.Send(new ReadOnlySpan<byte>(buf, (int)count));
            *ret = count;
            return VI_SUCCESS;
        }
        catch { return VI_ERROR_CONN_LOST; }
    }

    [UnmanagedCallersOnly(EntryPoint = "viRead")]
    public static int Read(uint vi, byte* buf, uint count, uint* ret)
    {
        *ret = 0;
        var s = Get(vi);
        if (s is null) return VI_ERROR_INV_OBJECT;
        try
        {
            if (s.Message.Count == 0)
            {
                int st = ReceiveMessage(s);
                if (st != VI_SUCCESS) return st;
            }
            int n = Math.Min(Math.Min((int)count, MaxChunk), s.Message.Count);
            for (int i = 0; i < n; i++) buf[i] = s.Message[i];
            s.Message.RemoveRange(0, n);
            *ret = (uint)n;
            return s.Message.Count == 0 ? VI_SUCCESS : VI_SUCCESS_MAX_CNT;
        }
        catch { return VI_ERROR_CONN_LOST; }
    }

    /// <summary>Receives one LF-terminated response from the instrument and strips the LF (EOI stands in for it).</summary>
    private static int ReceiveMessage(Session s)
    {
        var tmp = new byte[65536];
        long deadline = Environment.TickCount64 + s.Timeout;
        while (true)
        {
            int left = (int)(deadline - Environment.TickCount64);
            if (left <= 0 || !s.Socket.Poll(TimeSpan.FromMilliseconds(left), SelectMode.SelectRead)) return VI_ERROR_TMO;
            int n = s.Socket.Receive(tmp);
            if (n == 0) return VI_ERROR_CONN_LOST;
            s.Message.AddRange(tmp.AsSpan(0, n));
            // Gather the rest of a burst, then treat a trailing LF as the end of the message.
            while (s.Socket.Poll(30_000, SelectMode.SelectRead))
            {
                n = s.Socket.Receive(tmp);
                if (n == 0) break;
                s.Message.AddRange(tmp.AsSpan(0, n));
            }
            if (s.Message[^1] == (byte)'\n')
            {
                s.Message.RemoveAt(s.Message.Count - 1);
                return VI_SUCCESS;
            }
        }
    }

    [UnmanagedCallersOnly(EntryPoint = "viClear")]
    public static int Clear(uint vi)
    {
        var s = Get(vi);
        if (s is null) return VI_ERROR_INV_OBJECT;
        s.Message.Clear();
        var tmp = new byte[65536];
        while (s.Socket.Available > 0) s.Socket.Receive(tmp);
        return VI_SUCCESS;
    }

    [UnmanagedCallersOnly(EntryPoint = "viFindRsrc")]
    public static int FindRsrc(uint rm, byte* expr, uint* list, uint* count, byte* desc)
    {
        string e = (Marshal.PtrToStringAnsi((nint)expr) ?? "").ToUpperInvariant();
        if (!(e.StartsWith("?*") || e.StartsWith("GPIB"))) return VI_ERROR_RSRC_NFOUND;
        WriteString(desc, "GPIB0::22::INSTR");
        *list = FIND_LIST;
        *count = 1;
        return VI_SUCCESS;
    }

    [UnmanagedCallersOnly(EntryPoint = "viFindNext")]
    public static int FindNext(uint list, byte* desc) => VI_ERROR_RSRC_NFOUND;

    [UnmanagedCallersOnly(EntryPoint = "viStatusDesc")]
    public static int StatusDesc(uint vi, int status, byte* desc)
    {
        WriteString(desc, status == VI_ERROR_TMO ? "Timeout expired before operation completed." : $"FakeVisa status 0x{status:X8}");
        return VI_SUCCESS;
    }

    private static void WriteString(byte* dst, string s)
    {
        var bytes = Encoding.ASCII.GetBytes(s);
        int n = Math.Min(bytes.Length, 255);
        for (int i = 0; i < n; i++) dst[i] = bytes[i];
        dst[n] = 0;
    }
}

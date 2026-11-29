using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text;

namespace ScpiIde.Host;

/// <summary>Owns all open instrument connections (TCP and VISA) and serializes I/O per connection.</summary>
public sealed class SessionManager
{
    private static readonly Encoding Enc = Encoding.Latin1;
    private readonly ConcurrentDictionary<int, InstrumentSession> _sessions = new();
    private int _nextHandle;

    /// <summary>(handle, direction "tx"/"rx"/"info"/"err", text, byteCount, elapsedMs)</summary>
    public event Action<int, string, string, int, double>? IoLogged;

    /// <summary>
    /// Opens a connection. An address containing "::" is a VISA resource (e.g. "GPIB0::22::INSTR");
    /// anything else is a host name / IP for a raw TCP socket on <paramref name="port"/>.
    /// </summary>
    public async Task<object> ConnectAsync(string address, int port, int timeoutMs)
    {
        int handle = Interlocked.Increment(ref _nextHandle);
        InstrumentSession session = IsVisaResource(address)
            ? await VisaSession.OpenAsync(handle, address.Trim(), timeoutMs)
            : await TcpSession.ConnectAsync(handle, address.Trim(), port, timeoutMs);
        _sessions[handle] = session;
        IoLogged?.Invoke(handle, "info", $"connected {session.Name}", 0, 0);
        return new { handle, name = session.Name, kind = session.Kind };
    }

    public static bool IsVisaResource(string address) => address.Contains("::");

    public async Task WriteAsync(int handle, string text, int timeoutMs)
    {
        var s = Get(handle);
        await s.Lock.WaitAsync();
        try { await SendAsync(s, text, timeoutMs); }
        finally { s.Lock.Release(); }
    }

    public async Task<string> ReadLineAsync(int handle, int timeoutMs)
    {
        var s = Get(handle);
        await s.Lock.WaitAsync();
        try { return await ReceiveLineAsync(s, timeoutMs); }
        finally { s.Lock.Release(); }
    }

    /// <summary>Write a command then read one response line, atomically with respect to other callers.</summary>
    public async Task<string> QueryAsync(int handle, string text, int timeoutMs)
    {
        var s = Get(handle);
        await s.Lock.WaitAsync();
        try
        {
            await SendAsync(s, text, timeoutMs);
            return await ReceiveLineAsync(s, timeoutMs);
        }
        finally { s.Lock.Release(); }
    }

    public async Task<string> QueryBlockAsync(int handle, string? text, int timeoutMs)
    {
        var s = Get(handle);
        await s.Lock.WaitAsync();
        try
        {
            if (!string.IsNullOrEmpty(text)) await SendAsync(s, text, timeoutMs);
            var sw = Stopwatch.StartNew();
            var data = await s.ReadBlockAsync(timeoutMs);
            IoLogged?.Invoke(handle, "rx", $"<binary block {data.Length} bytes>", data.Length, sw.Elapsed.TotalMilliseconds);
            return Convert.ToBase64String(data);
        }
        finally { s.Lock.Release(); }
    }

    public async Task<int> ClearAsync(int handle)
    {
        var s = Get(handle);
        await s.Lock.WaitAsync();
        try { return await Task.Run(s.Clear); }
        finally { s.Lock.Release(); }
    }

    public void Close(int handle)
    {
        if (_sessions.TryRemove(handle, out var s))
        {
            s.Dispose();
            IoLogged?.Invoke(handle, "info", $"closed {s.Name}", 0, 0);
        }
    }

    public void CloseAll()
    {
        foreach (var h in _sessions.Keys.ToArray()) Close(h);
    }

    public object List() =>
        _sessions.Values.Select(s => new { handle = s.Handle, name = s.Name, kind = s.Kind }).ToArray();

    /// <summary>Reports a failed operation in the IO log.</summary>
    public void LogError(int handle, string message) => IoLogged?.Invoke(handle, "err", message, 0, 0);

    private async Task SendAsync(InstrumentSession s, string text, int timeoutMs)
    {
        var bytes = Enc.GetBytes(text);
        var sw = Stopwatch.StartNew();
        await s.WriteAsync(bytes, timeoutMs);
        IoLogged?.Invoke(s.Handle, "tx", text.TrimEnd('\r', '\n'), bytes.Length, sw.Elapsed.TotalMilliseconds);
    }

    private async Task<string> ReceiveLineAsync(InstrumentSession s, int timeoutMs)
    {
        var sw = Stopwatch.StartNew();
        var line = await s.ReadLineAsync((byte)'\n', timeoutMs);
        IoLogged?.Invoke(s.Handle, "rx", line, line.Length, sw.Elapsed.TotalMilliseconds);
        return line;
    }

    private InstrumentSession Get(int handle) =>
        _sessions.TryGetValue(handle, out var s) ? s : throw new InvalidOperationException($"接続ハンドル {handle} は存在しません (既に閉じられています)");
}

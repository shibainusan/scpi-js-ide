using System.Collections.Concurrent;
using System.Net.Sockets;
using System.Text;

namespace ScpiIde.Host;

/// <summary>One raw-socket (SCPI over TCP, e.g. port 5025) connection.</summary>
public sealed class TcpSession : IDisposable
{
    private static readonly Encoding Enc = Encoding.Latin1;

    private readonly TcpClient _client;
    private readonly NetworkStream _stream;
    private readonly byte[] _chunk = new byte[64 * 1024];
    private readonly List<byte> _pending = new();   // bytes received but not yet consumed

    public int Handle { get; }
    public string Host { get; }
    public int Port { get; }
    public SemaphoreSlim Lock { get; } = new(1, 1);

    private TcpSession(int handle, string host, int port, TcpClient client)
    {
        Handle = handle;
        Host = host;
        Port = port;
        _client = client;
        _stream = client.GetStream();
    }

    public static async Task<TcpSession> ConnectAsync(int handle, string host, int port, int timeoutMs)
    {
        var client = new TcpClient { NoDelay = true };
        using var cts = new CancellationTokenSource(timeoutMs);
        try
        {
            await client.ConnectAsync(host, port, cts.Token);
        }
        catch (OperationCanceledException)
        {
            client.Dispose();
            throw new TimeoutException($"接続タイムアウト: {host}:{port}");
        }
        catch
        {
            client.Dispose();
            throw;
        }
        return new TcpSession(handle, host, port, client);
    }

    public async Task WriteAsync(byte[] data, int timeoutMs)
    {
        using var cts = new CancellationTokenSource(timeoutMs);
        try
        {
            await _stream.WriteAsync(data, cts.Token);
            await _stream.FlushAsync(cts.Token);
        }
        catch (OperationCanceledException)
        {
            throw new TimeoutException("送信タイムアウト");
        }
    }

    /// <summary>Reads until <paramref name="terminator"/> (LF by default). Strips trailing CR/LF.</summary>
    public async Task<string> ReadLineAsync(byte terminator, int timeoutMs)
    {
        using var cts = new CancellationTokenSource(timeoutMs);
        while (true)
        {
            int idx = _pending.IndexOf(terminator);
            if (idx >= 0)
            {
                var line = _pending.GetRange(0, idx).ToArray();
                _pending.RemoveRange(0, idx + 1);
                return Enc.GetString(line).TrimEnd('\r', '\n');
            }
            await FillAsync(cts.Token, "受信タイムアウト");
        }
    }

    /// <summary>Reads an IEEE 488.2 definite-length block (#NLLLL&lt;data&gt;) or an indefinite block (#0...LF).</summary>
    public async Task<byte[]> ReadBlockAsync(int timeoutMs)
    {
        using var cts = new CancellationTokenSource(timeoutMs);
        const string err = "バイナリブロック受信タイムアウト";

        // Skip leading whitespace, then require '#'.
        while (true)
        {
            while (_pending.Count > 0 && (_pending[0] == (byte)' ' || _pending[0] == (byte)'\r' || _pending[0] == (byte)'\n'))
                _pending.RemoveAt(0);
            if (_pending.Count >= 2) break;
            await FillAsync(cts.Token, err);
        }
        if (_pending[0] != (byte)'#')
        {
            // Not a block: return the text line so the caller sees what the instrument said.
            string line = await ReadLineAsync((byte)'\n', timeoutMs);
            throw new InvalidDataException("バイナリブロックではありません: " + Truncate(line, 200));
        }

        int nDigits = _pending[1] - (byte)'0';
        if (nDigits < 0 || nDigits > 9) throw new InvalidDataException("不正なブロックヘッダ");

        if (nDigits == 0)
        {
            // Indefinite length: data until LF (END).
            _pending.RemoveRange(0, 2);
            int idx;
            while ((idx = _pending.LastIndexOf((byte)'\n')) < 0) await FillAsync(cts.Token, err);
            var data = _pending.GetRange(0, idx).ToArray();
            _pending.RemoveRange(0, idx + 1);
            return data;
        }

        while (_pending.Count < 2 + nDigits) await FillAsync(cts.Token, err);
        string lenText = Enc.GetString(_pending.GetRange(2, nDigits).ToArray());
        if (!long.TryParse(lenText, out long len) || len < 0 || len > int.MaxValue)
            throw new InvalidDataException("不正なブロック長: " + lenText);
        _pending.RemoveRange(0, 2 + nDigits);

        while (_pending.Count < len) await FillAsync(cts.Token, err);
        var block = _pending.GetRange(0, (int)len).ToArray();
        _pending.RemoveRange(0, (int)len);

        // Consume the trailing terminator if it arrives promptly.
        try
        {
            using var shortCts = new CancellationTokenSource(Math.Min(timeoutMs, 200));
            while (_pending.Count == 0) await FillAsync(shortCts.Token, err);
        }
        catch (TimeoutException) { }
        if (_pending.Count > 0 && _pending[0] == (byte)'\r') _pending.RemoveAt(0);
        if (_pending.Count > 0 && _pending[0] == (byte)'\n') _pending.RemoveAt(0);
        return block;
    }

    /// <summary>Discards any buffered/unread input.</summary>
    public int Clear()
    {
        int n = _pending.Count;
        _pending.Clear();
        while (_client.Available > 0)
            n += _stream.Read(_chunk, 0, Math.Min(_chunk.Length, _client.Available));
        return n;
    }

    private async Task FillAsync(CancellationToken token, string timeoutMessage)
    {
        int n;
        try
        {
            n = await _stream.ReadAsync(_chunk, token);
        }
        catch (OperationCanceledException)
        {
            throw new TimeoutException(timeoutMessage);
        }
        if (n == 0) throw new IOException("測定器が接続を閉じました");
        for (int i = 0; i < n; i++) _pending.Add(_chunk[i]);
    }

    private static string Truncate(string s, int max) => s.Length <= max ? s : s[..max] + "…";

    public void Dispose()
    {
        _stream.Dispose();
        _client.Dispose();
        Lock.Dispose();
    }
}

public sealed class TcpSessionManager
{
    private static readonly Encoding Enc = Encoding.Latin1;
    private readonly ConcurrentDictionary<int, TcpSession> _sessions = new();
    private int _nextHandle;

    /// <summary>(handle, direction "tx"/"rx"/"info"/"err", text, byteCount, elapsedMs)</summary>
    public event Action<int, string, string, int, double>? IoLogged;

    public async Task<object> ConnectAsync(string host, int port, int timeoutMs)
    {
        int handle = Interlocked.Increment(ref _nextHandle);
        var session = await TcpSession.ConnectAsync(handle, host, port, timeoutMs);
        _sessions[handle] = session;
        IoLogged?.Invoke(handle, "info", $"connected {host}:{port}", 0, 0);
        return new { handle, host, port };
    }

    public async Task WriteAsync(int handle, string text, int timeoutMs)
    {
        var s = Get(handle);
        await s.Lock.WaitAsync();
        try
        {
            var bytes = Enc.GetBytes(text);
            var sw = System.Diagnostics.Stopwatch.StartNew();
            await s.WriteAsync(bytes, timeoutMs);
            IoLogged?.Invoke(handle, "tx", text.TrimEnd('\r', '\n'), bytes.Length, sw.Elapsed.TotalMilliseconds);
        }
        finally { s.Lock.Release(); }
    }

    public async Task<string> ReadLineAsync(int handle, int timeoutMs)
    {
        var s = Get(handle);
        await s.Lock.WaitAsync();
        try
        {
            var sw = System.Diagnostics.Stopwatch.StartNew();
            var line = await s.ReadLineAsync((byte)'\n', timeoutMs);
            IoLogged?.Invoke(handle, "rx", line, line.Length, sw.Elapsed.TotalMilliseconds);
            return line;
        }
        finally { s.Lock.Release(); }
    }

    /// <summary>Write a command then read one response line, atomically with respect to other callers.</summary>
    public async Task<string> QueryAsync(int handle, string text, int timeoutMs)
    {
        var s = Get(handle);
        await s.Lock.WaitAsync();
        try
        {
            var bytes = Enc.GetBytes(text);
            var sw = System.Diagnostics.Stopwatch.StartNew();
            await s.WriteAsync(bytes, timeoutMs);
            IoLogged?.Invoke(handle, "tx", text.TrimEnd('\r', '\n'), bytes.Length, sw.Elapsed.TotalMilliseconds);
            sw.Restart();
            var line = await s.ReadLineAsync((byte)'\n', timeoutMs);
            IoLogged?.Invoke(handle, "rx", line, line.Length, sw.Elapsed.TotalMilliseconds);
            return line;
        }
        finally { s.Lock.Release(); }
    }

    public async Task<string> QueryBlockAsync(int handle, string? text, int timeoutMs)
    {
        var s = Get(handle);
        await s.Lock.WaitAsync();
        try
        {
            var sw = System.Diagnostics.Stopwatch.StartNew();
            if (!string.IsNullOrEmpty(text))
            {
                var bytes = Enc.GetBytes(text);
                await s.WriteAsync(bytes, timeoutMs);
                IoLogged?.Invoke(handle, "tx", text.TrimEnd('\r', '\n'), bytes.Length, sw.Elapsed.TotalMilliseconds);
                sw.Restart();
            }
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
        try { return s.Clear(); }
        finally { s.Lock.Release(); }
    }

    public void Close(int handle)
    {
        if (_sessions.TryRemove(handle, out var s))
        {
            s.Dispose();
            IoLogged?.Invoke(handle, "info", $"closed {s.Host}:{s.Port}", 0, 0);
        }
    }

    public void CloseAll()
    {
        foreach (var h in _sessions.Keys.ToArray()) Close(h);
    }

    public object List() =>
        _sessions.Values.Select(s => new { handle = s.Handle, host = s.Host, port = s.Port }).ToArray();

    private TcpSession Get(int handle) =>
        _sessions.TryGetValue(handle, out var s) ? s : throw new InvalidOperationException($"接続ハンドル {handle} は存在しません (既に閉じられています)");

    /// <summary>Reports a failed operation in the IO log.</summary>
    public void LogError(int handle, string message) => IoLogged?.Invoke(handle, "err", message, 0, 0);
}

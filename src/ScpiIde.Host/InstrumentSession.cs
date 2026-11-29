using System.Net.Sockets;
using System.Text;

namespace ScpiIde.Host;

/// <summary>
/// One instrument connection. Subclasses provide the raw byte transport;
/// this class does the SCPI framing (response lines, IEEE 488.2 blocks) on top of it.
/// </summary>
public abstract class InstrumentSession : IDisposable
{
    protected static readonly Encoding Enc = Encoding.Latin1;

    private readonly byte[] _chunk = new byte[64 * 1024];
    private readonly List<byte> _pending = new();   // bytes received but not yet consumed
    private bool _lastEnd;                          // last chunk ended a message (GPIB EOI / USB EOM)

    public int Handle { get; }
    /// <summary>Display name: "host:port" or a VISA resource string.</summary>
    public string Name { get; }
    public abstract string Kind { get; }
    public SemaphoreSlim Lock { get; } = new(1, 1);

    protected InstrumentSession(int handle, string name)
    {
        Handle = handle;
        Name = name;
    }

    public abstract Task WriteAsync(byte[] data, int timeoutMs);

    /// <summary>
    /// Reads whatever is available (at least 1 byte). <c>end</c> is true when the chunk finished
    /// a message (EOI/END), which lets a response without a trailing LF still terminate a line.
    /// Throws <see cref="TimeoutException"/> on timeout.
    /// </summary>
    protected abstract Task<(int count, bool end)> ReadChunkAsync(byte[] buffer, int timeoutMs);

    /// <summary>Drops input the transport has buffered. Returns the number of bytes dropped if known.</summary>
    protected abstract int DiscardInput();

    /// <summary>Reads until <paramref name="terminator"/> (LF by default). Strips trailing CR/LF.</summary>
    public async Task<string> ReadLineAsync(byte terminator, int timeoutMs)
    {
        long deadline = Environment.TickCount64 + timeoutMs;
        while (true)
        {
            int idx = _pending.IndexOf(terminator);
            if (idx >= 0)
            {
                var line = _pending.GetRange(0, idx).ToArray();
                _pending.RemoveRange(0, idx + 1);
                return Enc.GetString(line).TrimEnd('\r', '\n');
            }
            await FillAsync(deadline, "受信タイムアウト");
        }
    }

    /// <summary>Reads an IEEE 488.2 definite-length block (#NLLLL&lt;data&gt;) or an indefinite block (#0...LF).</summary>
    public async Task<byte[]> ReadBlockAsync(int timeoutMs)
    {
        long deadline = Environment.TickCount64 + timeoutMs;
        const string err = "バイナリブロック受信タイムアウト";

        // Skip leading whitespace, then require '#'.
        while (true)
        {
            while (_pending.Count > 0 && (_pending[0] == (byte)' ' || _pending[0] == (byte)'\r' || _pending[0] == (byte)'\n'))
                _pending.RemoveAt(0);
            if (_pending.Count >= 2) break;
            await FillAsync(deadline, err);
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
            while ((idx = _pending.LastIndexOf((byte)'\n')) < 0) await FillAsync(deadline, err);
            var data = _pending.GetRange(0, idx).ToArray();
            _pending.RemoveRange(0, idx + 1);
            return data;
        }

        while (_pending.Count < 2 + nDigits) await FillAsync(deadline, err);
        string lenText = Enc.GetString(_pending.GetRange(2, nDigits).ToArray());
        if (!long.TryParse(lenText, out long len) || len < 0 || len > int.MaxValue)
            throw new InvalidDataException("不正なブロック長: " + lenText);
        _pending.RemoveRange(0, 2 + nDigits);

        while (_pending.Count < len) await FillAsync(deadline, err);
        var block = _pending.GetRange(0, (int)len).ToArray();
        _pending.RemoveRange(0, (int)len);

        // Consume the trailing terminator if it arrives promptly
        // (not needed when the message already ended with EOI).
        if (_pending.Count == 0 && !_lastEnd)
        {
            try { await FillAsync(Environment.TickCount64 + Math.Min(timeoutMs, 200), err); }
            catch (TimeoutException) { }
        }
        if (_pending.Count > 0 && _pending[0] == (byte)'\r') _pending.RemoveAt(0);
        if (_pending.Count > 0 && _pending[0] == (byte)'\n') _pending.RemoveAt(0);
        return block;
    }

    /// <summary>Discards any buffered/unread input.</summary>
    public int Clear()
    {
        int n = _pending.Count;
        _pending.Clear();
        _lastEnd = false;
        return n + DiscardInput();
    }

    private async Task FillAsync(long deadline, string timeoutMessage)
    {
        int left = (int)Math.Max(0, deadline - Environment.TickCount64);
        if (left == 0) throw new TimeoutException(timeoutMessage);
        int n;
        bool end;
        try
        {
            (n, end) = await ReadChunkAsync(_chunk, left);
        }
        catch (TimeoutException)
        {
            throw new TimeoutException(timeoutMessage);
        }
        for (int i = 0; i < n; i++) _pending.Add(_chunk[i]);
        // A message ended by EOI without LF still counts as a complete response line.
        if (end && (n == 0 || _chunk[n - 1] != (byte)'\n')) _pending.Add((byte)'\n');
        _lastEnd = end;
    }

    private static string Truncate(string s, int max) => s.Length <= max ? s : s[..max] + "…";

    public virtual void Dispose() => Lock.Dispose();
}

/// <summary>One raw-socket (SCPI over TCP, e.g. port 5025) connection.</summary>
public sealed class TcpSession : InstrumentSession
{
    private readonly TcpClient _client;
    private readonly NetworkStream _stream;

    public override string Kind => "tcp";

    private TcpSession(int handle, string host, int port, TcpClient client) : base(handle, $"{host}:{port}")
    {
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

    public override async Task WriteAsync(byte[] data, int timeoutMs)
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

    protected override async Task<(int count, bool end)> ReadChunkAsync(byte[] buffer, int timeoutMs)
    {
        using var cts = new CancellationTokenSource(timeoutMs);
        int n;
        try
        {
            n = await _stream.ReadAsync(buffer, cts.Token);
        }
        catch (OperationCanceledException)
        {
            throw new TimeoutException();
        }
        if (n == 0) throw new IOException("測定器が接続を閉じました");
        return (n, false);   // a TCP byte stream has no message boundaries
    }

    protected override int DiscardInput()
    {
        int n = 0;
        var buf = new byte[64 * 1024];
        while (_client.Available > 0)
            n += _stream.Read(buf, 0, Math.Min(buf.Length, _client.Available));
        return n;
    }

    public override void Dispose()
    {
        _stream.Dispose();
        _client.Dispose();
        base.Dispose();
    }
}

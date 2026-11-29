using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Web.WebView2.Core;

namespace ScpiIde.Host;

/// <summary>
/// JSON-RPC-like bridge between the page and the host.
/// Page → host : {"id": 1, "op": "io.query", "args": {...}}
/// Host → page : {"id": 1, "ok": true, "result": ...} | {"id": 1, "ok": false, "error": "..."}
/// Host → page (push): {"event": "io", ...}
/// </summary>
public sealed class Bridge
{
    private static readonly JsonSerializerOptions JsonOpts = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    private readonly CoreWebView2 _core;
    private readonly SessionManager _io;
    private readonly Control _ui;
    private readonly FileService _files;

    public Bridge(CoreWebView2 core, SessionManager io, Form owner)
    {
        _core = core;
        _io = io;
        _ui = owner;
        _files = new FileService(owner);
        _core.WebMessageReceived += OnMessage;
        _io.IoLogged += (handle, dir, text, bytes, ms) =>
            Post(new { @event = "io", handle, dir, text, bytes, ms, time = DateTime.Now.ToString("HH:mm:ss.fff") });
    }

    private async void OnMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        JsonNode? msg;
        try { msg = JsonNode.Parse(e.WebMessageAsJson); }
        catch { return; }
        if (msg is null) return;

        var id = msg["id"]?.GetValue<int>() ?? 0;
        var op = msg["op"]?.GetValue<string>() ?? "";
        var args = msg["args"] as JsonObject ?? new JsonObject();
        try
        {
            object? result = await DispatchAsync(op, args);
            Post(new { id, ok = true, result });
        }
        catch (Exception ex)
        {
            var h = args["handle"]?.GetValue<int>() ?? 0;
            if (op.StartsWith("io.")) _io.LogError(h, $"{op}: {ex.Message}");
            Post(new { id, ok = false, error = ex.Message, kind = ex.GetType().Name });
        }
    }

    private async Task<object?> DispatchAsync(string op, JsonObject a)
    {
        int Handle() => a["handle"]?.GetValue<int>() ?? throw new ArgumentException("handle が必要です");
        int Timeout() => a["timeout"]?.GetValue<int>() ?? 5000;
        string Str(string name) => a[name]?.GetValue<string>() ?? throw new ArgumentException($"{name} が必要です");
        string? OptStr(string name) => a[name]?.GetValue<string>();

        switch (op)
        {
            case "io.connect":
                return await _io.ConnectAsync(Str("address"), a["port"]?.GetValue<int>() ?? 5025, Timeout());
            case "io.write":
                await _io.WriteAsync(Handle(), Str("data"), Timeout());
                return null;
            case "io.read":
                return await _io.ReadLineAsync(Handle(), Timeout());
            case "io.query":
                return await _io.QueryAsync(Handle(), Str("data"), Timeout());
            case "io.queryBlock":
                return await _io.QueryBlockAsync(Handle(), OptStr("data"), Timeout());
            case "io.clear":
                return await _io.ClearAsync(Handle());
            case "io.close":
                _io.Close(Handle());
                return null;
            case "io.closeAll":
                _io.CloseAll();
                return null;
            case "io.list":
                return _io.List();

            case "visa.info":
                return await Task.Run(() => new { available = Visa.IsAvailable, library = Visa.LibraryName });
            case "visa.find":
                var expr = OptStr("expr") ?? "?*INSTR";
                return await Task.Run(() => Visa.Find(expr));

            case "file.open":
                return _files.Open(OptStr("filter"));
            case "file.save":
                return _files.Save(OptStr("path"), Str("content"), OptStr("suggestedName"), OptStr("filter"));
            case "file.read":
                return _files.Read(Str("path"));

            case "app.info":
                return new { version = typeof(Bridge).Assembly.GetName().Version?.ToString(), host = "WebView2" };

            default:
                throw new NotSupportedException($"未知の操作: {op}");
        }
    }

    private void Post(object payload)
    {
        var json = JsonSerializer.Serialize(payload, JsonOpts);
        if (_ui.IsDisposed) return;
        if (_ui.InvokeRequired) _ui.BeginInvoke(() => SafePost(json));
        else SafePost(json);
    }

    private void SafePost(string json)
    {
        try { _core.PostWebMessageAsJson(json); }
        catch (InvalidOperationException) { /* WebView closing */ }
    }
}

public sealed class FileService
{
    private const string ScriptFilter = "JavaScript (*.js)|*.js|すべてのファイル (*.*)|*.*";
    private readonly IWin32Window _owner;

    public FileService(IWin32Window owner) => _owner = owner;

    /// <summary>Shows an open dialog. Returns null if cancelled.</summary>
    public object? Open(string? filter)
    {
        using var dlg = new OpenFileDialog { Filter = filter ?? ScriptFilter };
        if (dlg.ShowDialog(_owner) != DialogResult.OK) return null;
        return new { path = dlg.FileName, name = Path.GetFileName(dlg.FileName), content = File.ReadAllText(dlg.FileName, Encoding.UTF8) };
    }

    public object Read(string path) =>
        new { path, name = Path.GetFileName(path), content = File.ReadAllText(path, Encoding.UTF8) };

    /// <summary>Saves to <paramref name="path"/>, or asks for a path when it is null. Returns null if cancelled.</summary>
    public object? Save(string? path, string content, string? suggestedName, string? filter)
    {
        if (string.IsNullOrEmpty(path))
        {
            using var dlg = new SaveFileDialog { Filter = filter ?? ScriptFilter, FileName = suggestedName ?? "script.js" };
            if (dlg.ShowDialog(_owner) != DialogResult.OK) return null;
            path = dlg.FileName;
        }
        File.WriteAllText(path, content, new UTF8Encoding(false));
        return new { path, name = Path.GetFileName(path) };
    }
}

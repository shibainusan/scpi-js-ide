using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace ScpiIde.Host;

public sealed class MainForm : Form
{
    private const string Origin = "https://app.local";

    private static readonly Dictionary<string, string> MimeTypes = new(StringComparer.OrdinalIgnoreCase)
    {
        [".html"] = "text/html; charset=utf-8",
        [".js"] = "text/javascript; charset=utf-8",
        [".mjs"] = "text/javascript; charset=utf-8",
        [".css"] = "text/css; charset=utf-8",
        [".json"] = "application/json; charset=utf-8",
        [".svg"] = "image/svg+xml",
        [".png"] = "image/png",
        [".ico"] = "image/x-icon",
        [".ttf"] = "font/ttf",
        [".woff"] = "font/woff",
        [".woff2"] = "font/woff2",
        [".d.ts"] = "text/plain; charset=utf-8",
    };

    private readonly WebView2 _web = new() { Dock = DockStyle.Fill };
    private readonly SessionManager _io = new();
    private readonly string _wwwroot = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "wwwroot"));
    private Bridge? _bridge;

    public MainForm()
    {
        Text = "SCPI.js IDE";
        Width = 1400;
        Height = 900;
        StartPosition = FormStartPosition.CenterScreen;
        Controls.Add(_web);
        Load += async (_, _) => await InitAsync();
        FormClosed += (_, _) => _io.CloseAll();
    }

    private async Task InitAsync()
    {
        try
        {
            var options = new CoreWebView2EnvironmentOptions();
            // Developer aid: SCPIIDE_CDP_PORT=9222 exposes the Chrome DevTools Protocol for automated checks.
            // It also uses a separate profile so tests never touch the user's saved script/settings.
            var cdp = Environment.GetEnvironmentVariable("SCPIIDE_CDP_PORT");
            bool devMode = int.TryParse(cdp, out var cdpPort);
            if (devMode)
                options.AdditionalBrowserArguments = $"--remote-debugging-port={cdpPort}";
            var dataDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ScpiIde",
                devMode ? $"WebView2-dev{cdpPort}" : "WebView2");
            var env = await CoreWebView2Environment.CreateAsync(null, dataDir, options);
            await _web.EnsureCoreWebView2Async(env);

            var core = _web.CoreWebView2;
            // Serve wwwroot ourselves so we can add COOP/COEP headers:
            // the debugger needs SharedArrayBuffer (crossOriginIsolated) to pause the script worker.
            core.AddWebResourceRequestedFilter(Origin + "/*", CoreWebView2WebResourceContext.All);
            core.WebResourceRequested += (_, e) => e.Response = Serve(env, e.Request.Uri);

            core.Settings.AreDefaultContextMenusEnabled = true;
            core.Settings.IsStatusBarEnabled = false;
            // F5 / Ctrl+R etc. must reach the page (debugger shortcuts) instead of reloading it.
            core.Settings.AreBrowserAcceleratorKeysEnabled = false;
            core.Settings.AreDevToolsEnabled = true;
            core.DocumentTitleChanged += (_, _) => Text = core.DocumentTitle;

            _bridge = new Bridge(core, _io, this);
            core.Navigate(Origin + "/index.html");
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, "WebView2 の初期化に失敗しました:\n" + ex.Message, "SCPI.js IDE",
                MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
        }
    }

    private CoreWebView2WebResourceResponse Serve(CoreWebView2Environment env, string uri)
    {
        const string isolation =
            "Cross-Origin-Opener-Policy: same-origin\r\n" +
            "Cross-Origin-Embedder-Policy: require-corp\r\n" +
            "Cross-Origin-Resource-Policy: same-origin\r\n" +
            "Cache-Control: no-cache\r\n";

        var path = Uri.UnescapeDataString(new Uri(uri).AbsolutePath).TrimStart('/');
        if (path.Length == 0) path = "index.html";
        var full = Path.GetFullPath(Path.Combine(_wwwroot, path));

        if (!full.StartsWith(_wwwroot + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) || !File.Exists(full))
            return env.CreateWebResourceResponse(null, 404, "Not Found", isolation);

        var ext = full.EndsWith(".d.ts", StringComparison.OrdinalIgnoreCase) ? ".d.ts" : Path.GetExtension(full);
        var mime = MimeTypes.GetValueOrDefault(ext, "application/octet-stream");
        var stream = new MemoryStream(File.ReadAllBytes(full));
        return env.CreateWebResourceResponse(stream, 200, "OK", isolation + $"Content-Type: {mime}\r\n");
    }
}

using System.IO.Compression;

namespace ScpiIde.Host;

/// <summary>
/// The page's files. Uses the wwwroot folder next to the exe when present (dev builds),
/// otherwise the wwwroot.zip embedded in the assembly (single-file release builds).
/// </summary>
public sealed class WebContent
{
    private readonly string? _root;
    private readonly Dictionary<string, byte[]>? _zip;

    public string Source { get; }

    public WebContent()
    {
        var dir = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "wwwroot"));
        if (Directory.Exists(dir))
        {
            _root = dir;
            Source = dir;
            return;
        }

        using var stream = typeof(WebContent).Assembly.GetManifestResourceStream("wwwroot.zip")
            ?? throw new FileNotFoundException("wwwroot が見つかりません (フォルダも埋め込みリソースもありません)");
        using var archive = new ZipArchive(stream, ZipArchiveMode.Read);
        _zip = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase);
        foreach (var entry in archive.Entries)
        {
            if (entry.FullName.EndsWith('/')) continue;   // directory entry
            using var s = entry.Open();
            using var ms = new MemoryStream((int)entry.Length);
            s.CopyTo(ms);
            _zip[Normalize(entry.FullName)] = ms.ToArray();
        }
        Source = "embedded wwwroot.zip";
    }

    /// <summary>Returns the file at <paramref name="path"/> (relative, '/'-separated), or null.</summary>
    public byte[]? Read(string path)
    {
        path = Normalize(path);
        if (path.Length == 0 || path.Split('/').Any(p => p is "" or "." or "..")) return null;

        if (_zip is not null) return _zip.GetValueOrDefault(path);

        var full = Path.GetFullPath(Path.Combine(_root!, path));
        if (!full.StartsWith(_root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) || !File.Exists(full))
            return null;
        return File.ReadAllBytes(full);
    }

    private static string Normalize(string path) => path.Replace('\\', '/').TrimStart('/');
}

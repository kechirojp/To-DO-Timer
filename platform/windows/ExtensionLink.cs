using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Win32;

namespace TodoTimer;

// Connects the Chrome and Edge extension in ../browser to this app through native messaging,
// the way a browser starts a local program and talks to it. Everything is written for the current Windows user only.
internal static class ExtensionLink
{
    // Fixed by the public key in browser/manifest.json, the same in Chrome and Edge.
    internal const string Id="lelgailnkkchbanhmfbpjgdcmhliblml";
    private const string Host="jp.todotimer.focus";
    private static readonly (string Browser,string Key)[] Browsers=[
        ("Chrome",@"Software\Google\Chrome\NativeMessagingHosts\"+Host),
        ("Edge",@"Software\Microsoft\Edge\NativeMessagingHosts\"+Host)];
    private static string Manifest(string browser)=>Path.Combine(WindowsBridge.Data,Host+"-"+browser+".json");
    private static string Seen=>Path.Combine(WindowsBridge.Data,"extension.json");
    private static string Folder=>Path.Combine(AppContext.BaseDirectory,"browser");

    private static bool Registered()
    {
        foreach (var (_,path) in Browsers)
        {
            using var key=Registry.CurrentUser.OpenSubKey(path);
            if (key is not null) return true;
        }
        return false;
    }

    internal static void Register()
    {
        // Under "dotnet run" the process is dotnet.exe, which the browser must not be told to start.
        if (string.Equals(Path.GetFileNameWithoutExtension(Environment.ProcessPath),"dotnet",StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("extensionDevRun"); // A message key, shown by the page in its language.
        Directory.CreateDirectory(WindowsBridge.Data);
        foreach (var (browser,path) in Browsers)
        {
            var manifest=Manifest(browser);
            WindowsBridge.Store(manifest,new JsonObject {
                ["name"]=Host, ["description"]="To DO Timer", ["path"]=Environment.ProcessPath, ["type"]="stdio",
                ["allowed_origins"]=new JsonArray("chrome-extension://"+Id+"/")
            });
            using var key=Registry.CurrentUser.CreateSubKey(path);
            key.SetValue("",manifest);
        }
    }

    // Moving or updating the app changes its path, so an existing registration is rewritten at start. None is created.
    // Any failure here is left for the next start: the browser link must never stop the app from opening.
    internal static void Refresh()
    {
        try
        {
            if (!Registered()) return;
            foreach (var (browser,_) in Browsers)
            {
                var manifest=Manifest(browser);
                var path=File.Exists(manifest)?JsonNode.Parse(File.ReadAllText(manifest))?["path"]?.GetValue<string>():null;
                if (!string.Equals(path,Environment.ProcessPath,StringComparison.OrdinalIgnoreCase)) {Register();return;}
            }
        }
        catch (Exception) { }
    }

    // Each browser is removed on its own, so a failure with one still removes the other; failures are reported at the end.
    internal static void Remove()
    {
        var failed=false;
        foreach (var (browser,path) in Browsers)
        {
            try
            {
                Registry.CurrentUser.DeleteSubKeyTree(path,false);
                File.Delete(Manifest(browser));
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or System.Security.SecurityException) {failed=true;}
        }
        try {File.Delete(Seen);}
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) {failed=true;}
        if (failed) throw new InvalidOperationException("extensionRemovePartial");
    }

    // Written by the browser-started copy of the app each time the extension connects.
    internal static void MarkSeen()
    {
        try {WindowsBridge.Store(Seen,new JsonObject {["at"]=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()});}
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }

    internal static JsonObject State()
    {
        long seen=0;
        try {seen=File.Exists(Seen)?JsonNode.Parse(File.ReadAllText(Seen))?["at"]?.GetValue<long>()??0:0;}
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException or InvalidOperationException) { }
        return new JsonObject {["registered"]=Registered(),["seen"]=seen};
    }

    internal static JsonObject OpenFolder()
    {
        if (!Directory.Exists(Folder))
            throw new InvalidOperationException("extensionFolderMissing");
        Register();
        Process.Start(new ProcessStartInfo(Folder) {UseShellExecute=true});
        return State();
    }

    // chrome.exe and msedge.exe are found through the App Paths registry, so no install folder is assumed.
    internal static bool OpenPage(string? browser)
    {
        var (program,page)=browser=="edge"?("msedge.exe","edge://extensions"):("chrome.exe","chrome://extensions");
        try
        {
            Process.Start(new ProcessStartInfo(program,page) {UseShellExecute=true});
            return true;
        }
        catch (System.ComponentModel.Win32Exception) {return false;}
    }
}

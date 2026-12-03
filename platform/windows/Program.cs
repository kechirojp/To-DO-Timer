using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using TodoTimer;

internal static class Program
{
    [STAThread]
    private static void Main(string[] args)
    {
        if (args.Length>0 && Uri.TryCreate(args[0],UriKind.Absolute,out var caller) && caller.Scheme=="chrome-extension")
        {
            FocusHost.Run();
            return;
        }
        ApplicationConfiguration.Initialize();
        using var single = new Mutex(false, @"Local\ToDoTimerDesktop");
        var waiting=Stopwatch.StartNew();
        do
        {
            try
            {
                if (single.WaitOne(0)) break;
            }
            catch (AbandonedMutexException) { break; } // The previous process exited.
            if (ShowRunningTimer()) return;
            if (waiting.Elapsed>=TimeSpan.FromSeconds(5))
            {
                MessageBox.Show("起動中のタイマーが応答していません。少し待ってからもう一度開いてください。",TimerWindow.Caption);
                return;
            }
            Thread.Sleep(100); // The first launch can still be creating its window.
        } while (true);
        try
        {
            using var iconSource=typeof(Program).Assembly.GetManifestResourceStream("TodoTimer.AppIcon.ico");
            using var icon=iconSource is null ? null : new Icon(iconSource);
            using var window=new TimerWindow();
            if (icon is not null) window.Icon=icon;
            Application.Run(window);
        }
        finally { single.ReleaseMutex(); }
    }

    [DllImport("user32.dll",CharSet=CharSet.Unicode)]
    private static extern IntPtr FindWindowEx(IntPtr parent,IntPtr after,string? className,string title);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)]
    private static extern int GetClassName(IntPtr window,StringBuilder name,int length);
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr window,out int pid);
    [DllImport("user32.dll")]
    private static extern bool ShowWindowAsync(IntPtr window,int command);
    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll",EntryPoint="GetWindowLongW")]
    private static extern int GetWindowLong(IntPtr window,int index);
    [DllImport("user32.dll")]
    private static extern bool FlashWindow(IntPtr window,bool invert);
    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")]
    private static extern IntPtr GetLastActivePopup(IntPtr window);

    private static bool ShowRunningTimer()
    {
        using var current=Process.GetCurrentProcess();
        var className=new StringBuilder(256);
        var window=IntPtr.Zero;
        while ((window=FindWindowEx(IntPtr.Zero,window,null,TimerWindow.Caption))!=IntPtr.Zero)
        {
            const int extendedStyle=-20, toolWindow=0x80;
            if ((GetWindowLong(window,extendedStyle)&toolWindow)!=0) continue;
            GetClassName(window,className,className.Capacity);
            if (!className.ToString().StartsWith("WindowsForms10.Window.",StringComparison.Ordinal)) continue;
            GetWindowThreadProcessId(window,out var pid);
            try
            {
                using var candidate=Process.GetProcessById(pid);
                if (candidate.ProcessName!=current.ProcessName || candidate.SessionId!=current.SessionId) continue;
            }
            catch (ArgumentException) { continue; } // The window closed during lookup.
            catch (InvalidOperationException) { continue; }
            const int show=5, restore=9;
            if (!ShowWindowAsync(window,IsIconic(window)?restore:show)) continue;
            if (!SpinWait.SpinUntil(()=>IsWindowVisible(window)&&!IsIconic(window),250)) continue;
            var popup=GetLastActivePopup(window);
            var target=IsWindowVisible(popup)?popup:window;
            if (!SetForegroundWindow(target)) FlashWindow(window,true);
            return true;
        }
        return false;
    }
}

internal sealed class TimerWindow : Form
{
    internal const string Caption="To DO Timer";
    private readonly WebView2 web = new() { Dock=DockStyle.Fill };
    private WindowsBridge? bridge;
    private const string AppPage = "https://todo-timer.invalid/index.html";
    private readonly System.Windows.Forms.Timer finishClock = new() { Interval=1000 };
    private long finishAt, firedAt;
    private JsonNode? finishText;
    private NotifyIcon? finishIcon;

    internal TimerWindow()
    {
        Text=Caption;
        ClientSize=new(1120,790);
        MinimumSize=new(420,515);
        StartPosition=FormStartPosition.CenterScreen;
        Controls.Add(web);
        Shown += async (_,_) => await Initialize();
        Activated += (_,_) => {
            // A pin set while the window was in the background can be missing its style; it is put back here.
            if (TopMost && (GetWindowLong(Handle,-20)&0x8)==0)
            {
                ReapplyTopmost();
            }
            if (finishIcon is not null) finishIcon.Visible=false; // Back at the timer, the tray icon is not needed.
            if (web.CoreWebView2 is not null) _=web.ExecuteScriptAsync("window.dispatchEvent(new Event('todoResume'))");
        };
        finishClock.Tick += (_,_) => {
            try { CheckFinish(); }
            catch (Exception error) when (error is InvalidOperationException or FormatException or ObjectDisposedException) { finishClock.Enabled=false; }
        };
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            finishClock.Dispose();
            pinWatch?.Dispose();
            finishIcon?.Dispose();
        }
        base.Dispose(disposing);
    }

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(IntPtr window,IntPtr after,int x,int y,int width,int height,uint flags);
    [DllImport("user32.dll",EntryPoint="GetWindowLongW")]
    private static extern int GetWindowLong(IntPtr window,int index);
    private System.Windows.Forms.Timer? pinWatch;

    // WORKAROUND(topmost-applicationicon): since the executable carries its own icon (ApplicationIcon), TopMost alone
    // often left the window without the always-on-top style right after start (1.8.0 testing, see ERROR_KNOWLEDGE_BASE.md).
    // The style is also set directly and checked for ten seconds. Windows can still ignore it for a window in the
    // background; Activated puts it back once the window is used.
    // Clears the always-on-top style and sets it again, which is what took effect (see SetPinned).
    private void ReapplyTopmost()
    {
        const uint keepPlace=0x0001|0x0002|0x0010; // SWP_NOSIZE, SWP_NOMOVE, SWP_NOACTIVATE
        SetWindowPos(Handle,new IntPtr(-2),0,0,0,0,keepPlace);
        SetWindowPos(Handle,new IntPtr(-1),0,0,0,0,keepPlace);
    }

    internal bool SetPinned(bool pinned)
    {
        TopMost=pinned;
        const uint keepPlace=0x0001|0x0002|0x0010; // SWP_NOSIZE, SWP_NOMOVE, SWP_NOACTIVATE
        if (pinned) ReapplyTopmost();
        else SetWindowPos(Handle,new IntPtr(-2),0,0,0,0,keepPlace);
        // In the packaged app the style was still dropped now and then right after start, so it is checked
        // for ten seconds and put back once Windows accepts it.
        pinWatch?.Dispose();
        if (!pinned) return TopMost;
        var checks=0;
        pinWatch=new System.Windows.Forms.Timer {Interval=400};
        pinWatch.Tick+=(_,_)=>{
            const int extendedStyle=-20, topmost=0x8;
            if (TopMost && (GetWindowLong(Handle,extendedStyle)&topmost)==0)
            {
                ReapplyTopmost();
            }
            if (++checks>=25||!TopMost) {pinWatch?.Dispose();pinWatch=null;}
        };
        pinWatch.Start();
        return TopMost;
    }

    // The page books the end of each run here, so the pop-up appears on time even when the page is throttled
    // in the background, and after sleep it appears late rather than not at all.
    internal void ScheduleFinish(JsonNode? value)
    {
        long end=0;
        try { end=value?["end"]?.GetValue<long>()??0; }
        catch (Exception error) when (error is InvalidOperationException or FormatException) { }
        if (end!=0 && end==firedAt) return; // The page can repeat a run's end after the pop-up was shown.
        finishAt=end;
        finishText=value?.DeepClone();
        finishClock.Enabled=end>0;
    }

    private void CheckFinish()
    {
        if (finishAt==0 || DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()<finishAt) return;
        finishClock.Enabled=false;
        firedAt=finishAt;
        finishAt=0;
        if (web.CoreWebView2 is not null) _=web.ExecuteScriptAsync("window.dispatchEvent(new Event('todoResume'))");
        if (GetForegroundWindow()==Handle && WindowState!=FormWindowState.Minimized) return;
        string Say(string name,string fallback) => finishText?[name] is JsonValue value && value.TryGetValue(out string? text) && text.Length>0 ? text : fallback;
        // A standard Windows notification with the app icon; clicking it brings the timer back.
        finishIcon??=CreateFinishIcon();
        finishIcon.Visible=true;
        finishIcon.ShowBalloonTip(10000,Say("title","⏰ 時間です！"),Say("body","おつかれさま！🎉"),ToolTipIcon.None);
    }

    private NotifyIcon CreateFinishIcon()
    {
        var icon=new NotifyIcon { Icon=Icon, Text=Caption };
        icon.BalloonTipClicked+=(_,_)=>BringBack();
        icon.BalloonTipClosed+=(_,_)=>icon.Visible=false;
        return icon;
    }

    private void BringBack()
    {
        if (WindowState==FormWindowState.Minimized) WindowState=FormWindowState.Normal;
        Show();
        Activate();
        if (finishIcon is not null) finishIcon.Visible=false;
    }

    private async Task Initialize()
    {
        try
        {
            Directory.CreateDirectory(WindowsBridge.Data);
            ExtensionLink.Refresh();
            bridge=new WindowsBridge(this);
            var env=await CoreWebView2Environment.CreateAsync(null,Path.Combine(WindowsBridge.Data,"webview"));
            await web.EnsureCoreWebView2Async(env);
            var view=web.CoreWebView2;
            view.SetVirtualHostNameToFolderMapping("todo-timer.invalid", Path.Combine(AppContext.BaseDirectory,"ui"),CoreWebView2HostResourceAccessKind.Deny);
            view.Settings.AreDevToolsEnabled=false;
            view.Settings.AreDefaultContextMenusEnabled=false;
            view.NavigationStarting += (_,e) => e.Cancel=e.Uri!=AppPage;
            view.NewWindowRequested += (_,e) => e.Handled=true;
            view.PermissionRequested += (_,e) => e.State=CoreWebView2PermissionState.Deny;
            view.WebMessageReceived += async (_,e)=>{
                if (e.Source!=AppPage || IsDisposed) return;
                var result=await bridge.Dispatch(JsonNode.Parse(e.WebMessageAsJson));
                if (!IsDisposed) view.PostWebMessageAsJson(result.ToJsonString());
            };
            view.Navigate(AppPage);
        }
        catch
        {
            MessageBox.Show("画面を起動できませんでした。Microsoft Edge WebView2 Runtime とアプリの展開先を確認してください。",Text);
            Close();
        }
    }

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr window,int attribute,ref uint value,int size);

    internal void ApplyTheme(bool dark)
    {
        web.DefaultBackgroundColor=dark?Color.FromArgb(17,17,17):Color.FromArgb(245,245,245);
        if (!OperatingSystem.IsWindowsVersionAtLeast(10,0,22000)) return;
        const int captionColor=35;
        const int textColor=36;
        uint background=dark?0x00111111u:0x00F5F5F5u;
        uint foreground=dark?0x00F5F5F5u:0x00171717u;
        _=DwmSetWindowAttribute(Handle,captionColor,ref background,sizeof(uint));
        _=DwmSetWindowAttribute(Handle,textColor,ref foreground,sizeof(uint));
    }

    internal void RoutineAction(string action,string occurrence)
    {
        var data=new JsonObject {["action"]=action,["id"]=occurrence};
        _=web.ExecuteScriptAsync("window.dispatchEvent(new CustomEvent('todoRoutine',{detail:"+data.ToJsonString()+"}))");
    }
}

internal sealed class WindowsBridge(TimerWindow window) : UiBridge
{
    internal static readonly string Data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"To Do Timer");
    private static string Connection => Path.Combine(Data,"connection.json");
    private static string Focus => Path.Combine(Data,"focus.json");
    private JsonObject connection = ReadConnection();

    private static JsonObject ReadConnection()
    {
        try { return JsonNode.Parse(File.ReadAllText(Connection))!.AsObject(); }
        catch { return new(); }
    }
    internal override string Platform => "windows";
    protected override string? Origin => connection["origin"]?.GetValue<string>();
    protected override string? Token
    {
        get
        {
            try
            {
                var raw=connection["token"]?.GetValue<string>();
                return raw is null ? null : Encoding.UTF8.GetString(ProtectedData.Unprotect(Convert.FromBase64String(raw),null,DataProtectionScope.CurrentUser));
            }
            catch (CryptographicException) { return null; }
        }
    }

    protected override void StoreConnection(string? origin,string? token)
    {
        connection = new JsonObject {
            ["origin"]=origin,
            ["token"]=token is null ? null : Convert.ToBase64String(ProtectedData.Protect(Encoding.UTF8.GetBytes(token),null,DataProtectionScope.CurrentUser))
        };
        Store(Connection,connection);
    }
    protected override void OpenLink(Uri uri) => Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute=true });

    internal static void Store(string file, JsonNode data)
    {
        var temporary=file+".tmp";
        File.WriteAllText(temporary,data.ToJsonString());
        File.Move(temporary,file,true);
    }

    protected override async Task<JsonObject> Status()
    {
        var result=await base.Status();
        result["pinned"]=window.TopMost;
        result["notifications"]=true;
        result["extension"]=ExtensionLink.State();
        return result;
    }

    protected override Task<JsonNode?> Local(string? action,JsonNode? value)
    {
        switch(action)
        {
            case "copyText":
                var textToCopy=value?["text"]?.GetValue<string>();
                if (textToCopy is not { Length: >0 and <=1024 }) return Task.FromResult<JsonNode?>(null);
                if (value?["sensitive"]?.GetValue<bool>()==true)
                {
                    var data=new DataObject();
                    data.SetText(textToCopy,TextDataFormat.UnicodeText);
                    using var flag=new MemoryStream(new byte[4]);
                    data.SetData("ExcludeClipboardContentFromMonitorProcessing",false,flag);
                    Clipboard.SetDataObject(data,true,5,50);
                }
                else Clipboard.SetText(textToCopy);
                return Task.FromResult<JsonNode?>(null);
            case "theme":
                window.ApplyTheme(value?["dark"]?.GetValue<bool>()==true);
                return Task.FromResult<JsonNode?>(null);
            case "pin":
                return Task.FromResult<JsonNode?>(new JsonObject { ["pinned"]=window.SetPinned(value?["enabled"]?.GetValue<bool>()==true) });
            case "focus":
                Store(Focus,value??new JsonObject());
                return Task.FromResult<JsonNode?>(null);
            case "timer":
                window.ScheduleFinish(value);
                return Task.FromResult<JsonNode?>(null);
            case "extensionFolder":
                return Task.FromResult<JsonNode?>(ExtensionLink.OpenFolder());
            case "extensionPage":
                return Task.FromResult<JsonNode?>(new JsonObject { ["opened"]=ExtensionLink.OpenPage(value?["browser"]?.GetValue<string>()) });
            case "extensionRemove":
                ExtensionLink.Remove();
                return Task.FromResult<JsonNode?>(ExtensionLink.State());
            case "notify":
                var title=value?["title"]?.GetValue<string>()??"To DO Timer";
                var text=value?["body"]?.GetValue<string>()??"";
                if (value?["occurrence"]?.GetValue<string>() is string occurrence)
                {
                    ShowRoutine(text,occurrence);
                    return Task.FromResult<JsonNode?>(null);
                }
                var notice = new NotifyIcon { Icon=window.Icon, Visible=true, Text="To DO Timer" };
                var expiry = new System.Windows.Forms.Timer { Interval=9000 };
                expiry.Tick += (_,_) => {expiry.Dispose();notice.Dispose();};
                notice.ShowBalloonTip(7000,title,text,ToolTipIcon.None);
                expiry.Start();
                return Task.FromResult<JsonNode?>(null);
            default: return base.Local(action,value);
        }
    }

    private void ShowRoutine(string title,string occurrence)
    {
        var popup=new Form {Text="To DO Timer", Width=355,Height=122,TopMost=true,ShowInTaskbar=false,
            FormBorderStyle=FormBorderStyle.FixedToolWindow,StartPosition=FormStartPosition.Manual};
        var area=Screen.FromControl(window).WorkingArea;
        popup.Location=new(area.Right-popup.Width-12,area.Bottom-popup.Height-12);
        var label=new Label {Text=title,Dock=DockStyle.Top,Height=32,Padding=new(8,7,8,0),AutoEllipsis=true};
        var buttons=new FlowLayoutPanel {Dock=DockStyle.Bottom,Height=42,Padding=new(5)};
        foreach (var choice in new[] {("済み","occDone"),("あと10分","occSnooze"),("今日はスキップ","occSkip")})
        {
            var button=new Button {Text=choice.Item1,AutoSize=true};
            button.Click+=(_,_)=>{window.RoutineAction(choice.Item2,occurrence);popup.Close();};
            buttons.Controls.Add(button);
        }
        popup.Controls.Add(label);
        popup.Controls.Add(buttons);
        popup.Show();
    }
}

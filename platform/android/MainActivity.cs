using Android;
using Android.App;
using Android.Content;
using Android.Content.PM;
using Android.Content.Res;
using Android.OS;
using Android.Provider;
using Android.Views;
using Android.Webkit;
using Android.Widget;
using Android.Graphics;
using Android.Media;
using Java.Interop;
using System.Text.Json.Nodes;
using Uri = Android.Net.Uri;

[assembly: UsesPermission(Manifest.Permission.Internet)]
[assembly: UsesPermission(Manifest.Permission.AccessNetworkState)]
[assembly: UsesPermission(Manifest.Permission.PostNotifications)]
[assembly: UsesPermission(Manifest.Permission.ScheduleExactAlarm)]
[assembly: UsesPermission(Manifest.Permission.ReceiveBootCompleted)]

namespace TodoTimer;

[Activity(Label="To DO Timer", MainLauncher=true, Exported=true, LaunchMode=LaunchMode.SingleTop, Theme="@android:style/Theme.Material.Light.NoActionBar")]
public sealed class MainActivity : Activity
{
    internal const string Page = "https://todo-timer.invalid/index.html";
    private WebView? view;
    private FrameLayout? windowContent;
    internal bool SystemDark => (Resources?.Configuration?.UiMode & UiMode.NightMask)==UiMode.NightYes;

    protected override void OnCreate(Bundle? savedInstanceState)
    {
        base.OnCreate(savedInstanceState);
        var content=windowContent=new FrameLayout(this);
        view=new WebView(this);
        if (OperatingSystem.IsAndroidVersionAtLeast(35))
            content.SetOnApplyWindowInsetsListener(new BarInsets());
        else content.SetFitsSystemWindows(true);
        view.Settings.JavaScriptEnabled=true;
        view.Settings.DomStorageEnabled=true;
        view.Settings.AllowFileAccess=false;
        view.Settings.AllowContentAccess=false;
        view.SetWebViewClient(new LocalPages(this));
        view.AddJavascriptInterface(new JsCalls(this, new AndroidBridge(this)), "TodoAndroid");
        content.AddView(view,new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MatchParent,ViewGroup.LayoutParams.MatchParent));
        SetContentView(content);
        ApplyTheme(SystemDark);
        view.LoadUrl(Page);
    }

    internal void ApplyTheme(bool dark)
    {
        var background=dark?Color.Rgb(17,17,17):Color.Rgb(245,245,245);
        windowContent?.SetBackgroundColor(background);
        if (!OperatingSystem.IsAndroidVersionAtLeast(35))
        {
            Window?.SetStatusBarColor(background);
            Window?.SetNavigationBarColor(background);
        }
        if (OperatingSystem.IsAndroidVersionAtLeast(30))
        {
            const int appearance=8|16; // Light status and navigation bar appearances.
            view?.Post(()=>{
                if (OperatingSystem.IsAndroidVersionAtLeast(30))
                    Window?.DecorView.WindowInsetsController?.SetSystemBarsAppearance(dark?0:appearance,appearance);
            });
        }
        else if (Window is not null)
        {
            Window.DecorView.SystemUiFlags=dark?0:SystemUiFlags.LightStatusBar|SystemUiFlags.LightNavigationBar;
        }
    }

    protected override void OnResume()
    {
        base.OnResume();
        Reminders.Restore(this);
        BackgroundSync.Queue(this);
        ReplyScript("window.dispatchEvent(new Event('todoResume'))");
    }

    private void ReplyScript(string script) => RunOnUiThread(()=>view?.EvaluateJavascript(script,null));

    private sealed class BarInsets : Java.Lang.Object, View.IOnApplyWindowInsetsListener
    {
        public WindowInsets OnApplyWindowInsets(View? current,WindowInsets? insets)
        {
            if (OperatingSystem.IsAndroidVersionAtLeast(30) && insets is not null)
            {
                var area=insets.GetInsets(WindowInsets.Type.SystemBars()|WindowInsets.Type.DisplayCutout()|WindowInsets.Type.Ime());
                current?.SetPadding(area.Left,area.Top,area.Right,area.Bottom);
            }
            return insets!;
        }
    }

    private sealed class LocalPages(Context context) : WebViewClient
    {
        public override bool ShouldOverrideUrlLoading(WebView? view, IWebResourceRequest? request) =>
            request?.Url?.ToString()!=Page;
        public override WebResourceResponse ShouldInterceptRequest(WebView? view, IWebResourceRequest? request)
        {
            var uri=request?.Url;
            if (uri?.Scheme!="https" || uri.Host!="todo-timer.invalid" ||
                uri.Path is not ("/index.html" or "/style.css" or "/app.mjs" or "/domain.mjs" or "/device.mjs" or "/audio.mjs" or "/task-due.mjs" or "/i18n.mjs" or "/app-icon.svg" or
                    "/sounds/chime.wav" or "/sounds/bell.wav" or "/sounds/marimba.wav" or "/sounds/digital.wav" or "/sounds/gong.wav" or "/sounds/harp.wav"))
                return new WebResourceResponse("text/plain","utf-8",403,"Forbidden",new Dictionary<string,string>(),new MemoryStream());
            var mime=uri.Path switch
            {
                "/index.html" => "text/html",
                "/style.css" => "text/css",
                "/app-icon.svg" => "image/svg+xml",
                _ when uri.Path.EndsWith(".wav",StringComparison.Ordinal) => "audio/wav",
                _ => "text/javascript"
            };
            return new WebResourceResponse(mime,mime=="audio/wav"?null:"utf-8",context.Assets!.Open("ui"+uri.Path));
        }
    }

    internal sealed class JsCalls(MainActivity activity, AndroidBridge bridge) : Java.Lang.Object
    {
        [JavascriptInterface, Export("send")]
        public void Send(string message)
        {
            activity.RunOnUiThread(async()=>{
                if (activity.view?.Url!=Page) return;
                var result=await bridge.Dispatch(JsonNode.Parse(message));
                activity.ReplyScript("window.todoNativeReply("+result.ToJsonString()+")");
            });
        }
    }
}

internal sealed class AndroidBridge(MainActivity activity) : UiBridge
{
    internal override string Platform=>"android";
    protected override string? Origin=>AndroidState.Preferences(activity).GetString("origin",null);
    protected override string? Token=>AndroidState.Token(activity);
    protected override void StoreConnection(string? origin,string? token) => AndroidState.StoreConnection(activity,origin,token);
    protected override void OpenLink(System.Uri uri) => activity.StartActivity(new Intent(Intent.ActionView,Uri.Parse(uri.AbsoluteUri)));
    protected override Task SnapshotReceived(JsonNode result)
    {
        Reminders.ApplyRemote(activity,result);
        if (result["firebase"] is JsonObject firebase && BackgroundSync.StoreFirebase(activity,firebase))
            BackgroundSync.Queue(activity);
        return Task.CompletedTask;
    }

    protected override async Task<JsonObject> Status()
    {
        var status=await base.Status();
        var preferences=AndroidState.Preferences(activity);
        if (preferences.Contains("dialSize")) status["dialSize"]=preferences.GetInt("dialSize",90);
        status["systemDark"]=activity.SystemDark;
        status["notifications"]=Reminders.CanNotify(activity);
        status["exact"]=Reminders.CanSchedule(activity);
        status["push"]=AndroidState.Preferences(activity).GetBoolean("registered",false);
        status["reservations"]=Reminders.ReservationStatus(activity);
        status["backgroundError"]=AndroidState.Preferences(activity).GetBoolean("backgroundError",false);
        status["pendingActions"]=Reminders.LocalActions(activity);
        return status;
    }

    protected override Task<JsonNode?> Local(string? action,JsonNode? value)
    {
        switch(action)
        {
            case "dialSize":
                if (value?.GetValue<int>() is int size && size>=50 && size<=100 && size%5==0)
                    AndroidState.Preferences(activity).Edit()!.PutInt("dialSize",size)!.Apply();
                break;
            case "copyText":
                var textToCopy=value?["text"]?.GetValue<string>();
                if (textToCopy is { Length: >0 and <=1024 } &&
                    activity.GetSystemService(Context.ClipboardService) is ClipboardManager clipboard)
                {
                    using var clip=ClipData.NewPlainText("To DO Timer",textToCopy)!;
                    if (OperatingSystem.IsAndroidVersionAtLeast(33) && value?["sensitive"]?.GetValue<bool>()==true)
                    {
                        using var flags=new PersistableBundle();
                        flags.PutBoolean("android.content.extra.IS_SENSITIVE",true);
                        clip.Description!.Extras=flags;
                    }
                    clipboard.PrimaryClip=clip;
                }
                break;
            case "theme":
                activity.ApplyTheme(value?["dark"]?.GetValue<bool>()==true);
                break;
            case "notificationPermission":
                if (OperatingSystem.IsAndroidVersionAtLeast(33) && activity.CheckSelfPermission(Manifest.Permission.PostNotifications)!=Permission.Granted &&
                    (!AndroidState.Preferences(activity).GetBoolean("askedNotify",false)||activity.ShouldShowRequestPermissionRationale(Manifest.Permission.PostNotifications)))
                {
                    AndroidState.Preferences(activity).Edit()!.PutBoolean("askedNotify",true)!.Apply();
                    activity.RequestPermissions([Manifest.Permission.PostNotifications],10);
                }
                else
                {
                    activity.StartActivity(new Intent(Settings.ActionAppNotificationSettings).PutExtra(Settings.ExtraAppPackage,activity.PackageName));
                }
                break;
            case "exactPermission":
                if (OperatingSystem.IsAndroidVersionAtLeast(31) && !Reminders.CanSchedule(activity))
                    activity.StartActivity(new Intent(Settings.ActionRequestScheduleExactAlarm,Uri.Parse("package:"+activity.PackageName)));
                break;
            case "testNotice":
                if (!Reminders.CanNotify(activity)||!Reminders.CanSchedule(activity))
                    throw new InvalidOperationException("通知と正確なアラームの両方を許可してください。");
                Reminders.SetLocal(activity,"test",[new AlarmItem("test","test",DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()+60000,"To DO Timer",null,true)]);
                break;
            case "timer":
                var at=value?["end"]?.GetValue<long>()??0;
                // The title and channel name come in the page language and are kept for when the page is not running.
                Reminders.SetFocus(activity,value?["focused"]?.GetValue<bool>()==true?at:0,value?["sound"]?.GetValue<string>(),
                    value?["title"]?.GetValue<string>(),value?["channel"]?.GetValue<string>());
                Reminders.SetLocal(activity,"timer",at==0 ? [] : [new AlarmItem("timer","timer",at,value?["body"]?.GetValue<string>()??"",null,true)]);
                break;
            case "localPlan":
                Reminders.SetLocal(activity,"offline",Reminders.ReadItems(value?["alarms"]));
                break;
            case "pendingPlan":
                Reminders.SetPendingPlan(activity,value);
                break;
            case "ackActions":
                Reminders.AckLocal(activity,value?["ops"] as JsonArray);
                break;
            default: return base.Local(action,value);
        }
        return Task.FromResult<JsonNode?>(null);
    }
}

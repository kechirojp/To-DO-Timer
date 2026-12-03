using Android.App;
using Android.App.Job;
using Android.Content;
using Android.OS;
using Android.Runtime;
using IOnCompleteListener = Android.Gms.Tasks.IOnCompleteListener;
using Firebase;
using Firebase.Messaging;
using System.Text.Json.Nodes;

namespace TodoTimer;

internal static class BackgroundSync
{
    internal static bool StoreFirebase(Context context,JsonObject config)
    {
        var old=AndroidState.Read(context,"firebase");
        if (JsonNode.DeepEquals(old,config)) return false;
        AndroidState.Write(context,"firebase",config);
        return true;
    }

    internal static void Queue(Context context,bool urgent=false)
    {
        if (AndroidState.Preferences(context).GetString("token",null) is null) return;
        var scheduler=(JobScheduler)context.GetSystemService(Context.JobSchedulerService)!;
        using var target=new ComponentName(context,Java.Lang.Class.FromType(typeof(SyncJob)));
        using var builder=new JobInfo.Builder(3186,target).SetRequiredNetworkType(NetworkType.Any)!;
        if (OperatingSystem.IsAndroidVersionAtLeast(31) && urgent)
        {
            using var fast=new JobInfo.Builder(3187,target).SetRequiredNetworkType(NetworkType.Any)!.SetExpedited(true)!;
            if (scheduler.GetPendingJob(3187) is null &&
                scheduler.Schedule(fast.Build()!)==JobScheduler.ResultSuccess) return;
        }
        if (scheduler.GetPendingJob(3186) is null) scheduler.Schedule(builder.Build()!);
        if (scheduler.GetPendingJob(3188) is null)
        {
            using var periodic=new JobInfo.Builder(3188,target).SetRequiredNetworkType(NetworkType.Any)!.SetPeriodic(900000)!;
            scheduler.Schedule(periodic.Build()!);
        }
    }

    internal static async Task Run(Context context,CancellationToken cancellation)
    {
        var api=AndroidState.Api(context);
        if (api.Token is null) return;
        foreach (var action in Reminders.LocalActions(context))
        {
            var updated=await api.Call("mutate",action,cancellation);
            if (updated is not null && AndroidState.Token(context)==api.Token)
                Reminders.ApplyRemote(context,updated,action!["op"]!.GetValue<string>());
        }
        var snapshot=await api.Call("snapshot",null,cancellation);
        if (snapshot is null) return;
        if (AndroidState.Token(context)!=api.Token) return;
        Reminders.ApplyRemote(context,snapshot);
        if (snapshot["firebase"] is JsonObject config)
        {
            StoreFirebase(context,config);
            await Register(context,api,config,cancellation);
        }
    }

    internal static void InitializeFirebase(Context context,JsonObject config)
    {
        if (FirebaseApp.GetApps(context).Count==0)
        {
            using var options=new FirebaseOptions.Builder().SetApplicationId(config["appId"]!.GetValue<string>())!
                .SetApiKey(config["apiKey"]!.GetValue<string>())!.SetProjectId(config["projectId"]!.GetValue<string>())!
                .SetGcmSenderId(config["senderId"]!.GetValue<string>())!.Build();
            FirebaseApp.InitializeApp(context,options);
        }
    }

    private static async Task Register(Context context,DeviceApi api,JsonObject config,CancellationToken cancellation)
    {
        InitializeFirebase(context,config);
        var listener=new TokenListener();
        FirebaseMessaging.Instance.GetToken().AddOnCompleteListener(listener);
        var value=await listener.Result.Task.WaitAsync(TimeSpan.FromSeconds(15),cancellation);
        if (string.IsNullOrEmpty(value)) return;
        var prefs=AndroidState.Preferences(context);
        if (prefs.GetString("registeredToken",null)!=value)
        {
            await api.Call("device",new JsonObject {["token"]=value},cancellation);
            if (AndroidState.Token(context)==api.Token)
                prefs.Edit()!.PutString("registeredToken",value)!.PutBoolean("registered",true)!.Apply();
        }
    }

    private sealed class TokenListener : Java.Lang.Object, IOnCompleteListener
    {
        internal TaskCompletionSource<string?> Result { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public void OnComplete(global::Android.Gms.Tasks.Task task)
        {
            if (task.IsSuccessful) Result.TrySetResult(task.Result?.ToString());
            else Result.TrySetException(new InvalidOperationException("通知先を登録できませんでした。"));
        }
    }
}

[Application]
public sealed class DeviceApplication(IntPtr handle,JniHandleOwnership ownership) : Application(handle,ownership)
{
    public override void OnCreate()
    {
        base.OnCreate();
        try
        {
            if (AndroidState.Read(this,"firebase") is JsonObject config)
                BackgroundSync.InitializeFirebase(this,config);
        }
        catch { }
    }
}

[Service(Name="jp.todotimer.app.SyncJob",Exported=true,Permission="android.permission.BIND_JOB_SERVICE")]
public sealed class SyncJob : JobService
{
    private static readonly SemaphoreSlim Gate=new(1,1);
    private readonly Dictionary<int,CancellationTokenSource> jobs=new();

    public override bool OnStartJob(JobParameters? parameters)
    {
        if (parameters is null) return false;
        var control=new CancellationTokenSource();
        jobs[parameters.JobId]=control;
        _=Run(parameters,control);
        return true;
    }

    private async Task Run(JobParameters parameters,CancellationTokenSource control)
    {
        var retry=false;
        var acquired=false;
        try
        {
            await Gate.WaitAsync(control.Token);
            acquired=true;
            await BackgroundSync.Run(this,control.Token);
        }
        catch (System.OperationCanceledException) when (control.IsCancellationRequested) { }
        catch (ApiException error) { retry=error.Status!=401; }
        catch { retry=true; }
        finally
        {
            if (acquired) Gate.Release();
            if (!control.IsCancellationRequested)
            {
                jobs.Remove(parameters.JobId);
                AndroidState.Preferences(this).Edit()!.PutBoolean("backgroundError",retry)!.Apply();
                JobFinished(parameters,retry);
            }
            control.Dispose();
        }
    }

    public override bool OnStopJob(JobParameters? parameters)
    {
        if (parameters is not null && jobs.Remove(parameters.JobId,out var job)) job.Cancel();
        return true;
    }
}

[Service(Exported=false)]
[IntentFilter(["com.google.firebase.MESSAGING_EVENT"])]
public sealed class PushReceiver : FirebaseMessagingService
{
    public override void OnMessageReceived(RemoteMessage message)
    {
        var urgent=message.Data.TryGetValue("urgent",out var value)&&value=="true";
        if (urgent && message.Data.TryGetValue("revision",out var revision)&&long.TryParse(revision,out var version))
        {
            var cancel=message.Data.TryGetValue("cancel",out var data)?JsonNode.Parse(data) as JsonArray:null;
            var all=message.Data.TryGetValue("all",out var flag)&&flag=="true";
            Reminders.Invalidate(this,version,cancel??new JsonArray(),all);
            Reminders.RevisionNotice(this);
        }
        BackgroundSync.Queue(this,urgent);
    }

    public override void OnNewToken(string token)=>BackgroundSync.Queue(this);
    public override void OnDeletedMessages()=>BackgroundSync.Queue(this,true);
}

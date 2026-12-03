using Android;
using Android.App;
using Android.Content;
using Android.Content.PM;
using Android.OS;
using Android.Media;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Security.Cryptography;
using Uri = Android.Net.Uri;

namespace TodoTimer;

internal sealed record AlarmItem(string Id,string Kind,long At,string Title,string? Occurrence,bool Focus,string? Version=null);

internal static class Reminders
{
    private const string Channel="reminders";
    private const string QuietChannel="sync";
    private static readonly object Gate=new();
    private static readonly long Hour=3600000;
    // AlarmManager keeps at most 500 alarms for one app and refuses more. Every other alarm is booked first;
    // interval routine alarms fill the rest up to this limit, earliest first, and each ring books the next.
    // The plan from ui/domain.mjs already holds at most 150 interval alarms (INTERVAL_LIMIT). A phone running
    // 1.7.0 or earlier books every alarm it is sent, so it passes 500 only with more than 350 other alarms.
    private const int BookingLimit=250;
    // An interval routine alarm: a plain "time to" notice without Done, 10 more minutes or Skip.
    private static bool IsInterval(AlarmItem alarm)=>alarm.Kind=="routine" && alarm.Occurrence is null;
    // Its id ends in the ring time (routine/<id>/<milliseconds>); a day routine's id ends in a date.
    private static bool IsIntervalId(string id)
    {
        var last=id.LastIndexOf('/');
        return id.StartsWith("routine/",StringComparison.Ordinal) && last<id.Length-1 && id[(last+1)..].All(char.IsAsciiDigit);
    }
    private static long Now=>DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    private static AlarmManager Clock(Context ctx)=>(AlarmManager)ctx.GetSystemService(Context.AlarmService)!;
    private static NotificationManager Notices(Context ctx)=>(NotificationManager)ctx.GetSystemService(Context.NotificationService)!;
    // The same WAV files as ui/sounds, packed as raw resources (TodoTimer.Android.csproj). Anything else plays the chime.
    private static readonly string[] Sounds=["chime","bell","marimba","digital","gong","harp"];
    internal static string TimerSound(string? sound) => sound=="mute" || Sounds.Contains(sound) ? sound! : "chime";
    private static Uri TimerTone(Context ctx,string sound) => Uri.Parse("android.resource://"+ctx.PackageName+"/raw/timer_"+sound)!;
    internal static bool CanSchedule(Context ctx)=>!OperatingSystem.IsAndroidVersionAtLeast(31)||Clock(ctx).CanScheduleExactAlarms();
    internal static bool CanNotify(Context ctx)
    {
        CreateChannels(ctx);
        return Notices(ctx).AreNotificationsEnabled() &&
            Notices(ctx).GetNotificationChannel(Channel)?.Importance!=NotificationImportance.None &&
            (!OperatingSystem.IsAndroidVersionAtLeast(33) || ctx.CheckSelfPermission(Manifest.Permission.PostNotifications)==Permission.Granted);
    }

    private static void CreateChannels(Context ctx)
    {
        Notices(ctx).CreateNotificationChannel(new NotificationChannel(Channel,"準備・出発・ルーチン",NotificationImportance.High));
        Notices(ctx).CreateNotificationChannel(new NotificationChannel(QuietChannel,"予約の変更",NotificationImportance.Low));
        // Until 1.7.0 the end sound used the device tones on these channels. A channel's sound cannot change, so they are replaced.
        foreach (var old in new[] {"timer-chime","timer-bell","timer-mute"})
            if (Notices(ctx).GetNotificationChannel(old) is not null) Notices(ctx).DeleteNotificationChannel(old);
    }
    internal static AlarmItem[] ReadItems(JsonNode? node)=>node?.Deserialize<AlarmItem[]>(AndroidState.JsonOptions)??[];
    private static AlarmItem[] Read(Context ctx,string key)=>ReadItems(AndroidState.Read(ctx,key));
    private static void Write(Context ctx,string key,IEnumerable<AlarmItem> entries)=>
        AndroidState.Write(ctx,key,JsonSerializer.SerializeToNode(entries,AndroidState.JsonOptions));
    private static long Revision(Context ctx,string key)=>AndroidState.Preferences(ctx).GetLong(key,0);

    internal static void Invalidate(Context context,long revision,JsonArray cancelled,bool all)
    {
        lock(Gate)
        {
            if (revision<=Revision(context,"revision")) return;
            if (all && revision>Revision(context,"expected"))
                AndroidState.Preferences(context).Edit()!.PutLong("expected",revision)!.Commit();
            var invalidated=AndroidState.Read(context,"invalidated") as JsonObject??new();
            foreach (var item in cancelled.OfType<JsonArray>())
            {
                if (item.Count!=2 || item[0] is null || item[1] is null) continue;
                var key=item[0]!.GetValue<string>()+"/"+item[1]!.GetValue<long>();
                invalidated[key]=Math.Max(revision,invalidated[key]?.GetValue<long>()??0);
            }
            AndroidState.Write(context,"invalidated",invalidated);
            Reconcile(context);
        }
    }

    internal static void ApplyRemote(Context context,JsonNode snapshot,string? ack=null)
    {
        lock(Gate)
        {
            var revision=snapshot["revision"]!.GetValue<long>();
            if (revision<Revision(context,"revision")) return;
            Write(context,"remote",ReadItems(snapshot["alarms"]));
            AndroidState.Preferences(context).Edit()!.PutLong("revision",revision)!.PutLong("received",Now)!.Commit();
            if (AndroidState.Read(context,"invalidated") is JsonObject invalidated)
            {
                foreach (var key in invalidated.Where(x=>x.Value?.GetValue<long>()<=revision).Select(x=>x.Key).ToArray())
                    invalidated.Remove(key);
                AndroidState.Write(context,"invalidated",invalidated);
            }
            if (ack is not null) AckLocal(context,new JsonArray(JsonValue.Create(ack)));
            Notices(context).Cancel("sync",1);
            Reconcile(context);
        }
    }

    internal static void ClearRemote(Context context)
    {
        lock(Gate)
        {
            Write(context,"remote",[]);
            AndroidState.Write(context,"invalidated",null);
            AndroidState.Write(context,"pendingPlan",null);
            AndroidState.Preferences(context).Edit()!.Remove("revision")!.Remove("expected")!.Remove("received")!.Commit();
            Reconcile(context);
        }
    }

    internal static JsonArray LocalActions(Context context)=>AndroidState.Read(context,"actions") as JsonArray??new();
    internal static void AckLocal(Context context,JsonArray? keys)
    {
        if (keys is null) return;
        lock(Gate)
        {
            var ids=keys.Select(x=>x?.GetValue<string>()).ToHashSet();
            var left=new JsonArray(LocalActions(context).Where(x=>!ids.Contains(x?["op"]?.GetValue<string>())).Select(x=>x!.DeepClone()).ToArray());
            AndroidState.Write(context,"actions",left);
        }
    }
    internal static void SetLocal(Context context,string group,AlarmItem[] alarms)
    {
        lock(Gate) { Write(context,group,alarms); Reconcile(context); }
    }
    internal static void SetPendingPlan(Context context,JsonNode? value)
    {
        lock (Gate) { AndroidState.Write(context,"pendingPlan",value); Reconcile(context); }
    }
    internal static JsonObject ReservationStatus(Context context)
    {
        lock(Gate)
        {
            var items=Read(context,"scheduled").Where(x=>x.Kind!="timer").ToArray();
            return new JsonObject {["count"]=items.Length,["next"]=items.Select(x=>x.At).DefaultIfEmpty().Min(),
                ["received"]=Revision(context,"received"),["waiting"]=Revision(context,"revision")<Revision(context,"expected") ||
                    (AndroidState.Read(context,"invalidated") is JsonObject invalidated && invalidated.Count>0)};
        }
    }

    private static string AlarmKey(AlarmItem alarm) =>
        Convert.ToBase64String(SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(alarm.Id))).TrimEnd('=').Replace('+','-').Replace('/','_')+"/"+alarm.At;
    internal static void SetFocus(Context context,long until,string? sound,string? title=null,string? channel=null)
    {
        var edit=AndroidState.Preferences(context).Edit()!.PutLong("focusUntil",until)!.PutString("timerSound",TimerSound(sound))!;
        if (!string.IsNullOrWhiteSpace(title)) edit.PutString("timerTitle",title);
        if (!string.IsNullOrWhiteSpace(channel)) edit.PutString("timerChannel",channel);
        edit.Apply();
    }
    internal static void Restore(Context ctx)
    {
        lock(Gate) Reconcile(ctx,true);
    }

    private static PendingIntent? AlarmIntent(Context ctx,AlarmItem alarm,bool create)
    {
        var intent=new Intent(ctx,typeof(AlarmReceiver))
            .SetAction("jp.todotimer.FIRE")!
            .SetData(Uri.Parse("todotimer://alarm/"+Uri.Encode(alarm.Id)))!
            .PutExtra("id",alarm.Id)!
            .PutExtra("at",alarm.At)!;
        return PendingIntent.GetBroadcast(ctx,0,intent,PendingIntentFlags.Immutable|
            (create?PendingIntentFlags.UpdateCurrent:PendingIntentFlags.NoCreate));
    }
    private static PendingIntent? OpenApp(Context ctx) => PendingIntent.GetActivity(ctx,0,
        new Intent(ctx,typeof(MainActivity)).SetFlags(ActivityFlags.SingleTop),PendingIntentFlags.Immutable|PendingIntentFlags.UpdateCurrent);

    private static void Reconcile(Context ctx,bool force=false)
    {
        var now=Now;
        var active=Revision(ctx,"revision")>=Revision(ctx,"expected");
        var localChanges=AndroidState.Read(ctx,"pendingPlan");
        var scopes=localChanges?["scopes"] as JsonArray??new();
        var invalidated=AndroidState.Read(ctx,"invalidated") as JsonObject??new();
        var remote=active ? Read(ctx,"remote").Where(alarm=>invalidated[AlarmKey(alarm)] is null &&
            !scopes.OfType<JsonObject>().Any(scope=>scope["prefix"]?.GetValue<bool>()==true
                ? alarm.Id.StartsWith(scope["id"]!.GetValue<string>(),StringComparison.Ordinal)
                : alarm.Id==scope["id"]?.GetValue<string>())) : [];
        var all=Read(ctx,"offline").Concat(remote).Concat(ReadItems(localChanges?["alarms"])).Concat(Read(ctx,"timer")).Concat(Read(ctx,"test"));
        var actions=LocalActions(ctx).Concat(AndroidState.Read(ctx,"snoozes") as JsonArray??new());
        foreach (var action in actions)
        {
            var id=action?["id"]?.GetValue<string>();
            var matched=all.FirstOrDefault(x=>x.Occurrence is not null && x.Occurrence==id);
            if (matched is null) continue;
            all=all.Where(x=>x.Id!=matched.Id);
            if (action?["patch"]?["status"]?.GetValue<string>()=="snoozed")
                all=all.Append(matched with {At=action["patch"]!["until"]!.GetValue<long>()});
        }
        var fired=AndroidState.Read(ctx,"fired") as JsonObject??new();
        var previous=Read(ctx,"scheduled").ToDictionary(x=>x.Id);
        var planned=new Dictionary<string,AlarmItem>();
        var desired=CanSchedule(ctx)&&CanNotify(ctx) ? all : [];
        foreach (var entry in desired)
        {
            if (entry.Kind!="late" && entry.At<now-60000 || fired[entry.Id]?.GetValue<long>()==entry.At) continue;
            planned.TryAdd(entry.Id,entry);
        }
        if (planned.Count>BookingLimit)
        {
            var others=planned.Values.Where(x=>!IsInterval(x)).ToList();
            var rings=planned.Values.Where(IsInterval).OrderBy(x=>x.At).ThenBy(x=>x.Id,StringComparer.Ordinal)
                .Take(Math.Max(0,BookingLimit-others.Count));
            planned=others.Concat(rings).ToDictionary(x=>x.Id);
        }
        foreach (var old in previous.Values)
        {
            if (planned.TryGetValue(old.Id,out var replacement)&&replacement==old&&!force) continue;
            var pending=AlarmIntent(ctx,old,false);
            if (pending is not null) { Clock(ctx).Cancel(pending); pending.Cancel(); }
        }
        // Only what was really booked is written, so Fire never waits for an alarm that was refused.
        var booked=new List<AlarmItem>();
        foreach (var next in planned.Values)
        {
            if (!force && previous.GetValueOrDefault(next.Id)==next) { booked.Add(next); continue; }
            try
            {
                using var pending=AlarmIntent(ctx,next,true);
                if (pending is null) continue;
                var time=Math.Max(now+250,next.At);
                Clock(ctx).SetAlarmClock(new AlarmManager.AlarmClockInfo(time,OpenApp(ctx)),pending);
                booked.Add(next);
            }
            catch (Java.Lang.SecurityException) { booked.Clear(); break; }
            // Too many alarms for this app: skip this one; the ones booked before stay.
            catch (Java.Lang.IllegalStateException) { }
        }
        Write(ctx,"scheduled",booked);
    }

    internal static void Fire(Context ctx,string? id,long at)
    {
        if (id is null) return;
        lock(Gate)
        {
            var entry=Read(ctx,"scheduled").FirstOrDefault(x=>x.Id==id&&x.At==at);
            if (entry is null || at>Now+2000 || !CanNotify(ctx)) return;
            var fired=AndroidState.Read(ctx,"fired") as JsonObject??new();
            if (fired[id]?.GetValue<long>()==at) return;
            // Reconcile drops alarms more than 60 seconds old, so an interval alarm's mark is needed for a day at most.
            // The others stay 45 days, because a late departure notice can be planned at a past time.
            foreach (var key in fired.Where(x=>x.Value?.GetValue<long>()<Now-(IsIntervalId(x.Key)?24:45*24)*Hour).Select(x=>x.Key).ToArray())
                fired.Remove(key);
            fired[id]=at;
            AndroidState.Write(ctx,"fired",fired);
            if (entry.Focus || Revision(ctx,"focusUntil")<=Now) Show(ctx,entry);
            Reconcile(ctx);
        }
    }

    private static void Show(Context ctx,AlarmItem alarm)
    {
        CreateChannels(ctx);
        var title=alarm.Kind switch {
            "prepare"=>"準備を始める時刻です","leave"=>"出発する時刻です","late"=>"出発予定時刻を過ぎています",
            "routine"=>alarm.Title, "timer"=>AndroidState.Preferences(ctx).GetString("timerTitle",null)??"タイマーが終了しました", _=>"1分後の通知テスト"
        };
        // A timer alarm booked by 1.7.0 or earlier carries the fixed title "タイマー終了" instead of the task name.
        var ring=IsInterval(alarm);
        var body=alarm.Kind switch {"test"=>"画面を開かずに通知を受け取れました。","routine"=>ring?"🔔 時間です！":"実施状況を選択できます。",
            "timer"=>alarm.Title=="タイマー終了"?"":alarm.Title,_=>alarm.Title};
        var sound=TimerSound(AndroidState.Preferences(ctx).GetString("timerSound","chime"));
        var channel=alarm.Kind=="timer"?"timer2-"+sound:Channel;
        if (alarm.Kind=="timer")
        {
            var name=AndroidState.Preferences(ctx).GetString("timerChannel",null)??"タイマー終了";
            using var setting=new NotificationChannel(channel,name,sound=="mute"?NotificationImportance.Low:NotificationImportance.High);
            if (sound=="mute") setting.SetSound(null,null);
            else setting.SetSound(TimerTone(ctx,sound),new AudioAttributes.Builder().SetUsage(AudioUsageKind.Notification)!.Build());
            Notices(ctx).CreateNotificationChannel(setting);
        }
        using var notification=new Notification.Builder(ctx,channel).SetSmallIcon(global::TodoTimer.Android.Resource.Drawable.reminder_icon)!
            .SetContentTitle(title)!.SetContentText(body)!.SetContentIntent(OpenApp(ctx))!.SetAutoCancel(true)!;
        if (alarm.Occurrence is not null)
        {
            foreach (var (status,label) in new[] {("done","済み"),("snoozed","あと10分"),("skip","今日はスキップ")})
            {
                var intent=new Intent(ctx,typeof(AlarmReceiver)).SetAction("jp.todotimer.ROUTINE")!
                    .SetData(Uri.Parse("todotimer://action/"+Uri.Encode(alarm.Occurrence)+"/"+status+"/"+alarm.At))!
                    .PutExtra("id",alarm.Id)!.PutExtra("occurrence",alarm.Occurrence)!.PutExtra("status",status)!;
                var pending=PendingIntent.GetBroadcast(ctx,0,intent,PendingIntentFlags.UpdateCurrent|PendingIntentFlags.Immutable);
                notification.AddAction(new Notification.Action.Builder(null,label,pending).Build());
            }
        }
        // An interval routine replaces its previous notice instead of stacking one per ring.
        Notices(ctx).Notify(ring?alarm.Id[..alarm.Id.LastIndexOf('/')]:alarm.Id,1,notification.Build());
    }

    internal static void RevisionNotice(Context ctx)
    {
        if (!CanNotify(ctx)) return;
        using var notification=new Notification.Builder(ctx,QuietChannel).SetSmallIcon(global::TodoTimer.Android.Resource.Drawable.reminder_icon)!
            .SetContentTitle("通知の予定が変更されました")!.SetContentText("この端末の予約を更新しています。")!
            .SetContentIntent(OpenApp(ctx))!.SetAutoCancel(true)!;
        Notices(ctx).Notify("sync",1,notification.Build());
    }

    internal static void RoutineAction(Context ctx,Intent intent)
    {
        var id=intent.GetStringExtra("occurrence");
        var status=intent.GetStringExtra("status");
        var alarmId=intent.GetStringExtra("id");
        if (id is null||status is not ("done" or "skip" or "snoozed")) return;
        lock(Gate)
        {
            var actions=LocalActions(ctx);
            if (actions.Any(x=>x?["id"]?.GetValue<string>()==id&&x?["patch"]?["status"]?.GetValue<string>() is "done" or "skip")) return;
            var patch=new JsonObject {["status"]=status};
            if (status=="snoozed") patch["until"]=Now+600000;
            var action=new JsonObject {["kind"]="occurrence",["id"]=id,["op"]=Guid.NewGuid().ToString("N"),["patch"]=patch};
            actions.Add(action);
            AndroidState.Write(ctx,"actions",actions);
            if (alarmId is not null) Notices(ctx).Cancel(alarmId,1);
            Reconcile(ctx);
        }
        BackgroundSync.Queue(ctx);
    }
}

[BroadcastReceiver(Enabled=true,Exported=false)]
[IntentFilter([Intent.ActionBootCompleted, Intent.ActionMyPackageReplaced, Intent.ActionTimeChanged, Intent.ActionTimezoneChanged, "android.app.action.SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED"])]
public sealed class AlarmReceiver : BroadcastReceiver
{
    public override void OnReceive(Context? context,Intent? intent)
    {
        if (context is null || intent is null) return;
        switch(intent.Action)
        {
            case "jp.todotimer.FIRE": Reminders.Fire(context,intent.GetStringExtra("id"),intent.GetLongExtra("at",0)); break;
            case "jp.todotimer.ROUTINE": Reminders.RoutineAction(context,intent); break;
            default:
                Reminders.Restore(context);
                BackgroundSync.Queue(context);
                break;
        }
    }
}

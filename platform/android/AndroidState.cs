using Android.App;
using Android.Content;
using Android.Security.Keystore;
using Java.Security;
using Javax.Crypto;
using Javax.Crypto.Spec;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace TodoTimer;

internal static class AndroidState
{
    private const string KeyAlias="todo-timer.sync";
    internal static readonly JsonSerializerOptions JsonOptions=new(JsonSerializerDefaults.Web);
    internal static ISharedPreferences Preferences(Context context) =>
        context.GetSharedPreferences("todotimer",FileCreationMode.Private)!;

    private static KeyStore OpenKeystore()
    {
        var store=KeyStore.GetInstance("AndroidKeyStore")!;
        store.Load(null);
        return store;
    }

    private static IKey Key()
    {
        using var store=OpenKeystore();
        var existing=store.GetKey(KeyAlias,null);
        if (existing is not null) return existing;
        using var generator=KeyGenerator.GetInstance(KeyProperties.KeyAlgorithmAes,"AndroidKeyStore")!;
        using var config=new KeyGenParameterSpec.Builder(KeyAlias, KeyStorePurpose.Encrypt|KeyStorePurpose.Decrypt)
            .SetBlockModes(KeyProperties.BlockModeGcm)!
            .SetEncryptionPaddings(KeyProperties.EncryptionPaddingNone)!
            .Build();
        generator.Init(config);
        return generator.GenerateKey()!;
    }

    internal static string? Token(Context context)
    {
        var encoded=Preferences(context).GetString("token",null);
        if (encoded is null) return null;
        try
        {
            var data=Convert.FromBase64String(encoded);
            using var cipher=Cipher.GetInstance("AES/GCM/NoPadding")!;
            using var key=Key();
            using var parameters=new GCMParameterSpec(128,data[..12]);
            cipher.Init(CipherMode.DecryptMode,key,parameters);
            return Encoding.UTF8.GetString(cipher.DoFinal(data[12..])!);
        }
        catch { return null; }
    }

    internal static void StoreConnection(Context context,string? origin,string? value)
    {
        var prefs=Preferences(context);
        using var edit=prefs.Edit()!;
        edit.PutString("origin",origin);
        if (value is null)
        {
            edit.Remove("token");
            edit.PutBoolean("registered",false);
            edit.Remove("registeredToken");
        }
        else
        {
            using var cipher=Cipher.GetInstance("AES/GCM/NoPadding")!;
            using var key=Key();
            cipher.Init(CipherMode.EncryptMode,key);
            var iv=cipher.GetIV()!;
            var encrypted=cipher.DoFinal(Encoding.UTF8.GetBytes(value))!;
            edit.PutString("token",Convert.ToBase64String([..iv,..encrypted]));
        }
        edit.Commit();
        if (value is null) Reminders.ClearRemote(context);
    }

    internal static DeviceApi Api(Context context) => new() {Origin=Preferences(context).GetString("origin",null),Token=Token(context)};

    internal static JsonNode? Read(Context context,string key)
    {
        try { return JsonNode.Parse(Preferences(context).GetString(key,null)??"null"); }
        catch (JsonException) { return null; }
    }
    internal static void Write(Context context,string key,JsonNode? value) =>
        Preferences(context).Edit()!.PutString(key,value?.ToJsonString())!.Commit();
}

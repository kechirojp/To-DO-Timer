using System.Text.Json.Nodes;

namespace TodoTimer;

internal abstract class UiBridge
{
    internal abstract string Platform { get; }
    protected abstract string? Origin { get; }
    protected abstract string? Token { get; }
    protected abstract void StoreConnection(string? origin, string? token);
    protected abstract void OpenLink(Uri uri);

    internal async Task<JsonObject> Dispatch(JsonNode? input)
    {
        var response = new JsonObject { ["id"] = input?["id"]?.DeepClone() };
        try
        {
            var name = input?["name"]?.GetValue<string>();
            var value = input?["value"];
            response["result"] = name switch
            {
                "status" => await Status(),
                "origin" => ChangeOrigin(value?["origin"]?.GetValue<string>()),
                "api" => await Call(value),
                _ => await Local(name, value)
            };
        }
        catch (ApiException error) { response["error"] = error.Message; response["status"] = error.Status; }
        catch (InvalidOperationException error) { response["error"] = error.Message; }
        catch { response["error"] = "操作を完了できませんでした。"; }
        return response;
    }

    protected virtual Task<JsonObject> Status() => Task.FromResult(new JsonObject {
        ["platform"]=Platform, ["connected"]=Token is not null, ["origin"]=Origin??""
    });

    private JsonObject ChangeOrigin(string? value)
    {
        var origin = DeviceApi.ParseOrigin(value).GetLeftPart(UriPartial.Authority);
        if (Token is not null && origin!=Origin) throw new InvalidOperationException("接続先を変える前にログアウトしてください。");
        StoreConnection(origin, Token);
        return new();
    }

    private async Task<JsonNode?> Call(JsonNode? value)
    {
        var route = value?["route"]?.GetValue<string>();
        if (route is null) throw new InvalidOperationException("同期操作が見つかりません。");
        var api = new DeviceApi { Origin=Origin, Token=Token };
        JsonNode? result;
        try { result=await api.Call(route,value?["body"]); }
        catch (ApiException error) when (error.Status==401 && (!route.StartsWith("auth/",StringComparison.Ordinal)||route=="auth/logout"))
        {
            if (Token==api.Token) StoreConnection(Origin,null);
            if (route=="auth/logout") return new JsonObject {["ok"]=true};
            throw;
        }
        if (route=="auth/start" && result is JsonObject start)
        {
            var authorization = new Uri(start["url"]!.GetValue<string>());
            if (authorization.Scheme!="https" || authorization.Host!="accounts.google.com")
                throw new InvalidOperationException("Google のログインページを開けません。");
            OpenLink(authorization);
            start.Remove("url");
        }
        if (route=="auth/poll" && result?["token"] is JsonNode token)
        {
            StoreConnection(Origin,token.GetValue<string>());
            return new JsonObject { ["connected"]=true };
        }
        if (!route.StartsWith("auth/",StringComparison.Ordinal) && Token!=api.Token)
            throw new ApiException(401,"同期の接続状態が変わりました。");
        if (route=="auth/logout" && Token==api.Token) StoreConnection(Origin,null);
        if (result?["alarms"] is JsonArray) await SnapshotReceived(result);
        return result;
    }

    protected virtual Task SnapshotReceived(JsonNode result) => Task.CompletedTask;

    protected virtual Task<JsonNode?> Local(string? action, JsonNode? value) =>
        throw new InvalidOperationException("この端末で利用できない操作です。");
}

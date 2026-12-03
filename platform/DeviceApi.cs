using System.Text.Json;
using System.Text.Json.Nodes;

namespace TodoTimer;

internal sealed class DeviceApi
{
    private static readonly HttpClient Client = new(new HttpClientHandler { AllowAutoRedirect=false }) { Timeout = TimeSpan.FromSeconds(20) };
    private static readonly HashSet<string> Routes =
        ["auth/start", "auth/poll", "auth/logout", "snapshot", "calendars", "calendar", "mutate", "device", "mcp/keys"];

    internal static Uri ParseOrigin(string? value)
    {
        if (!Uri.TryCreate(value, UriKind.Absolute, out var uri) ||
            (uri.Scheme != "https" && !(uri.Scheme == "http" && uri.IsLoopback)) ||
            uri.AbsolutePath != "/" || uri.UserInfo.Length+uri.Query.Length+uri.Fragment.Length != 0)
            throw new InvalidOperationException("同期サーバーの HTTPS アドレスを入力してください。");
        return uri;
    }

    internal string? Token { get; set; }
    internal string? Origin { get; set; }

    internal async Task<JsonNode?> Call(string route, JsonNode? data = null,CancellationToken cancellation=default)
    {
        if (!Routes.Contains(route)) throw new InvalidOperationException("同期操作が見つかりません。");
        var origin = ParseOrigin(Origin);
        using var request = new HttpRequestMessage(data is null ? HttpMethod.Get : HttpMethod.Post, new Uri(origin, "/api/"+route));
        if (Token is not null) request.Headers.Authorization = new("Bearer", Token);
        if (data is not null) request.Content = new StringContent(data.ToJsonString(),System.Text.Encoding.UTF8,"application/json");
        try
        {
            using var response = await Client.SendAsync(request,cancellation);
            var result = JsonNode.Parse(await response.Content.ReadAsStringAsync(cancellation));
            if (!response.IsSuccessStatusCode)
                throw new ApiException((int)response.StatusCode, result?["error"]?.GetValue<string>() ?? "同期に失敗しました。");
            return result;
        }
        catch (Exception ex) when (!cancellation.IsCancellationRequested && ex is HttpRequestException or TaskCanceledException or JsonException)
        {
            throw new ApiException(0, "同期サーバーに接続できません。");
        }
    }
}

internal sealed class ApiException(int status, string message) : Exception(message)
{
    internal int Status { get; } = status;
}

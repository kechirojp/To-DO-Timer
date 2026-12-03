using System.Buffers.Binary;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace TodoTimer;

internal static class FocusHost
{
    internal static void Run()
    {
        using var input=Console.OpenStandardInput();
        using var output=Console.OpenStandardOutput();
        Span<byte> length=stackalloc byte[4];
        try
        {
            input.ReadExactly(length);
            var size=BinaryPrimitives.ReadInt32LittleEndian(length);
            if (size<1||size>4096) return;
            var data=new byte[size];
            input.ReadExactly(data);
            if (JsonNode.Parse(data)?["watch"]?.GetValue<bool>()!=true) return;
            ExtensionLink.MarkSeen();
            var previous="";
            while (true)
            {
                var state=ReadFocus().ToJsonString();
                if (state!=previous)
                {
                    var result=Encoding.UTF8.GetBytes(state);
                    BinaryPrimitives.WriteInt32LittleEndian(length,result.Length);
                    output.Write(length);
                    output.Write(result);
                    output.Flush();
                    previous=state;
                }
                Thread.Sleep(300);
            }
        }
        catch (Exception error) when (error is IOException or JsonException or InvalidOperationException) { }
    }

    private static JsonNode ReadFocus()
    {
        try
        {
            return JsonNode.Parse(File.ReadAllText(Path.Combine(WindowsBridge.Data,"focus.json")))??new JsonObject();
        }
        catch (Exception error) when (error is IOException or JsonException or InvalidOperationException) {return new JsonObject();}
    }
}

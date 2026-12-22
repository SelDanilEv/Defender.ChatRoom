using System.Globalization;
using System.Text.Json;

namespace Defender.ChatRoom.Services;

public static class ResumeRequest
{
    private const int MaxLivePeers = 50;
    private const int MaxCloseCode = 4999;
    private const int MaxSeconds = 86400;
    private const string Unknown = "unknown";

    private static readonly HashSet<string> NetworkTypes = new(StringComparer.Ordinal)
    {
        "wifi", "cellular", "ethernet", "none", "bluetooth", "wimax", "mixed", "other", Unknown
    };

    public static bool IsResume(JsonElement data) =>
        data.TryGetProperty("resume", out var resume) && resume.ValueKind == JsonValueKind.True;

    public static List<string> ReadLivePeers(JsonElement data)
    {
        if (!data.TryGetProperty("livePeers", out var peers) || peers.ValueKind != JsonValueKind.Array)
        {
            return new List<string>();
        }

        return peers.EnumerateArray()
            .Select(ReadString)
            .OfType<string>()
            .Where(peer => !string.IsNullOrWhiteSpace(peer))
            .Take(MaxLivePeers)
            .ToList();
    }

    public static void LogDropInfo(string connectionId, JsonElement data)
    {
        if (!data.TryGetProperty("dropInfo", out var info) || info.ValueKind != JsonValueKind.Object)
        {
            return;
        }

        var clientId = string.Concat(connectionId.Where(c => !char.IsControl(c)));
        Console.WriteLine(
            $"[{DateTime.UtcNow:yyyy-MM-dd HH:mm:ss} UTC] Drop info - ClientId: {clientId}, "
            + $"closeCode={Number(info, "closeCode", MaxCloseCode)}, "
            + $"downSeconds={Number(info, "downSeconds", MaxSeconds)}, "
            + $"wentOffline={Flag(info, "wentOffline")}, "
            + $"wasHidden={Flag(info, "wasHidden")}, "
            + $"timerGapSeconds={Number(info, "timerGapSeconds", MaxSeconds)}, "
            + $"networkBefore={Network(info, "networkBefore")}, "
            + $"networkAfter={Network(info, "networkAfter")}");
    }

    private static string Number(JsonElement info, string property, int max)
    {
        return info.TryGetProperty(property, out var value)
            && value.ValueKind == JsonValueKind.Number
            && value.TryGetDouble(out var number)
            && double.IsFinite(number)
                ? Math.Clamp(number, 0, max).ToString("0.###", CultureInfo.InvariantCulture)
                : Unknown;
    }

    private static string Flag(JsonElement info, string property)
    {
        if (!info.TryGetProperty(property, out var value))
        {
            return Unknown;
        }

        return value.ValueKind switch
        {
            JsonValueKind.True => "true",
            JsonValueKind.False => "false",
            _ => Unknown
        };
    }

    private static string Network(JsonElement info, string property)
    {
        return info.TryGetProperty(property, out var value)
            && ReadString(value) is { } network
            && NetworkTypes.Contains(network)
                ? network
                : Unknown;
    }

    private static string? ReadString(JsonElement value)
    {
        if (value.ValueKind != JsonValueKind.String)
        {
            return null;
        }

        try
        {
            return value.GetString();
        }
        catch (InvalidOperationException)
        {
            return null;
        }
    }
}

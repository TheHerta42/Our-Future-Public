using System.Text.Json;
using System.Text.Json.Nodes;

namespace OurFuture.WorkBuddy;

internal sealed class WorkBuddyEdition
{
    internal static readonly WorkBuddyEdition Domestic = new("workbuddy", "WorkBuddy（国内版）", "WorkBuddy", ["WorkBuddy", "WorkBuddy-app"]);
    internal static readonly WorkBuddyEdition International = new("workbuddy-intl", "WorkBuddy AI（国际版）", "WorkBuddy International", ["WorkBuddyAI", "WorkBuddyAI-app"]);

    private WorkBuddyEdition(string member, string label, string directory, string[] processes)
    {
        Member = member;
        Label = label;
        Directory = directory;
        Processes = Array.AsReadOnly(processes);
    }

    internal string Member { get; }
    internal string Label { get; }
    internal string Directory { get; }
    internal IReadOnlyList<string> Processes { get; }
    internal bool IsInternational => this == International;

    internal string IdentityPath(string? customRoot) => customRoot is null
        ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Our Future", Directory)
        : IsInternational ? Path.Combine(customRoot, "international") : customRoot;

    internal bool MatchesExecutable(string filename) => Processes.Any(process =>
        string.Equals(filename, process + ".exe", StringComparison.OrdinalIgnoreCase));

    internal object Request(object body, JsonSerializerOptions options)
    {
        if (!IsInternational) return body;
        var scoped = JsonSerializer.SerializeToNode(body, options)?.AsObject()
            ?? throw new InvalidOperationException("缺少有效的设备请求。");
        scoped.Add("member", JsonValue.Create(Member));
        return scoped;
    }

    internal bool MatchesResponse(JsonElement body) => body.ValueKind == JsonValueKind.Object &&
        (body.TryGetProperty("member", out var member)
            ? member.ValueKind == JsonValueKind.String && member.GetString() == Member
            : !IsInternational);
}

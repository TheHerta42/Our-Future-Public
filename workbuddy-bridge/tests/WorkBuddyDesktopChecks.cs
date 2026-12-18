using OurFuture.WorkBuddy;
using System.Text.Json;

internal static class WorkBuddyDesktopChecks
{
    public static void Run()
    {
        if (!WorkBuddyEdition.International.MatchesExecutable("WorkBuddyAI-app.exe") ||
            !WorkBuddyEdition.International.MatchesExecutable("WorkBuddyAI.exe") ||
            WorkBuddyEdition.International.MatchesExecutable("WorkBuddy-app.exe") ||
            WorkBuddyEdition.Domestic.MatchesExecutable("WorkBuddyAI-app.exe"))
            throw new Exception("The signed native launcher and versioned renderer must stay separate by edition");

        const string sample = "[OF-TURN-AABBCC001122AABBCC001122] 工作台交办🐟请按要求作答";
        var captured = sample[..36];
        if (WorkBuddyDesktop.ConfirmedPrefix(captured, sample, 24, 48) != 36 ||
            WorkBuddyDesktop.ConfirmedPrefix(captured + "不是原文", sample, 24, 48) != -1 ||
            WorkBuddyDesktop.ConfirmedPrefix(captured, sample, 36, 48) != -1 ||
            WorkBuddyDesktop.ConfirmedPrefix(captured, sample, 24, 30) != -1 ||
            WorkBuddyDesktop.ConfirmedPrefix(sample[..(sample.IndexOf("🐟",StringComparison.Ordinal)+1)], sample, 36, 48) != -1 ||
            WorkBuddyDesktop.ConfirmedPrefix(sample, sample, 36, sample.Length) != sample.Length)
            throw new Exception("A partial Unicode draft must be an exact extension of the confirmed prefix");
        const string token = "AABBCC001122AABBCC001122";
        const string expected = "第一行\n\"第二行\"\\path";
        const string start = "OFBEGIN-" + token + " ";
        const string end = " OFEND-" + token;
        var encoded = JsonSerializer.Serialize(new { body = expected });
        var row = start + encoded + end;
        if (!WorkBuddyDesktop.TryReply(token, row, out var body) || body != expected)
            throw new Exception("Fresh reply did not round-trip losslessly");

        const string original = "路径 C:\\桌面\\🐟\r\n第二行\t\"有引号\"";
        var prompt = WorkBuddyDesktop.BuildPrompt(token, original);
        if (WorkBuddyDesktop.MatchesOriginal(prompt, original) != token ||
            WorkBuddyDesktop.MatchesOriginal(prompt, original + "其他任务") != null ||
            WorkBuddyDesktop.MatchesOriginal(prompt + "附言", original) != null ||
            WorkBuddyDesktop.MatchesOriginal(prompt.Replace(token, "invalid"), original) != null)
            throw new Exception("Recovery preview accepted an ambiguous, truncated or unrelated exchange");
        const string before = "（请按 JSON 字符串还原全部正文及换行）：", after = "。工作台回传格式：";
        int begin = prompt.IndexOf(before, StringComparison.Ordinal) + before.Length;
        int finish = prompt.IndexOf(after, begin, StringComparison.Ordinal);
        if (prompt.Any(char.IsControl) || JsonSerializer.Deserialize<string>(prompt[begin..finish]) != original)
            throw new Exception("Multiline Unicode task could synthesize input keys or lose its original content");
        if (!WorkBuddyDesktop.IsWelcomePlaceholder("今天帮你做些什么？ @ 添加上下文， /调用技能与指令") ||
            WorkBuddyDesktop.IsWelcomePlaceholder("今天帮你做些什么？ @ 添加上下文， /调用技能与指令。"))
            throw new Exception("Welcome placeholder was not distinguished from an actual draft");
        if (prompt.Contains(start) || prompt.Contains(end))
            throw new Exception("Outgoing prompt could match the reply detector");
        foreach (var invalid in new[] { prompt, start + encoded, row + " unrelated",
            start + "{\"body\":\"a\",\"body\":\"b\"}" + end, start + "{\"body\":false}" + end,
            start + "{\"body\":\" \"}" + end, start + "{}" + end, start + "unfinished" + end })
        {
            if (WorkBuddyDesktop.TryReply(token, invalid, out _)) throw new Exception("Malformed reply accepted");
        }
        if (WorkBuddyDesktop.TryReply("stale-turn", row, out _)) throw new Exception("Stale reply accepted");
        var owner = (IntPtr)31;
        if (!ExplicitClipboard.IsCurrentWrite(8, 8, owner, owner) || ExplicitClipboard.IsCurrentWrite(8, 9, owner, owner) ||
            ExplicitClipboard.IsCurrentWrite(8, 8, owner, (IntPtr)32) || ExplicitClipboard.IsCurrentWrite(0, 0, owner, owner))
            throw new Exception("Cleanup must require our published text, same sequence and same clipboard owner");
    }
}

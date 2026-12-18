using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace OurFuture.WorkBuddy;

internal interface IWorkBuddyDesktop
{
    void Bind(string projectId, string taskId, string? previousAnchor);
    string? VerifiedAnchor { get; }
    string? SentToken { get; }
    void PrepareModel(string? requestedModel, CancellationToken cancel);
    void PreparePaste(CancellationToken cancel);
    void Send(string text, bool workflow, CancellationToken cancellationToken);
    string WaitForFinalReply(CancellationToken cancellationToken);
    string RecoverFinalReply(string projectId, string taskId, string originalText, string token, CancellationToken cancel);
}

internal sealed record TurnScope(string ProjectId, string TaskId, string HandoffId, string RunId, string ClaimId, string InputVersion);
internal sealed record DesktopDelivery(string ProjectId, string TaskId, string HandoffId, string RunId, string ClaimId, string InputVersion,
    string Text, string State, string? WorkflowStage = null, string? RequestedModel = null)
{
    public TurnScope Scope => new(ProjectId, TaskId, HandoffId, RunId, ClaimId, InputVersion);
}

internal sealed record PendingReply(TurnScope Scope, string Text, bool AwaitConfirmed, string? VerifiedAnchor,
    bool Recovery = false, string? SentToken = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ReportedModel = null);

internal sealed class HubDenied(HttpStatusCode status, string? code)
    : InvalidOperationException($"Hub 拒绝这次操作（HTTP {(int)status}，{code ?? "unknown"}）。")
{
    public bool Closed => code is "BRIDGE_DELIVERY_CLOSED" or "BRIDGE_DELIVERY_SCOPE" or "TASK_ARCHIVED";
    public bool StateConflict => code == "BRIDGE_STATE_CONFLICT";
    public bool WorkflowReplyInvalid => code == "BRIDGE_WORKFLOW_RECEIPT_INVALID";
    public bool RecoveryRejected => Closed || StateConflict || code is "BRIDGE_RECOVERY_UNAVAILABLE" or "BRIDGE_RECOVERY_TOKEN_MISMATCH";
    public bool TaskUnavailable => code == "BRIDGE_TASK_UNAVAILABLE";
}

internal sealed class AutoHub(HttpClient http, string projectId, string taskId, WorkBuddyEdition? edition = null)
{
    private readonly WorkBuddyEdition target = edition ?? WorkBuddyEdition.Domestic;
    private static readonly JsonSerializerOptions WebJson = new(JsonSerializerDefaults.Web);
    private sealed record TransitionRequest(string ProjectId, string TaskId, string HandoffId, string RunId, string ClaimId,
        string InputVersion, string RequestId, string State,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ReviewReason,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? TurnToken,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ReportedModel);
    private sealed record ReplyRequest(string ProjectId, string TaskId, string HandoffId, string RunId, string ClaimId,
        string InputVersion, string RequestId, string Text,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? TurnToken);
    public string ProjectId => projectId;
    public string TaskId => taskId;

    private JsonElement Post(string path, object payload, CancellationToken cancel)
    {
        using var response = http.PostAsJsonAsync(path, target.Request(payload, WebJson), cancel).GetAwaiter().GetResult();
        if ((int)response.StatusCode >= 500 || response.StatusCode == HttpStatusCode.TooManyRequests)
            throw new HttpRequestException("Hub 暂时不可用。");
        var bytes = response.Content.ReadAsByteArrayAsync(cancel).GetAwaiter().GetResult();
        using var doc = JsonDocument.Parse(bytes);
        var body = doc.RootElement;
        if (!response.IsSuccessStatusCode)
            throw new HubDenied(response.StatusCode, body.TryGetProperty("code", out var code) ? code.GetString() : null);
        if (!target.MatchesResponse(body)) throw new InvalidOperationException("Hub 返回的 WorkBuddy 版本与当前设备不符。");
        return body.Clone();
    }

    public DesktopDelivery? Lease(CancellationToken cancel, string? handoffId = null, string? expectedText = null)
    {
        object payload = handoffId is null ? new { projectId, taskId } : new { projectId, taskId, handoffId,
            expectedTextHash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(expectedText!))).ToLowerInvariant() };
        var turn = ReadLease(payload, cancel);
        if (turn is not null && handoffId is not null &&
            (turn.HandoffId != handoffId || turn.Text != expectedText || turn.WorkflowStage is not null))
            throw new InvalidOperationException("Hub 返回的交办编号或原文与本次粘贴授权不符。");
        return turn;
    }

    public DesktopDelivery? LeaseWorkflow(string handoffId, CancellationToken cancel)
    {
        var turn = ReadLease(new { projectId, taskId, workflowHandoffId = handoffId }, cancel);
        if (turn is not null && (turn.HandoffId != handoffId || string.IsNullOrWhiteSpace(turn.WorkflowStage)))
            throw new InvalidOperationException("Hub 返回的阶段交办与本次粘贴授权不符。");
        return turn;
    }

    private DesktopDelivery? ReadLease(object payload, CancellationToken cancel)
    {
        var value = Post("/v1/lease", payload, cancel).GetProperty("delivery");
        return value.ValueKind == JsonValueKind.Null ? null : ReadDelivery(value);
    }

    public DesktopDelivery Recovery(string handoffId, string turnToken, CancellationToken cancel)
    {
        var value = Post("/v1/recovery", new { projectId, taskId, handoffId, turnToken }, cancel).GetProperty("delivery");
        var delivery = ReadDelivery(value);
        if (delivery.HandoffId != handoffId || delivery.State != "needs_review")
            throw new InvalidOperationException("Hub 未确认指定交办可回收。");
        return delivery;
    }

    private DesktopDelivery ReadDelivery(JsonElement value)
    {
        var turn = value.Deserialize<DesktopDelivery>(WebJson);
        if (turn is null || !target.MatchesResponse(value) || turn.ProjectId != projectId || turn.TaskId != taskId ||
            string.IsNullOrWhiteSpace(turn.HandoffId) || string.IsNullOrWhiteSpace(turn.ClaimId) ||
            string.IsNullOrWhiteSpace(turn.RunId) || string.IsNullOrWhiteSpace(turn.InputVersion) ||
            turn.State is not ("leased" or "sending" or "awaiting_reply" or "needs_review") ||
            string.IsNullOrWhiteSpace(turn.Text))
            throw new InvalidOperationException("领取结果缺少本项目事项的有效交办信息。");
        return turn;
    }

    public bool Transition(TurnScope s, string state, CancellationToken cancel, string? reviewReason = null, string? turnToken = null,
        string? reportedModel = null)
    {
        var payload = new TransitionRequest(s.ProjectId, s.TaskId, s.HandoffId, s.RunId, s.ClaimId, s.InputVersion,
            state + "-" + s.ClaimId, state, reviewReason, turnToken, reportedModel);
        var body = Post("/v1/transition", payload, cancel);
        if (!body.TryGetProperty("handoffId", out var handoff) || handoff.GetString() != s.HandoffId ||
            !body.TryGetProperty("state", out var phase) || phase.GetString() != state)
            throw new InvalidOperationException("Hub 未确认交办状态。");
        return !(body.TryGetProperty("replayed", out var replay) && replay.ValueKind == JsonValueKind.True);
    }

    public string Reply(PendingReply reply, CancellationToken cancel)
    {
        var s = reply.Scope;
        var anchor = reply.VerifiedAnchor;
        if (reply.Recovery && (anchor is null || anchor.Length != 34 || !anchor.StartsWith("[OF-TURN-", StringComparison.Ordinal)
            || !anchor.EndsWith(']') || !anchor[9..^1].All(char.IsAsciiHexDigit)))
            throw new InvalidOperationException("恢复记录缺少已验证的原回合编号。");
        var body = Post(reply.Recovery ? "/v1/recover-reply" : "/v1/reply", new ReplyRequest(
            s.ProjectId, s.TaskId, s.HandoffId, s.RunId, s.ClaimId, s.InputVersion,
            (reply.Recovery ? "recover-" : "reply-") + s.ClaimId, reply.Text, reply.Recovery ? anchor![9..^1] : null), cancel);
        if (!body.TryGetProperty("handoffId", out var handoff) || handoff.GetString() != s.HandoffId ||
            !body.TryGetProperty("accepted", out var accepted) || accepted.ValueKind != JsonValueKind.True ||
            !body.TryGetProperty("receiptId", out var receipt) || string.IsNullOrWhiteSpace(receipt.GetString()))
            throw new InvalidOperationException("Hub 未接受回复，已保留本地待回传记录。");
        return receipt.GetString()!;
    }
}

internal sealed class AutoWorker(AutoHub hub, IWorkBuddyDesktop desktop, IdentityFiles files, string pendingPath)
{
    private enum DeliveryResult { Completed, WaitingForDesktop, Unconfirmed }
    private bool bound;
    private string? lastMessage;
    private readonly string anchorPath = Path.ChangeExtension(pendingPath, ".thread.dpapi");

    private void Notice(string message)
    {
        if (message != lastMessage) Console.WriteLine(message);
        lastMessage = message;
    }

    public void Run(CancellationToken cancel)
    {
        int retrySeconds = 1;
        while (!cancel.IsCancellationRequested)
        {
            try
            {
                Tick(cancel);
                retrySeconds = 1;
            }
            catch (OperationCanceledException) when (cancel.IsCancellationRequested) { return; }
            catch (HubDenied error) when (error.Closed)
            {
                bound = false;
                Notice("原交办已关闭，等待工作台派发新的交办。");
            }
            catch (HubDenied error) when (error.TaskUnavailable)
            {
                Notice("事项当前不可执行，等待工作台恢复。");
                if (cancel.WaitHandle.WaitOne(TimeSpan.FromSeconds(5))) return;
                continue;
            }
            catch (Exception ex) when (ex is HttpRequestException or OperationCanceledException)
            {
                Notice("Hub 暂时离线，正在重连。");
                if (cancel.WaitHandle.WaitOne(TimeSpan.FromSeconds(retrySeconds))) return;
                retrySeconds = Math.Min(retrySeconds * 2, 30);
                continue;
            }
            cancel.WaitHandle.WaitOne(TimeSpan.FromSeconds(2));
        }
    }

    private PendingReply? LoadPending()
    {
        var bytes = files.LoadReply(pendingPath);
        if (bytes is null) return null;
        PendingReply? record;
        try { record = JsonSerializer.Deserialize<PendingReply>(bytes); }
        finally { CryptographicOperations.ZeroMemory(bytes); }
        if (record?.Scope?.ProjectId != hub.ProjectId || record.Scope.TaskId != hub.TaskId || record.Text is null)
            throw new InvalidOperationException("本地待回传记录与所选事项不符。");
        return record;
    }

    internal string Recover(string handoffId, string token, CancellationToken cancel, string? expectedHash = null)
    {
        if (!Guid.TryParseExact(handoffId, "D", out _) || token.Length != 24 || !token.All(char.IsAsciiHexDigit))
            throw new ArgumentException("请提供完整交办 UUID 和原消息标记中的 24 位十六进制编号。");
        void VerifyAnswer(string text)
        {
            if (expectedHash != null && !String.Equals(expectedHash, Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(text))), StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("待取回的回复与确认的预览不一致。");
        }
        token = token.ToUpperInvariant();
        var anchor = "[OF-TURN-" + token + "]";
        var pending = LoadPending();
        if (pending != null)
        {
            if (!pending.Recovery || pending.Scope.HandoffId != handoffId || pending.VerifiedAnchor != anchor)
                throw new InvalidOperationException("本事项已有其他待确认回复，请先核对原交办。");
        }
        else
        {
            var turn = hub.Recovery(handoffId, token, cancel);
            var text = desktop.RecoverFinalReply(hub.ProjectId, hub.TaskId, turn.Text, token, cancel);
            if (desktop.VerifiedAnchor != anchor || string.IsNullOrWhiteSpace(text) || text.Length > 64000)
                throw new InvalidOperationException("缺少原桌面回合的可验证完整回复。");
            VerifyAnswer(text);
            pending = new PendingReply(turn.Scope, text, true, anchor, true);
            Save(pending);
        }
        VerifyAnswer(pending.Text);
        try { return FlushRecovered(pending, cancel); }
        catch (HubDenied error) when (error.RecoveryRejected)
        {
            Archive();
            throw;
        }
    }

    private string FlushRecovered(PendingReply reply, CancellationToken cancel)
    {
        var receipt = hub.Reply(reply, cancel);
        files.SaveReply(anchorPath, JsonSerializer.SerializeToUtf8Bytes(reply.VerifiedAnchor));
        File.Delete(pendingPath);
        Notice("工作台已接受原交办的回执：" + receipt);
        return receipt;
    }

    internal void PasteOnce(string handoffId, string expectedText, CancellationToken cancel)
    {
        if (!Guid.TryParseExact(handoffId, "D", out _) || string.IsNullOrWhiteSpace(expectedText) || expectedText.Length > 16000)
            throw new ArgumentException("请提供完整交办 UUID 和 1 至 16000 个字符的准确原文。");
        PasteSingle(() => hub.Lease(cancel, handoffId, expectedText), "没有找到编号和原文均匹配且可发送的队首交办。", cancel);
    }

    internal void PasteWorkflowOnce(string handoffId, CancellationToken cancel)
    {
        if (!Guid.TryParseExact(handoffId, "D", out var id)) throw new ArgumentException("请提供当前工作流阶段的完整交办 UUID。");
        PasteSingle(() => hub.LeaseWorkflow(id.ToString("D"), cancel), "没有找到编号匹配且可发送的当前阶段交办。", cancel);
    }

    private void PasteSingle(Func<DesktopDelivery?> lease, string missing, CancellationToken cancel)
    {
        if (LoadPending() is not null) throw new InvalidOperationException("请先核对或回传本事项已保存在本机的回复。");
        var selected = lease();
        if (selected?.State != "leased")
            throw new InvalidOperationException(missing);
        if (ProcessDelivery(selected, cancel, singlePaste: true) != DeliveryResult.Completed)
            throw new InvalidOperationException("本次单次粘贴已结束，工作台尚未确认回执。");
    }

    // False means the handoff remains leased, waiting for its own desktop session.
    internal bool Tick(CancellationToken cancel)
    {
        // Replay a frozen result before asking for another turn, even if the Hub already accepted it.
        var pending = LoadPending();
        if (pending is not null)
        {
            if (pending.Recovery)
            {
                try { FlushRecovered(pending, cancel); }
                catch (HubDenied error) when (error.RecoveryRejected)
                {
                    Archive();
                    Notice("原回收请求已不再有效，回复已加密封存。");
                }
            }
            else Flush(pending, cancel);
            return true;
        }
        var delivery = hub.Lease(cancel);
        if (delivery is null) { Notice("等待工作台派单。"); return true; }
        return ProcessDelivery(delivery, cancel) != DeliveryResult.WaitingForDesktop;
    }

    private DeliveryResult ProcessDelivery(DesktopDelivery delivery, CancellationToken cancel, bool singlePaste = false)
    {
        var scope = delivery.Scope;
        if (delivery.State == "needs_review") { Notice("交办等待用户核对：" + scope.HandoffId); return DeliveryResult.Unconfirmed; }
        if (delivery.State != "leased")
        {
            // The previous UI turn is no longer observable from this process.
            hub.Transition(scope, "needs_review", cancel);
            Notice("已发送或发送结果未知，请在工作台核对交办：" + scope.HandoffId);
            return DeliveryResult.Unconfirmed;
        }
        if (!bound)
        {
            string? anchor = null;
            var checkpoint = files.LoadReply(anchorPath);
            if (checkpoint is not null)
            {
                try { anchor = JsonSerializer.Deserialize<string>(checkpoint); }
                finally { CryptographicOperations.ZeroMemory(checkpoint); }
                if (string.IsNullOrWhiteSpace(anchor)) throw new InvalidOperationException("已有会话标记无效，请核对原事项。");
            }
            try { desktop.Bind(scope.ProjectId, scope.TaskId, anchor); }
            catch (InvalidOperationException error)
            {
                Notice("等待 WorkBuddy 专用会话就绪：" + error.Message);
                return DeliveryResult.WaitingForDesktop;
            }
            bound = true;
        }
        try
        {
            desktop.PrepareModel(delivery.RequestedModel, cancel);
            if (singlePaste) desktop.PreparePaste(cancel);
        }
        catch (InvalidOperationException error)
        {
            Notice("等待 WorkBuddy 专用会话就绪：" + error.Message);
            return DeliveryResult.WaitingForDesktop;
        }
        cancel.ThrowIfCancellationRequested();
        if (!hub.Transition(scope, "sending", cancel)) return DeliveryResult.Unconfirmed;
        Notice("正在处理交办：" + scope.HandoffId);
        bool awaitConfirmed = false;
        string? sentToken = null;
        string reply;
        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
            timeout.CancelAfter(TimeSpan.FromMinutes(10));
            timeout.Token.ThrowIfCancellationRequested();
            desktop.Send(delivery.Text, delivery.WorkflowStage is not null, timeout.Token);
            sentToken = desktop.SentToken;
            if (sentToken is null || sentToken.Length != 24 || !sentToken.All(char.IsAsciiHexDigit))
                throw new InvalidOperationException("客户端未确认已发送回合的编号。");
            try
            {
                hub.Transition(scope, "awaiting_reply", cancel, turnToken: sentToken, reportedModel: delivery.RequestedModel);
                awaitConfirmed = true;
            }
            catch (Exception ex) when (!cancel.IsCancellationRequested && ex is HttpRequestException or TaskCanceledException)
            {
                Notice("已发送，Hub 暂时离线。收到完整回复后将本地暂存。");
            }
            reply = desktop.WaitForFinalReply(timeout.Token);
            if (string.IsNullOrWhiteSpace(reply)) throw new InvalidOperationException("客户端没有返回可核实的完整回复。");
        }
        catch (OperationCanceledException) when (cancel.IsCancellationRequested)
        {
            using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(2));
            try { hub.Transition(scope, "needs_review", stop.Token); }
            catch (Exception ex) when (ex is HttpRequestException or OperationCanceledException or HubDenied)
            {
                Notice("本次中断暂未确认，恢复连接时将核对原交办。");
            }
            throw;
        }
        catch (Exception ex) when (ex is not HubDenied)
        {
            bound = false;
            var reason = awaitConfirmed && ex is InvalidOperationException ? "reply_read_failed" :
                !awaitConfirmed && sentToken is null && desktop.SentToken is null && ex is InvalidOperationException ? "draft_incomplete" : null;
            hub.Transition(scope, "needs_review", cancel, reason);
            throw new InvalidOperationException("本轮已停止并进入核对，桥不会重发。 " + ex.Message, ex);
        }
        var pendingReply = new PendingReply(scope, reply, awaitConfirmed, desktop.VerifiedAnchor, SentToken: sentToken,
            ReportedModel: delivery.RequestedModel);
        Save(pendingReply);
        return Flush(pendingReply, cancel, reconcileQueue: !singlePaste) ? DeliveryResult.Completed : DeliveryResult.Unconfirmed;
    }

    private void Save(PendingReply reply) => files.SaveReply(pendingPath, JsonSerializer.SerializeToUtf8Bytes(reply));

    private bool Flush(PendingReply pending, CancellationToken cancel, bool reconcileQueue = true)
    {
        try
        {
            // A durable verified thread marker must precede ACK and deletion, also on reply replay.
            // An empty historical marker deliberately prevents silently binding another blank thread.
            files.SaveReply(anchorPath, JsonSerializer.SerializeToUtf8Bytes(pending.VerifiedAnchor));
            if (pending.Text.Length > 64000)
            {
                hub.Transition(pending.Scope, "needs_review", cancel);
                Archive();
                Notice("回复超出 64000 字符，完整内容已加密封存，工作台交办待核对。");
                return false;
            }
            if (!pending.AwaitConfirmed)
            {
                hub.Transition(pending.Scope, "awaiting_reply", cancel, turnToken: pending.SentToken, reportedModel: pending.ReportedModel);
                pending = pending with { AwaitConfirmed = true };
                Save(pending);
            }
            var id = hub.Reply(pending, cancel);
            File.Delete(pendingPath);
            Notice("工作台已接受回执：" + id);
            return true;
        }
        catch (HubDenied error) when (error.Closed)
        {
            Archive();
            Notice("原交办已失效，本轮回复已加密封存。");
        }
        catch (HubDenied error) when (error.WorkflowReplyInvalid)
        {
            Archive();
            Notice("工作台已保留回复，等待核对工作流回执：" + pending.Scope.HandoffId);
        }
        catch (HubDenied error) when (error.StateConflict && reconcileQueue)
        {
            // Retain the pending reply until the issuing Hub confirms this exact claim is in review.
            var current = hub.Lease(cancel);
            if (current?.Scope == pending.Scope && current.State == "needs_review")
            {
                Archive();
                Notice("原交办已进入核对，桌面回复已加密封存：" + pending.Scope.HandoffId);
            }
            else Notice("Hub 交办状态已变更，仍保留原回复等待核实：" + pending.Scope.HandoffId);
        }
        return false;
    }

    private void Archive() => File.Move(pendingPath, pendingPath + "." + Guid.NewGuid().ToString("N") + ".review");
}

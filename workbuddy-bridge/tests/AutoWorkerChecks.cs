using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using OurFuture.WorkBuddy;

internal sealed class DesktopDouble : IWorkBuddyDesktop
{
    public int Binds;
    public int Sends;
    public int Readbacks;
    public bool Uncertain;
    public TimeSpan ReplyDelay;
    public Action? WhileWriting;
    public Action? WhilePreparing;
    public Action<string?>? WhilePreparingModel;
    public Func<string, string>? ReplyForPrompt;
    public string? VerifiedAnchor { get; private set; }
    public static readonly string Turn = Convert.ToHexString(System.Security.Cryptography.RandomNumberGenerator.GetBytes(12));
    public string? SentToken => activeTurn ? Turn : null;
    public string? VisibleAnchor;
    public string? BoundAnchor;
    private bool activeTurn;
    private string reply = "";
    public void Bind(string projectId, string taskId, string? previousAnchor)
    {
        Binds++;
        if (VisibleAnchor != previousAnchor) throw new InvalidOperationException("错会话");
        BoundAnchor = previousAnchor;
        activeTurn = false;
    }
    public void Send(string text, bool workflow, CancellationToken cancellationToken)
    {
        if (workflow != (ReplyForPrompt != null)) throw new InvalidOperationException("Unexpected WorkBuddy input mode");
        WhileWriting?.Invoke();
        cancellationToken.ThrowIfCancellationRequested();
        if (activeTurn) throw new Exception("Previous turn was not released");
        activeTurn = true;
        reply = ReplyForPrompt?.Invoke(text) ?? (text switch
        {
            "第一行\nsecond line" => "仅在测试中产生的完整回复",
            "second task message" => "本事项第二轮的回复",
            _ => throw new Exception("Wrong draft"),
        });
        Sends++;
        if (Uncertain) throw new InvalidOperationException("目标窗口改变");
    }
    public void PreparePaste(CancellationToken cancel)
    {
        WhilePreparing?.Invoke();
        cancel.ThrowIfCancellationRequested();
    }
    public void PrepareModel(string? requestedModel, CancellationToken cancel)
    {
        cancel.ThrowIfCancellationRequested();
        WhilePreparingModel?.Invoke(requestedModel);
    }
    public string WaitForFinalReply(CancellationToken token)
    {
        if (ReplyDelay > TimeSpan.Zero && token.WaitHandle.WaitOne(ReplyDelay))
            token.ThrowIfCancellationRequested();
        VerifiedAnchor = VisibleAnchor = "verified-" + Sends;
        activeTurn = false;
        return reply;
    }
    public string RecoverFinalReply(string projectId, string taskId, string originalText, string token, CancellationToken cancel)
    {
        Readbacks++;
        if (VisibleAnchor != "[OF-TURN-" + token + "]" || originalText != "第一行\nsecond line")
            throw new InvalidOperationException("Wrong original turn");
        VerifiedAnchor = VisibleAnchor;
        return "仅在测试中产生的完整回复";
    }
}

internal sealed class HubDouble : HttpMessageHandler
{
    public string TaskId = "t";
    public string State = "leased";
    public string LeaseClaim = "c";
    public string? CloseAtTransition;
    public Action? OnIdle;
    public bool DropReplyAck;
    public bool ExpireReply;
    public bool DropAwaitAck;
    public string? RequestedModel;
    public int ModelConfirmations;
    public bool WrongTask;
    public string HandoffId = "h";
    public int Leases;
    public string? LeaseDigest;
    public int Commits;
    public int Posts;
    private string? acceptedId;
    private readonly HashSet<string> transitions = [];

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken token)
    {
        var payload = (await req.Content!.ReadFromJsonAsync<JsonElement>(token));
        if (payload.GetProperty("projectId").GetString() != "p" || payload.GetProperty("taskId").GetString() != TaskId)
            throw new Exception("Wrong delivery scope");
        object body;
        switch (req.RequestUri!.AbsolutePath)
        {
            case "/v1/lease":
                Leases++;
                if (payload.TryGetProperty("expectedTextHash", out var digest)) LeaseDigest = digest.GetString();
                if (State == "accepted") OnIdle?.Invoke();
                body = new { delivery = State == "accepted" ? null : new { projectId = "p", taskId = WrongTask ? "other" : TaskId,
                    handoffId = HandoffId, runId = "r", claimId = LeaseClaim, inputVersion = "v1", text = "第一行\nsecond line", state = State, requestedModel = RequestedModel } };
                break;
            case "/v1/recovery":
                body = new { delivery = new { projectId = "p", taskId = TaskId, handoffId = HandoffId, runId = "r",
                    claimId = LeaseClaim, inputVersion = "v1", text = "第一行\nsecond line", state = State } };
                break;
            case "/v1/transition":
                var next = payload.GetProperty("state").GetString()!;
                if (next == "awaiting_reply" && RequestedModel != null)
                {
                    if (payload.GetProperty("reportedModel").GetString() != RequestedModel)
                        throw new Exception("A model-pinned turn did not prove the frozen model");
                    ModelConfirmations++;
                }
                else if (payload.TryGetProperty("reportedModel", out _)) throw new Exception("Unexpected model proof");
                if (next == CloseAtTransition)
                {
                    CloseAtTransition = null;
                    LeaseClaim = "replacement-claim";
                    State = "leased";
                    var beforeSend = next == "sending";
                    return new HttpResponseMessage(beforeSend ? HttpStatusCode.Forbidden : HttpStatusCode.Conflict)
                        { Content = JsonContent.Create(new { code = beforeSend ? "BRIDGE_DELIVERY_SCOPE" : "BRIDGE_DELIVERY_CLOSED" }) };
                }
                if (State == "needs_review") return StateConflict();
                var id = payload.GetProperty("requestId").GetString()!;
                var fresh = transitions.Add(id);
                if (fresh) State = next;
                if (DropAwaitAck && next == "awaiting_reply") { DropAwaitAck = false; throw new HttpRequestException("lost ACK"); }
                body = new { handoffId = HandoffId, state = next, replayed = !fresh };
                break;
            case "/v1/reply":
            case "/v1/recover-reply":
                Posts++;
                if (ExpireReply) State = "needs_review";
                var recovery = req.RequestUri.AbsolutePath == "/v1/recover-reply";
                if (recovery && payload.GetProperty("turnToken").GetString() != DesktopDouble.Turn)
                    throw new Exception("Missing verified token");
                if (!recovery && State == "needs_review") return StateConflict();
                var replyId = payload.GetProperty("requestId").GetString();
                if (payload.GetProperty("text").GetString() != "仅在测试中产生的完整回复") throw new Exception("Wrong reply");
                if (acceptedId == null && (State == "awaiting_reply" || recovery && State == "needs_review"))
                    { acceptedId = replyId; Commits++; State = "accepted"; }
                if (acceptedId != replyId) throw new Exception("Reply not idempotent");
                if (DropReplyAck) { DropReplyAck = false; throw new HttpRequestException("lost ACK"); }
                body = new { handoffId = HandoffId, receiptId = "test-receipt", accepted = true };
                break;
            default: throw new Exception("Unexpected method");
        }
        return new HttpResponseMessage(HttpStatusCode.OK) { Content = JsonContent.Create(body) };
    }

    private static HttpResponseMessage StateConflict() => new(HttpStatusCode.Conflict)
        { Content = JsonContent.Create(new { code = "BRIDGE_STATE_CONFLICT" }) };
}

internal static class Checks
{
    private static void Check(bool condition, string detail)
    {
        if (!condition) throw new Exception(detail);
    }

    [STAThread]
    private static int Main(string[] args)
    {
        WorkBuddyDesktopChecks.Run();
        foreach (var input in new[] { "", "q" })
        {
            using var cancellation = new CancellationTokenSource();
            using var pipe = new StringReader(input);
            int result = Program.RunWithParentPipe(pipe, cancellation, token =>
            {
                Check(token.WaitHandle.WaitOne(TimeSpan.FromSeconds(3)), "Parent pipe did not cancel the worker");
                token.ThrowIfCancellationRequested();
                return 1;
            });
            Check(result == 0 && cancellation.IsCancellationRequested, "Parent stop was not graceful");
        }
        if ((args.Length is 4 or 5) && args[0] is "--fixture-supervise" or "--fixture-supervise-intl")
        {
            var edition = args[0] == "--fixture-supervise-intl" ? WorkBuddyEdition.International : WorkBuddyEdition.Domestic;
            var files = new IdentityFiles(edition.IdentityPath(args[1]));
            using var device = files.LoadDevice();
            using var http = Program.OpenTaskClient(files, device, args[2], args[3], out var journal, edition);
            var desktop = new DesktopDouble { ReplyForPrompt = SuperviseFixture };
            var worker = new AutoWorker(new AutoHub(http, args[2], args[3], edition), desktop, files, journal);
            if (args.Length == 5) worker.PasteWorkflowOnce(args[4], default);
            else worker.Tick(default);
            Check(desktop.Binds == 1 && desktop.Sends == 1 && !File.Exists(journal), "WorkBuddy did not complete the supervision handoff");
            return 0;
        }
        if ((args.Length == 5 && args[0] is "--fixture-turns" or "--fixture-turns-intl") ||
            (args.Length == 4 && args[0] is "--fixture-ui-turns" or "--fixture-one" or "--fixture-one-intl"))
        {
            // This test executable substitutes only the visible desktop. The TLS client and worker are production code.
            var edition = args[0] is "--fixture-turns-intl" or "--fixture-one-intl" ? WorkBuddyEdition.International : WorkBuddyEdition.Domestic;
            var files = new IdentityFiles(edition.IdentityPath(args[1]));
            using var device = files.LoadDevice();
            using var http = Program.OpenTaskClient(files, device, args[2], args[3], out var journal, edition);
            var desktop = new DesktopDouble
            {
                ReplyDelay = args[0] == "--fixture-ui-turns" ? TimeSpan.FromSeconds(4) : TimeSpan.Zero,
            };
            var worker = new AutoWorker(new AutoHub(http, args[2], args[3], edition), desktop, files, journal);
            worker.Tick(default);
            if (args[0] is "--fixture-one" or "--fixture-one-intl")
            {
                Check(desktop.Binds == 1 && desktop.Sends == 1 && !File.Exists(journal), "The fixture turn did not complete");
                return 0;
            }
            if (args.Length == 5)
                worker.PasteOnce(args[4], "second task message", default);
            else worker.Tick(default);
            Check(desktop.Binds == 1 && desktop.Sends == 2 && !File.Exists(journal), "Two fixture turns did not complete");
            return 0;
        }
        var root = Path.Combine(Path.GetTempPath(), "workbuddy-check-" + Guid.NewGuid().ToString("N"));
        try
        {
            var files = new IdentityFiles(root);
            var journal = files.ReplyFile("hub", "device", "p", "t");
            using var handler = new HubDouble { DropReplyAck = true, DropAwaitAck = true };
            using var http = new HttpClient(handler) { BaseAddress = new Uri("https://127.0.0.1/") };
            var hub = new AutoHub(http, "p", "t");
            var desktop = new DesktopDouble();
            var worker = new AutoWorker(hub, desktop, files, journal);
            try { worker.Tick(default); throw new Exception("Expected lost return ACK"); }
            catch (HttpRequestException) { }
            Check(desktop.Binds == 1 && desktop.Sends == 1 && handler.Commits == 1 && File.Exists(journal), "Durable final reply missing");
            Check(!Encoding.UTF8.GetString(File.ReadAllBytes(journal)).Contains("仅在测试中"), "Journal plaintext");
            var restarted = new DesktopDouble();
            worker = new AutoWorker(hub, restarted, files, journal);
            worker.Tick(default);
            Check(handler.Posts == 2 && handler.Commits == 1 && restarted.Sends == 0 && restarted.Binds == 0 && !File.Exists(journal), "Lost ACK recovery failed");
            handler.State = "leased";
            Check(!worker.Tick(default), "A different desktop conversation must remain waiting");
            Check(restarted.Sends == 0, "Restart rebound an unrelated blank window");
            restarted.VisibleAnchor = "verified-1";
            worker.Tick(default);
            Check(restarted.BoundAnchor == "verified-1", "Restart ignored original thread marker");
            handler.State = "sending";
            worker.Tick(default);
            Check(handler.State == "needs_review" && restarted.Sends == 0, "Uncertain send replayed");
            handler.State = "leased";
            handler.WrongTask = true;
            try { worker.Tick(default); throw new Exception("Expected cross-task rejection"); }
            catch (InvalidOperationException) { }
            Check(restarted.Binds == 2, "Wrong task touched desktop");
            using var uncertainHub = new HubDouble { TaskId = "other-task" };
            using var secondHttp = new HttpClient(uncertainHub) { BaseAddress = new Uri("https://127.0.0.1/") };
            var uncertainDesktop = new DesktopDouble { Uncertain = true };
            var otherJournal = files.ReplyFile("hub", "device", "p", "other-task");
            var uncertainWorker = new AutoWorker(new AutoHub(secondHttp, "p", "other-task"), uncertainDesktop, files, otherJournal);
            try { uncertainWorker.Tick(default); throw new Exception("Expected uncertain desktop"); }
            catch (InvalidOperationException) { }
            uncertainWorker.Tick(default);
            Check(uncertainHub.State == "needs_review" && uncertainDesktop.Sends == 1 && uncertainHub.Commits == 0, "Ambiguous UI send was retried");
            Check(uncertainDesktop.BoundAnchor is null, "Different task received old thread checkpoint");
            foreach (var confirmed in new[] { false, true })
            {
                var taskId = "offline-" + confirmed;
                var frozenPath = files.ReplyFile("hub", "device", "p", taskId);
                var scope = new TurnScope("p", taskId, "h", "r", "c", "v1");
                files.SaveReply(frozenPath, JsonSerializer.SerializeToUtf8Bytes(
                    new PendingReply(scope, "断线时保存的完整回复", confirmed, "verified-2")));
                using var offline = new HubDouble { TaskId = taskId, State = "needs_review", LeaseClaim = "other-claim" };
                using var offlineHttp = new HttpClient(offline) { BaseAddress = new Uri("https://127.0.0.1/") };
                var offlineDesktop = new DesktopDouble();
                var recover = new AutoWorker(new AutoHub(offlineHttp, "p", taskId), offlineDesktop, files, frozenPath);
                recover.Tick(default);
                Check(File.Exists(frozenPath), "Unrelated claim archived the pending reply");
                offline.LeaseClaim = scope.ClaimId;
                recover.Tick(default);
                var archive = Directory.GetFiles(Path.GetDirectoryName(frozenPath)!, Path.GetFileName(frozenPath) + ".*.review").Single();
                Check(!File.Exists(frozenPath) && !Encoding.UTF8.GetString(File.ReadAllBytes(archive)).Contains("断线"),
                    "Timed-out reply was not archived securely");
                recover.Tick(default);
                Check(offlineDesktop.Binds == 0 && offlineDesktop.Sends == 0 && offline.Commits == 0,
                    "Recovery attempted to send a timed-out turn");
            }
            foreach (var transition in new[] { "sending", "awaiting_reply" })
            {
                var taskId = "paused-at-" + transition;
                using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(15));
                using var paused = new HubDouble { TaskId = taskId, CloseAtTransition = transition, OnIdle = stop.Cancel };
                using var pausedHttp = new HttpClient(paused) { BaseAddress = new Uri("https://127.0.0.1/") };
                var pausedDesktop = new DesktopDouble();
                var workerPath = files.ReplyFile("hub", "device", "p", taskId);
                var running = new AutoWorker(new AutoHub(pausedHttp, "p", taskId), pausedDesktop, files, workerPath);
                running.Run(stop.Token);
                Check(paused.Commits == 1 && pausedDesktop.Binds == 2 && !File.Exists(workerPath),
                    "Worker did not continue polling with a fresh claim after pause/resume");
                Check(pausedDesktop.Sends == (transition == "sending" ? 1 : 2),
                    "Closed delivery was sent after its claim expired or sent more than once");
            }
            var originalId = Guid.NewGuid().ToString();
            var turnToken = DesktopDouble.Turn;
            using var reviewed = new HubDouble { State = "needs_review", HandoffId = originalId, DropReplyAck = true };
            using var reviewHttp = new HttpClient(reviewed) { BaseAddress = new Uri("https://127.0.0.1/") };
            var reviewDesktop = new DesktopDouble();
            var reviewJournal = files.ReplyFile("review-hub", "device", "p", "t");
            var reader = new AutoWorker(new AutoHub(reviewHttp, "p", "t"), reviewDesktop, files, reviewJournal);
            try { reader.Recover(Guid.NewGuid().ToString(), turnToken, default); throw new Exception("Mismatched handoff"); }
            catch (InvalidOperationException) { }
            Check(reviewDesktop.Readbacks == 0, "Wrong handoff touched desktop");
            try { reader.Recover(originalId, turnToken, default); throw new Exception("Mismatched UI turn"); }
            catch (InvalidOperationException) { }
            Check(reviewed.Posts == 0 && !File.Exists(reviewJournal), "Wrong UI turn produced a receipt");
            reviewDesktop.VisibleAnchor = "[OF-TURN-" + turnToken + "]";
            try { reader.Recover(originalId, turnToken, default); throw new Exception("Expected lost recovery ACK"); }
            catch (HttpRequestException) { }
            var receipt = reader.Recover(originalId, turnToken, default);
            Check(receipt == "test-receipt" && reviewed.Commits == 1 && reviewed.Posts == 2 && !File.Exists(reviewJournal)
                && reviewed.Leases == 0 && reviewDesktop.Binds == 0 && reviewDesktop.Sends == 0 && reviewDesktop.Readbacks == 2,
                "Explicit readback must never lease, bind a blank page, resend, reread after a lost ACK, or duplicate a receipt");
            using var cancelWrite = new CancellationTokenSource();
            using var writingHub = new HubDouble { TaskId = "cancel-writing" };
            using var writingHttp = new HttpClient(writingHub) { BaseAddress = new Uri("https://127.0.0.1/") };
            var writingDesktop = new DesktopDouble { WhileWriting = cancelWrite.Cancel };
            var writingPath = files.ReplyFile("hub", "device", "p", writingHub.TaskId);
            new AutoWorker(new AutoHub(writingHttp, "p", writingHub.TaskId), writingDesktop, files, writingPath).Run(cancelWrite.Token);
            Check(writingDesktop.Sends == 0 && writingHub.Commits == 0 && writingHub.State == "needs_review",
                "Cancellation during draft entry reached the desktop send or produced a receipt");
            using var pasteHub = new HubDouble { TaskId = "paste-once", HandoffId = Guid.NewGuid().ToString() };
            using var pasteHttp = new HttpClient(pasteHub) { BaseAddress = new Uri("https://127.0.0.1/") };
            var pasteDesktop = new DesktopDouble();
            var pastePath = files.ReplyFile("hub", "device", "p", pasteHub.TaskId);
            var paste = new AutoWorker(new AutoHub(pasteHttp, "p", pasteHub.TaskId), pasteDesktop, files, pastePath);
            const string approved = "第一行\nsecond line";
            try { paste.PasteOnce(pasteHub.HandoffId, "other", default); throw new Exception("Wrong approved text accepted"); }
            catch (InvalidOperationException) { }
            try { paste.PasteOnce(Guid.NewGuid().ToString(), approved, default); throw new Exception("Wrong approved handoff accepted"); }
            catch (InvalidOperationException) { }
            Check(pasteDesktop.Binds == 0 && pasteDesktop.Sends == 0, "Scope mismatch touched the desktop");
            using var stopPreparing = new CancellationTokenSource();
            pasteDesktop.WhilePreparing = stopPreparing.Cancel;
            try { paste.PasteOnce(pasteHub.HandoffId, approved, stopPreparing.Token); throw new Exception("Focus preflight cancellation ignored"); }
            catch (OperationCanceledException) { }
            Check(pasteHub.State == "leased" && pasteDesktop.Sends == 0 && pasteHub.Commits == 0, "Focus preflight claimed to have sent");
            pasteDesktop.WhilePreparing = null;
            paste.PasteOnce(pasteHub.HandoffId, approved, default);
            Check(pasteHub.LeaseDigest == Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(Encoding.UTF8.GetBytes(approved))).ToLowerInvariant() &&
                pasteHub.Leases == 4 && pasteHub.Commits == 1 && pasteDesktop.Sends == 1, "One-shot execution did not complete the exact authorized multiline handoff");
            using var expiredPasteHub = new HubDouble { TaskId = "paste-expired", HandoffId = Guid.NewGuid().ToString(), ExpireReply = true };
            using var expiredPasteHttp = new HttpClient(expiredPasteHub) { BaseAddress = new Uri("https://127.0.0.1/") };
            var expiredPastePath = files.ReplyFile("hub", "device", "p", expiredPasteHub.TaskId);
            var expiredPaste = new AutoWorker(new AutoHub(expiredPasteHttp, "p", expiredPasteHub.TaskId), new DesktopDouble(), files, expiredPastePath);
            try { expiredPaste.PasteOnce(expiredPasteHub.HandoffId, approved, default); throw new Exception("Expected conflicting receipt"); }
            catch (HubDenied error) when (error.StateConflict) { }
            Check(expiredPasteHub.Leases == 1 && expiredPasteHub.Commits == 0 && File.Exists(expiredPastePath),
                "A one-shot conflict must retain the reply and never lease an unrelated turn");
            const string selectedModel = "[\"workbuddy\",\"CN Test Balanced\"]";
            using var modelHub = new HubDouble { TaskId = "model", RequestedModel = selectedModel, DropAwaitAck = true };
            using var modelHttp = new HttpClient(modelHub) { BaseAddress = new Uri("https://127.0.0.1/") };
            var modelPath = files.ReplyFile("hub", "device", "p", modelHub.TaskId);
            var modelDesktop = new DesktopDouble
            {
                WhilePreparingModel = model =>
                {
                    Check(model == selectedModel, "Desktop did not receive the frozen model");
                    throw new InvalidOperationException("Model picker did not confirm selection");
                }
            };
            var modelWorker = new AutoWorker(new AutoHub(modelHttp, "p", modelHub.TaskId), modelDesktop, files, modelPath);
            Check(!modelWorker.Tick(default) && modelDesktop.Sends == 0 && modelHub.State == "leased", "Unverified model sent a task");
            modelDesktop.WhilePreparingModel = model => Check(model == selectedModel && modelHub.State == "leased",
                "Model verification must precede send intent");
            Check(modelWorker.Tick(default) && modelHub.Commits == 1 && modelDesktop.Sends == 1 && modelHub.ModelConfirmations == 2,
                "Model proof must be replayed unchanged when the awaiting-reply acknowledgement is lost");
            Console.WriteLine("Passed: multiline, ACK loss, DPAPI recovery, restart continuity, task isolation, uncertain sending, expired awaiting transition, expired reply, pause/resume races, original-handoff recovery, cancellation while writing, scoped paste-once, and confirmed model selection.");
            return 0;
        }
        finally { if (Directory.Exists(root)) Directory.Delete(root, true); }
    }

    private static string SuperviseFixture(string prompt)
    {
        using var context = JsonDocument.Parse(prompt);
        var workflow = context.RootElement;
        Check(workflow.GetProperty("step").GetString() == "supervise", "Wrong workflow stage delivered to WorkBuddy");
        var checks = workflow.GetProperty("requiredChecks").Deserialize<string[]>();
        Check(checks?.SequenceEqual(new[] { "row-count", "total" }) == true, "Wrong workflow checks delivered to WorkBuddy");
        Check(workflow.GetProperty("evidence").EnumerateArray().Any(item => item.TryGetProperty("text", out var text) &&
            text.GetString() == "两行，合计 30。"), "WorkBuddy did not receive the scoped artifact bytes");
        return JsonSerializer.Serialize(new {
            workflowId = workflow.GetProperty("workflowId").GetString(), step = "supervise",
            inputVersion = workflow.GetProperty("inputVersion").GetString(), outcome = "complete",
            planVersion = workflow.GetProperty("planVersion").GetString(),
            artifactVersion = workflow.GetProperty("artifactVersion").GetString(),
            body = "核对执行成果，两行合计 30。", passedChecks = checks,
        });
    }
}

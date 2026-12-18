using System.Net;
using System.ComponentModel;
using System.Net.Http.Json;
using System.Net.Security;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace OurFuture.WorkBuddy;

internal static class Program
{
    private static readonly JsonSerializerOptions WebJson = new(JsonSerializerDefaults.Web);
    private sealed record Connection(string Origin, string HubFingerprint, string ProjectId,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Member = null);

    private static int Usage()
    {
        Console.Error.WriteLine("workbuddy-bridge init-hub | device | pair | status | local-status | check-desktop | show-window | model-capabilities | prepare-models | auto | auto-once | preview-reply | recover-reviewed | recover | paste-once | paste-workflow-once [--edition cn|intl] [--state-dir <专用目录>]");
        Console.Error.WriteLine("pair 依次输入 Hub 地址、Hub SHA256 指纹、项目 ID 和一次性配对码。status 输入项目 ID，auto 输入项目 ID 和事项 ID。auto-once 由工作台通过管道调用。");
        return 2;
    }

    [STAThread]
    private static int Main(string[] args)
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        Console.InputEncoding = new UTF8Encoding(false);
        if (args.Length is not (1 or 3 or 5) ||
            args[0] is not ("init-hub" or "device" or "pair" or "status" or "local-status" or "check-desktop" or "show-window" or "model-capabilities" or "prepare-models" or "auto" or "auto-once" or "preview-reply" or "recover-reviewed" or "recover" or "paste-once" or "paste-workflow-once")) return Usage();
        var edition = WorkBuddyEdition.Domestic;
        string? directory = null;
        bool editionSpecified = false;
        for (int index = 1; index < args.Length; index += 2)
        {
            var value = args[index + 1];
            if (args[index] == "--edition" && !editionSpecified && value is "cn" or "intl")
            {
                editionSpecified = true;
                edition = value == "intl" ? WorkBuddyEdition.International : WorkBuddyEdition.Domestic;
            }
            else if (args[index] == "--state-dir" && directory is null && !string.IsNullOrWhiteSpace(value)) directory = value;
            else return Usage();
        }
        if (args[0] == "init-hub" && edition.IsInternational) return Usage();
        if ((args[0] == "auto-once" || args[0] == "preview-reply" || args[0] == "recover-reviewed") && !Console.IsInputRedirected) return Usage();
        try
        {
            if (args[0] == "show-window")
            {
                using var cancel = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                var shown = new WorkBuddyDesktop(edition: edition).RevealWindow(cancel.Token);
                Print(new { member = edition.Member, shown });
                return 0;
            }
            if (args[0] == "check-desktop")
            {
                var newTaskControl = new WorkBuddyDesktop(edition: edition).CheckWindow();
                Print(new { member = edition.Member, client = edition.Label, windowVerified = true, newTaskControl });
                return 0;
            }
            if (args[0] is "model-capabilities" or "prepare-models")
                return PrintModelCapabilities(edition, args[0] == "prepare-models");
            var files = new IdentityFiles(edition.IdentityPath(directory));
            if (args[0] == "init-hub")
            {
                using var hub = files.LoadHub();
                Print(new { certPath = Path.Combine(files.HubDirectory, "hub-cert.pem"),
                    keyPath = Path.Combine(files.HubDirectory, "hub-key.pem"), hubFingerprint = Fingerprint(hub) });
                return 0;
            }
            using var device = files.LoadDevice();
            if (DateTime.UtcNow < device.NotBefore.ToUniversalTime() || DateTime.UtcNow >= device.NotAfter.ToUniversalTime())
                throw new InvalidOperationException("设备身份已过期或尚未生效，请重新配置设备身份及配对。");
            if (args[0] == "device")
            {
                Print(edition.Request(new { deviceFingerprint = Fingerprint(device), certPath = Path.Combine(files.DeviceDirectory, "device-cert.pem"),
                    deviceCertificate = device.ExportCertificatePem() }, WebJson));
                return 0;
            }
            if (args[0] is "auto" or "auto-once" or "preview-reply" or "recover-reviewed" or "recover" or "paste-once" or "paste-workflow-once")
                return RunDesktopCommand(files, device, args[0], edition);
            Exchange(args[0], files, device, edition).GetAwaiter().GetResult();
            return 0;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or CryptographicException or
            HttpRequestException or JsonException or FormatException or ArgumentException or InvalidOperationException or
            OperationCanceledException or Win32Exception)
        {
            if (ex is HttpRequestException or OperationCanceledException)
                Console.Error.WriteLine("连接失败。请检查 Hub 地址、双方证书、设备配对、网络状态和超时。");
            else Console.Error.WriteLine(ex.Message);
            return 1;
        }
    }

    private static string Input(string label, int max, bool mask = false)
    {
        var interactive = !Console.IsInputRedirected;
        if (interactive) Console.Error.Write(label + "：");
        string? text;
        if (mask && interactive)
        {
            var buffer = new StringBuilder();
            while (true)
            {
                var key = Console.ReadKey(intercept: true);
                if (key.Key == ConsoleKey.Enter) break;
                if (key.Key == ConsoleKey.Backspace) { if (buffer.Length > 0) buffer.Length--; }
                else if (!char.IsControl(key.KeyChar) && buffer.Length < max) buffer.Append(key.KeyChar);
            }
            Console.Error.WriteLine();
            text = buffer.ToString();
        }
        else text = Console.ReadLine();
        text = text?.Trim();
        if (string.IsNullOrEmpty(text) || text.Length > max || text.Any(char.IsControl))
            throw new ArgumentException(label + "无效。");
        return text;
    }

    private static async Task Exchange(string action, IdentityFiles files, X509Certificate2 device, WorkBuddyEdition edition)
    {
        Connection? requested = null;
        string? code = null;
        if (action == "pair")
        {
            var origin = Input("工作台提供的 HTTPS 回环地址", 128);
            var pin = Input("工作台提供的 Hub SHA256 指纹", 95);
            var project = Input("项目 ID", 256);
            code = Input("一次性配对码", 256, mask: true);
            requested = new Connection(origin, NormalizePin(pin), project, edition.IsInternational ? edition.Member : null);
            ValidateOrigin(requested.Origin);
        }
        var projectId = requested?.ProjectId ?? Input("项目 ID", 256);
        var confirmedFile = files.ConnectionFile(projectId, false);
        var pendingFile = files.ConnectionFile(projectId, true);
        using var projectLock = files.LockConnection(confirmedFile);
        Connection selected;
        if (requested is not null)
        {
            // Persist public routing details before transmitting a one-use code. If the ACK is lost,
            // status can confirm the already paired certificate without resubmitting that code.
            files.StoreConnection(pendingFile, JsonSerializer.SerializeToUtf8Bytes(requested));
            await VerifyConnection(requested, device, code, edition);
            selected = requested;
        }
        else
        {
            var confirmed = ReadConnection(files, confirmedFile, projectId, edition);
            var pending = ReadConnection(files, pendingFile, projectId, edition);
            selected = confirmed ?? pending ?? throw new InvalidOperationException("本机没有该项目的连接记录。");
            try { await VerifyConnection(selected, device, null, edition); }
            catch (Exception ex) when (pending is not null && pending != selected &&
                ex is HttpRequestException or OperationCanceledException or InvalidOperationException)
            {
                await VerifyConnection(pending, device, null, edition);
                selected = pending;
            }
            // A different in-flight replacement can still need verification after the old Hub
            // expires. Only clear the pending entry after that exact pinned endpoint is confirmed.
            if (selected != pending)
            {
                PrintSuccess(selected, device, edition, includeEndpoint: action == "local-status");
                return;
            }
        }
        files.StoreConnection(confirmedFile, JsonSerializer.SerializeToUtf8Bytes(selected));
        File.Delete(pendingFile);
        PrintSuccess(selected, device, edition, includeEndpoint: action == "local-status");
    }

    private static Connection? ReadConnection(IdentityFiles files, string path, string projectId, WorkBuddyEdition edition)
    {
        if (!File.Exists(path)) return null;
        var connection = JsonSerializer.Deserialize<Connection>(files.ReadPrivateText(path));
        if (connection?.ProjectId != projectId || (connection.Member ?? WorkBuddyEdition.Domestic.Member) != edition.Member || string.IsNullOrWhiteSpace(connection.Origin) ||
            string.IsNullOrWhiteSpace(connection.HubFingerprint)) throw new InvalidOperationException("项目连接记录无效。");
        return connection;
    }

    private static Uri ValidateOrigin(string origin)
    {
        if (!Uri.TryCreate(origin, UriKind.Absolute, out var endpoint)
            || endpoint.Scheme != Uri.UriSchemeHttps || endpoint.Host != "127.0.0.1" || endpoint.Port < 1
            || endpoint.UserInfo.Length != 0 || endpoint.AbsolutePath != "/" || endpoint.Query.Length != 0 || endpoint.Fragment.Length != 0)
            throw new ArgumentException("只接受工作台的 https://127.0.0.1:端口 地址。");
        return endpoint;
    }

    private static Mutex OpenDesktopLock()
    {
        var user = System.Security.Principal.WindowsIdentity.GetCurrent().User?.Value
            ?? throw new InvalidOperationException("不能确定当前 Windows 用户。");
        return new Mutex(false, @"Local\OurFuture.WorkBuddy.Auto." + user);
    }

    private static bool TryAcquire(Mutex desktopLock)
    {
        try { return desktopLock.WaitOne(0); }
        catch (AbandonedMutexException) { return true; }
    }

    private static int PrintModelCapabilities(WorkBuddyEdition edition, bool restore)
    {
        using var desktopLock = OpenDesktopLock();
        if (!TryAcquire(desktopLock))
        {
            Print(new { member = edition.Member, reason = "desktop_busy", switchSupported = false });
            return 0;
        }
        try
        {
            using var cancel = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            var (current, models) = new WorkBuddyDesktop(edition: edition).ModelCapabilities(cancel.Token, restore);
            Print(new { member = edition.Member, defaultLabel = current, models, switchSupported = true });
            return 0;
        }
        catch (ModelProbeUnavailable error)
        {
            Print(new { member = edition.Member, reason = error.Reason, switchSupported = false });
            return 0;
        }
        catch (Exception error) when (error is InvalidOperationException or OperationCanceledException)
        {
            Console.Error.WriteLine("当前无法读取模型，请打开对应 WorkBuddy 的空白新建任务页后重试。");
            return 4;
        }
        finally { desktopLock.ReleaseMutex(); }
    }

    private static int RunDesktopCommand(IdentityFiles files, X509Certificate2 device, string command, WorkBuddyEdition edition)
    {
        var project = Input("项目 ID", 160);
        var task = Input("事项 ID", 160);
        using var desktopLock = OpenDesktopLock();
        bool managed = command == "auto-once";
        if (!TryAcquire(desktopLock))
        {
            if (managed) return 3;
            throw new InvalidOperationException("当前 Windows 桌面已有一个自动收发窗口。");
        }
        try
        {
            using var cancel = new CancellationTokenSource();
            ConsoleCancelEventHandler stop = (_, evt) => { evt.Cancel = true; cancel.Cancel(); };
            Console.CancelKeyPress += stop;
            try
            {
                using var http = OpenTaskClient(files, device, project, task, out var journal, edition);
                if (command == "preview-reply")
                {
                    var encoded = Console.ReadLine();
                    if (encoded == null || encoded.Length > 96002) throw new ArgumentException("缺少原文。");
                    var original = JsonSerializer.Deserialize<string>(encoded);
                    if (string.IsNullOrWhiteSpace(original) || original.Length > 16000) throw new ArgumentException("原文无效。");
                    cancel.CancelAfter(TimeSpan.FromSeconds(8));
                    var result = new WorkBuddyDesktop(edition: edition).PreviewOriginal(project, task, original, cancel.Token);
                    Print(new { member = edition.Member, turnToken = result.Token, answer = result.Reply });
                    return 0;
                }
                var singlePaste = command is "paste-once" or "paste-workflow-once";
                var worker = new AutoWorker(new AutoHub(http, project, task, edition),
                    new WorkBuddyDesktop(useClipboardOnce: singlePaste, edition: edition, requireForeground: managed), files, journal);
                if (managed)
                    return RunWithParentPipe(Console.In, cancel, token => worker.Tick(token) ? 0 : 4);
                if (command == "paste-workflow-once")
                {
                    Console.Error.WriteLine("本次只领取指定的工作流交办，使用该阶段的固定上下文覆盖 Windows 剪贴板一次。");
                    worker.PasteWorkflowOnce(Input("本阶段完整交办 ID", 36), cancel.Token);
                    return 0;
                }
                if (command == "paste-once")
                {
                    Console.Error.WriteLine("本次仅处理指定的交办，允许用该交办覆盖 Windows 剪贴板一次。");
                    var handoff = Input("授权交办完整 ID", 36);
                    if (!Console.IsInputRedirected) Console.Error.Write("准确的交办原文（单行 JSON 字符串，换行写成 \\n）：");
                    var line = Console.ReadLine();
                    if (line is null || line.Length > 96002) throw new ArgumentException("交办原文无效。");
                    var original = JsonSerializer.Deserialize<string>(line) ?? throw new ArgumentException("交办原文为空。");
                    worker.PasteOnce(handoff, original, cancel.Token);
                    return 0;
                }
                if (command is "recover" or "recover-reviewed")
                {
                    var handoff = Input("原交办完整 ID", 36);
                    var token = Input("原已发送消息 OF-TURN 标记中的 24 位编号", 24);
                    cancel.CancelAfter(TimeSpan.FromMinutes(2));
                    string? digest = command == "recover-reviewed" ? Input("原回复摘要", 64) : null;
                    if (digest != null && (digest.Length != 64 || !digest.All(char.IsAsciiHexDigit)))
                        throw new ArgumentException("原回复摘要无效。");
                    worker.Recover(handoff, token, cancel.Token, digest);
                    return 0;
                }
                Console.WriteLine($"{edition.Label} 自动收发已启动。项目 {project}，事项 {task}。按 Ctrl+C 退出。");
                worker.Run(cancel.Token);
                return 0;
            }
            finally { Console.CancelKeyPress -= stop; }
        }
        finally { desktopLock.ReleaseMutex(); }
    }

    internal static int RunWithParentPipe(TextReader pipe, CancellationTokenSource cancellation, Func<CancellationToken, int> run)
    {
        var gate = new object();
        bool finished = false;
        // The launcher keeps stdin open after the project and task. EOF or another byte
        // cancels the turn, allowing it to record uncertainty before the launcher exits.
        var watch = new Thread(() =>
        {
            try { _ = pipe.Read(); }
            catch (IOException) { }
            lock (gate)
            {
                if (!finished) cancellation.Cancel();
            }
        }) { IsBackground = true };
        watch.Start();
        try { return run(cancellation.Token); }
        catch (OperationCanceledException) when (cancellation.IsCancellationRequested) { return 0; }
        finally { lock (gate) finished = true; }
    }

    internal static HttpClient OpenTaskClient(IdentityFiles files, X509Certificate2 device, string project,
        string task, out string journal, WorkBuddyEdition? edition = null)
    {
        var connection = ReadConnection(files, files.ConnectionFile(project, false), project, edition ?? WorkBuddyEdition.Domestic)
            ?? throw new InvalidOperationException("请先完成这个项目的配对并用 status 确认连接。");
        journal = files.ReplyFile(connection.HubFingerprint, Fingerprint(device), project, task);
        return CreateClient(connection, device);
    }

    private static HttpClient CreateClient(Connection connection, X509Certificate2 device)
    {
        var endpoint = ValidateOrigin(connection.Origin);
        var pinBytes = Convert.FromHexString(NormalizePin(connection.HubFingerprint));

        var handler = new HttpClientHandler
        {
            AllowAutoRedirect = false, UseProxy = false, UseCookies = false,
            ClientCertificateOptions = ClientCertificateOption.Manual,
            ServerCertificateCustomValidationCallback = (_, cert, _, errors) => VerifyHub(cert, errors, pinBytes),
            SslProtocols = System.Security.Authentication.SslProtocols.Tls12 | System.Security.Authentication.SslProtocols.Tls13
        };
        handler.ClientCertificates.Add(device);
        return new HttpClient(handler) { BaseAddress = endpoint, Timeout = TimeSpan.FromSeconds(12),
            MaxResponseContentBufferSize = 1024 * 1024 };
    }

    private static async Task VerifyConnection(Connection connection, X509Certificate2 device, string? code, WorkBuddyEdition edition)
    {
        using var http = CreateClient(connection, device);
        if (code is not null)
        {
            using var paired = await http.PostAsJsonAsync("/v1/pair",
                edition.Request(new { projectId = connection.ProjectId, pairingCode = code }, WebJson));
            await Validate(paired, connection.ProjectId, Fingerprint(device), edition);
        }
        using var status = await http.PostAsJsonAsync("/v1/status", edition.Request(new { projectId = connection.ProjectId }, WebJson));
        await Validate(status, connection.ProjectId, Fingerprint(device), edition);
    }

    private static void PrintSuccess(Connection connection, X509Certificate2 device, WorkBuddyEdition edition, bool includeEndpoint)
    {
        var fingerprint = Fingerprint(device);
        object response = includeEndpoint
            ? new { projectId = connection.ProjectId, paired = true, deviceFingerprint = fingerprint,
                origin = connection.Origin, hubFingerprint = connection.HubFingerprint }
            : new { projectId = connection.ProjectId, paired = true, deviceFingerprint = fingerprint };
        Print(edition.Request(response, WebJson));
    }

    private static async Task Validate(HttpResponseMessage response, string project, string fingerprint, WorkBuddyEdition edition)
    {
        if (response.StatusCode != HttpStatusCode.OK)
            throw new InvalidOperationException("Hub 拒绝了此次操作，HTTP " + (int)response.StatusCode + "。");
        using var document = JsonDocument.Parse(await response.Content.ReadAsByteArrayAsync());
        var body = document.RootElement;
        if (body.ValueKind != JsonValueKind.Object || !edition.MatchesResponse(body)
            || !body.TryGetProperty("projectId", out var id) || id.ValueKind != JsonValueKind.String || id.GetString() != project
            || !body.TryGetProperty("paired", out var paired) || paired.ValueKind != JsonValueKind.True
            || !body.TryGetProperty("deviceFingerprint", out var hash) || hash.ValueKind != JsonValueKind.String
            || !string.Equals(hash.GetString(), fingerprint, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Hub 回执未确认当前项目与设备。");
    }

    private static bool VerifyHub(X509Certificate2? cert, SslPolicyErrors errors, byte[] expectedPin)
    {
        if (cert is null || (errors & ~SslPolicyErrors.RemoteCertificateChainErrors) != 0
            || !CryptographicOperations.FixedTimeEquals(cert.GetCertHash(HashAlgorithmName.SHA256), expectedPin)
            || !cert.SubjectName.RawData.AsSpan().SequenceEqual(cert.IssuerName.RawData)
            || DateTime.UtcNow < cert.NotBefore.ToUniversalTime() || DateTime.UtcNow >= cert.NotAfter.ToUniversalTime()) return false;
        var names = cert.Extensions.OfType<X509SubjectAlternativeNameExtension>().SingleOrDefault();
        var server = cert.Extensions.OfType<X509EnhancedKeyUsageExtension>().SingleOrDefault();
        return names?.EnumerateIPAddresses().Contains(IPAddress.Loopback) == true
            && cert.Extensions.OfType<X509BasicConstraintsExtension>().SingleOrDefault()?.CertificateAuthority == false
            && server?.EnhancedKeyUsages.Cast<Oid>().Any(oid => oid.Value == "1.3.6.1.5.5.7.3.1") == true;
    }

    private static string Fingerprint(X509Certificate2 cert) => cert.GetCertHashString(HashAlgorithmName.SHA256).ToLowerInvariant();
    private static string NormalizePin(string value)
    {
        var pin = value.Replace(":", "").Trim();
        if (pin.Length != 64 || !pin.All(Uri.IsHexDigit)) throw new ArgumentException("Hub 指纹必须是 SHA256 十六进制。");
        return pin.ToLowerInvariant();
    }
    private static void Print(object value) => Console.WriteLine(JsonSerializer.Serialize(value));
}

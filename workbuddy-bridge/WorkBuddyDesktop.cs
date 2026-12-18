using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using Accessibility;
using Ax = WorkBuddy.Windows.UIAutomation;

namespace OurFuture.WorkBuddy;

// Warm Chromium's public accessibility provider via MSAA. Use native UIA for
// the selected composer, task-specific transcript markers and message actions.
internal sealed partial class WorkBuddyDesktop(bool useClipboardOnce = false, WorkBuddyEdition? edition = null, bool requireForeground = false) : IWorkBuddyDesktop
{
    private const int NameProperty = 30005, TypeProperty = 30003, Edit = 50004, Text = 50020;
    private const int InvokePattern = 10000, ValuePattern = 10002;
    private static readonly string[] StopLabels = ["停止", "停止生成", "停止任务", "中断任务", "Stop", "Stop generating"];
    private static readonly JsonSerializerOptions PromptJson = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
    private readonly Ax.IUIAutomation ui = (Ax.IUIAutomation)new Ax.CUIAutomation8();
    private readonly WorkBuddyEdition target = edition ?? WorkBuddyEdition.Domestic;
    private IntPtr window;
    private int processId;
    private string? previousAnchor;
    private string? turn;
    private bool clipboardConsumed;
    private Ax.IUIAutomationElement? preparedEditor;

    public string? VerifiedAnchor => previousAnchor;
    public string? SentToken => turn;

    public void Bind(string projectId, string taskId, string? previousAnchor)
    {
        if (string.IsNullOrWhiteSpace(projectId) || string.IsNullOrWhiteSpace(taskId))
            throw new InvalidOperationException("缺少本轮事项标识。");
        BindWindow();
        RequireForeground();
        if (previousAnchor is null) RequireFreshComposer();
        else
        {
            if (previousAnchor.Length != 34 || !previousAnchor.StartsWith("[OF-TURN-", StringComparison.Ordinal) ||
                !previousAnchor.EndsWith(']') || !previousAnchor[9..^1].All(char.IsAsciiHexDigit))
                throw new InvalidOperationException("无法验证本事项保存的 WorkBuddy 会话标记。");
            if (ThreadPane(previousAnchor) == null)
                throw new InvalidOperationException("请重新打开本事项原来的 WorkBuddy 专用会话。");
        }
        this.previousAnchor = previousAnchor;
        turn = null;
    }

    private void RequireForeground()
    {
        if (requireForeground && GetForegroundWindow() != window)
            throw new InvalidOperationException($"请将 {target.Label} 的事项专用会话置于前台。");
    }

    private void BindWindow(bool modelProbe = false)
    {
        var windows = new List<(IntPtr handle, int pid)>();
        var pids = new HashSet<int>();
        foreach (var process in target.Processes.SelectMany(Process.GetProcessesByName))
        {
            using (process) pids.Add(process.Id);
        }
        EnumWindows((hwnd, _) => {
            GetWindowThreadProcessId(hwnd, out int pid);
            if (pids.Contains(pid) && IsWindowVisible(hwnd) && (modelProbe || !IsIconic(hwnd)) &&
                (InputHost(hwnd) != IntPtr.Zero || modelProbe && WindowClass(hwnd) == "Chrome_WidgetWin_1"))
                windows.Add((hwnd, pid));
            return true;
        }, IntPtr.Zero);
        if (modelProbe && windows.Count > 1)
        {
            var visible = windows.Where(w => !IsIconic(w.handle)).ToList();
            if (visible.Count != 1) throw new ModelProbeUnavailable("window_multiple");
            windows = visible;
        }
        if (windows.Count != 1) throw new InvalidOperationException($"请保留一个可见的 {target.Label} 主窗口。");
        (window, processId) = windows[0];
        try { VerifyPublisher(processId); }
        catch (Exception error) when (modelProbe && error is InvalidOperationException or Win32Exception)
        {
            throw new ModelProbeUnavailable("window_unverified", error);
        }
    }

    internal bool RevealWindow(CancellationToken cancel)
    {
        // Explicitly requested from the inbox. Never change tabs, edit text
        // or click Send here. The worker still performs its normal checks.
        BindWindow(modelProbe: true);
        GetWindowThreadProcessId(window, out var owner);
        if (owner != processId) return false;
        if (IsIconic(window) && (!ShowWindowAsync(window, 9) ||
            !WaitUntil(() => !IsIconic(window), 1800, cancel))) return false;
        GetWindowThreadProcessId(window, out owner);
        if (owner != processId || !IsWindowVisible(window)) return false;
        if (GetForegroundWindow() != window) SetForegroundWindow(window);
        return WaitUntil(() => GetForegroundWindow() == window, 1000, cancel);
    }

    internal bool CheckWindow()
    {
        BindWindow();
        var root = DocumentRoot();
        return root.FindFirst(Ax.TreeScope.TreeScope_Descendants, NewTaskTabCondition()) != null;
    }

    private Ax.IUIAutomationElement RequireFreshComposer(string expectedText = "")
    {
        var main = WelcomePane();
        var editor = Editor(main);
        var send = FindButton(main, "发送") ?? throw new InvalidOperationException("新任务页的发送按钮未提供预期的控件类型。");
        var draft = Value(editor).CurrentValue;
        if (expectedText.Length == 0 && IsWelcomePlaceholder(draft) && send.CurrentIsEnabled != 0)
            throw new InvalidOperationException("当前文字与首页占位符相符，但发送按钮仍标记为可用。");
        if (expectedText.Length == 0 ? !IsEmptyDraft(draft, send) : Normalize(draft) != Normalize(expectedText))
            throw new InvalidOperationException("新任务页当前草稿与预期不符，请先核对编辑框。");
        return editor;
    }

    public void Send(string text, bool workflow, CancellationToken cancel)
    {
        cancel.ThrowIfCancellationRequested();
        RequireForeground();
        if (turn != null || string.IsNullOrWhiteSpace(text))
            throw new InvalidOperationException("当前轮次尚未结束或交办正文为空。");
        var fresh = previousAnchor is null ? RequireFreshComposer() : null;
        var main = ComposerPane();
        if (previousAnchor != null && !HasText(main, previousAnchor))
            throw new InvalidOperationException("WorkBuddy 已切换会话，请核对原事项。");
        var edit = Editor(main);
        var value = Value(edit);
        if ((fresh != null && ui.CompareElements(fresh, edit) == 0) || value.CurrentIsReadOnly != 0 ||
            !IsEmptyDraft(value.CurrentValue, FindButton(main, "发送")) || HasStop(main))
            throw new InvalidOperationException("输入框已有草稿、只读或上轮仍在运行。");
        var token = Convert.ToHexString(RandomNumberGenerator.GetBytes(12));
        var prompt = BuildPrompt(token, text);
        WriteText(edit, prompt, workflow, cancel);
        if (!WaitUntil(() => Normalize(Value(edit).CurrentValue) == Normalize(prompt), 2500, cancel))
            throw new InvalidOperationException("客户端未确认草稿完整写入，请核对输入框。");
        // Resolve again after the native text input events and React's updates.
        main = ComposerPane();
        if ((fresh != null && ui.CompareElements(RequireFreshComposer(prompt), edit) == 0) ||
            (previousAnchor != null && !HasText(main, previousAnchor)) ||
            ui.CompareElements(edit, Editor(main)) == 0 || Normalize(Value(edit).CurrentValue) != Normalize(prompt))
            throw new InvalidOperationException("发送前会话或草稿发生变化。");
        var button = FindButton(main, "发送");
        if (button is null || button.CurrentIsEnabled == 0 || button.CurrentIsOffscreen != 0 ||
            button.GetCurrentPattern(InvokePattern) is not Ax.IUIAutomationInvokePattern invoke)
            throw new InvalidOperationException("已填入草稿，但没有可核实的发送按钮。");
        cancel.ThrowIfCancellationRequested();
        if (requiredModelLabel != null && ModelLabel(ModelControl(DocumentRoot(), ModelButtonType)) != requiredModelLabel)
            throw new InvalidOperationException("发送前 WorkBuddy 所选模型发生变化，请核对原交办。");
        RequireForeground();
        turn = token; // Once Invoke is attempted, the caller must never retry a send automatically.
        invoke.Invoke();
        var anchor = "[OF-TURN-" + token + "]";
        if (!WaitForSubmission(anchor, prompt, cancel))
            throw new InvalidOperationException("发送已请求，但未观察到本轮用户消息进入会话，请人工核对。");
    }

    private const string PromptEnd = "body 内按 JSON 规则转义换行和引号，保留完整答复。完成后再输出结束标记。";
    internal static string BuildPrompt(string token, string text) =>
        $"[OF-TURN-{token}] 工作台交办（请按 JSON 字符串还原全部正文及换行）：{JsonSerializer.Serialize(text, PromptJson)}。"
        + "工作台回传格式：请将最终答复放在一个纯文本代码块里，块内只写一行。"
        + "该行依次由起始标记、一个空格、仅有 body 字符串字段的 JSON 对象、一个空格、结束标记组成。"
        + $"起始标记是 OFBEGIN- 后紧接 {token}，结束标记是 OFEND- 后紧接同一编号。"
        + PromptEnd;

    // Chromium's accessibility SetValue can modify contenteditable innerText
    // without delivering the input event WorkBuddy uses to enable submission.
    // WM_CHAR here is delivered to the verified renderer only. Never inject Enter.
    private void WriteText(Ax.IUIAutomationElement edit, string text, bool workflow, CancellationToken cancel)
    {
        if (text.Any(char.IsControl)) throw new InvalidOperationException("传输文字包含无法安全键入的控制字符。");
        if (useClipboardOnce) { PasteText(edit, text, cancel); return; }
        RequireForeground();
        if (!requireForeground && GetForegroundWindow() != window)
            SetForegroundWindow(window);
        edit.SetFocus();
        if (!WaitUntil(() => GetForegroundWindow() == window, 1800, cancel))
            throw new InvalidOperationException("请将专用 WorkBuddy 窗口置于前台后输入。");
        var host = InputHost(window);
        if (host == IntPtr.Zero) throw new InvalidOperationException("无法唯一定位编辑器原生窗口。");
        var thread = GetWindowThreadProcessId(window, out int pid);
        if (pid != processId) throw new InvalidOperationException("目标窗口的进程发生变化。");
        var gui = new GuiThreadInfo { size = (uint)Marshal.SizeOf<GuiThreadInfo>() };
        var value = Value(edit);
        bool foreground = false, renderer = false, editor = false;
        bool FocusMatches()
        {
            foreground = GetForegroundWindow() == window;
            renderer = GetGUIThreadInfo(thread, ref gui) && gui.focus == host;
            editor = ui.CompareElements(edit, ui.GetFocusedElement()) != 0;
            return foreground && renderer && editor;
        }
        if (workflow || target.IsInternational)
        {
            // Rich text editors can reset the caret when they receive isolated WM_CHAR records.
            // A real Unicode key sequence updates the selection and editor state together.
            WriteWorkflowText(value, text, FocusMatches, cancel);
            return;
        }
        int offset = 0;
        int segmentRunes = 0;
        foreach (var rune in text.EnumerateRunes())
        {
            // On Windows SetFocus can acknowledge the editor before the GUI
            // thread transfers keyboard focus from the top HWND to the renderer.
            cancel.ThrowIfCancellationRequested();
            if (!FocusMatches() && !WaitUntil(FocusMatches, offset == 0 ? 2500 : 400, cancel))
                throw new InvalidOperationException($"输入焦点核对失败（前台 {foreground}，渲染窗口 {renderer}，编辑器 {editor}），已停止键入。");
            int end = offset + rune.Utf16SequenceLength;
            for (int i = offset; i < end; i++)
            {
                if (SendMessageTimeout(gui.focus, 0x0102, (IntPtr)text[i], (IntPtr)1, 2, 1000, out _) == IntPtr.Zero)
                    throw new InvalidOperationException("WorkBuddy 未及时处理输入事件，请核对草稿。");
            }
            if (previousAnchor != null && (++segmentRunes == 32 || end == text.Length))
            {
                var prefix = text[..end];
                if (!WaitUntil(() => DraftPrefixMatches(value.CurrentValue, prefix), 1500, cancel))
                    throw new InvalidOperationException("编辑器未确认输入前缀，已停止键入，请核对未发送草稿。");
                segmentRunes = 0;
            }
            offset = end;
        }
    }

    internal static int ConfirmedPrefix(string actual, string expected, int offset, int limit)
    {
        // The editor can coalesce a burst. Only resume at a visibly acknowledged
        // Unicode boundary, never overwrite a draft or repeat an existing prefix.
        if (offset < 0 || limit > expected.Length || limit <= offset ||
            actual.Length <= offset || actual.Length > limit || char.IsHighSurrogate(actual[^1]) ||
            !DraftPrefixMatches(actual, expected[..actual.Length])) return -1;
        return actual.Length;
    }

    private static void WriteWorkflowText(Ax.IUIAutomationValuePattern value, string text, Func<bool> focusMatches,
        CancellationToken cancel)
    {
        int width = 10;
        for (int start = 0; start < text.Length;)
        {
            if (!WaitUntil(focusMatches, start == 0 ? 2500 : 400, cancel) || !WindowsKeyboard.NoShortcutModifiers())
                throw new InvalidOperationException("编辑器的前台或焦点发生变化，已停止键入。");
            int end = Math.Min(start + width, text.Length);
            if (end < text.Length && char.IsHighSurrogate(text[end - 1])) end--;
            if (start > 0 && !DraftPrefixMatches(value.CurrentValue, text[..start]))
                throw new InvalidOperationException("草稿已变化，停止键入。");
            cancel.ThrowIfCancellationRequested();
            WindowsKeyboard.TypeText(text.AsSpan(start, end - start));
            var expected = text[..end];
            if (WaitUntil(() => focusMatches() && DraftPrefixMatches(value.CurrentValue, expected), 1800, cancel))
            {
                start = end;
                continue;
            }
            // No late input, user edits or focus changes may enter this path.
            var observed = value.CurrentValue;
            int accepted = ConfirmedPrefix(observed, text, start, end);
            if (accepted <= start || !focusMatches() || !WindowsKeyboard.NoShortcutModifiers() ||
                cancel.WaitHandle.WaitOne(300) || !focusMatches() || observed != value.CurrentValue)
                throw new InvalidOperationException("未能逐字核对当前输入段。请检查未发出的草稿。");
            start = accepted;
            width = 4;
        }
    }

    public void PreparePaste(CancellationToken cancel)
    {
        if (!useClipboardOnce || clipboardConsumed) throw new InvalidOperationException("没有可用的一次性剪贴板授权。");
        var edit = Editor(ComposerPane());
        CheckEmptyPasteTarget(edit);
        Console.WriteLine("LISTENING：等待本次交办的 WorkBuddy 原会话编辑器获得前台与输入焦点。尚未使用剪贴板。");
        WaitForPasteFocus(edit, cancel);
        CheckEmptyPasteTarget(edit);
        preparedEditor = edit;
    }

    private void CheckEmptyPasteTarget(Ax.IUIAutomationElement edit)
    {
        var scope = ComposerPane();
        var send = FindButton(scope, "发送");
        if (send == null || send.CurrentIsEnabled != 0 || ui.CompareElements(edit, Editor(scope)) == 0 ||
            !IsEmptyDraft(Value(edit).CurrentValue, send) || HasStop(scope))
            throw new InvalidOperationException("原会话或空白编辑器未通过粘贴前复核。");
    }

    private bool PasteFocusMatches(Ax.IUIAutomationElement edit)
    {
        if (GetForegroundWindow() != window) return false;
        var host = InputHost(window);
        var tid = GetWindowThreadProcessId(window, out int pid);
        var gui = new GuiThreadInfo { size = (uint)Marshal.SizeOf<GuiThreadInfo>() };
        return pid == processId && host != IntPtr.Zero && GetGUIThreadInfo(tid, ref gui) && gui.focus == host &&
            ui.CompareElements(edit, ui.GetFocusedElement()) != 0;
    }

    private void WaitForPasteFocus(Ax.IUIAutomationElement edit, CancellationToken cancel)
    {
        cancel.ThrowIfCancellationRequested();
        SetForegroundWindow(window);
        var elapsed = Stopwatch.StartNew();
        long nextFocusMs = 0;
        while (elapsed.Elapsed < TimeSpan.FromMinutes(2))
        {
            cancel.ThrowIfCancellationRequested();
            if (PasteFocusMatches(edit)) return;
            // SetFocus is asynchronous. Only request it from the verified front
            // window, or a competing window can continually take focus back.
            if (GetForegroundWindow() == window && elapsed.ElapsedMilliseconds >= nextFocusMs)
            {
                if (ui.CompareElements(edit, Editor(ComposerPane())) == 0)
                    throw new InvalidOperationException("等待焦点时编辑器或会话发生变化。");
                edit.SetFocus();
                nextFocusMs = elapsed.ElapsedMilliseconds + 1200;
            }
            cancel.WaitHandle.WaitOne(60);
        }
        throw new InvalidOperationException("等待 WorkBuddy 实际编辑器输入焦点超时，未使用剪贴板。");
    }

    private void PasteText(Ax.IUIAutomationElement edit, string text, CancellationToken cancel)
    {
        if (clipboardConsumed || preparedEditor == null || ui.CompareElements(edit, preparedEditor) == 0)
            throw new InvalidOperationException("专用编辑器尚未通过本次交办的粘贴准备。");
        CheckEmptyPasteTarget(edit);
        if (!PasteFocusMatches(edit)) WaitForPasteFocus(edit, cancel);
        using var clipboard = new ExplicitClipboard();
        cancel.ThrowIfCancellationRequested();
        if (!PasteFocusMatches(edit) || !WindowsKeyboard.NoShortcutModifiers())
            throw new InvalidOperationException("焦点或系统快捷键状态不适合粘贴。");
        clipboardConsumed = true;
        try
        {
            clipboard.Replace(text);
            cancel.ThrowIfCancellationRequested();
            if (!PasteFocusMatches(edit) || !clipboard.StillOwnsText || !WindowsKeyboard.NoShortcutModifiers())
                throw new InvalidOperationException("剪贴板或焦点已变化，已停止粘贴。");
            clipboard.Paste();
            // Chromium consumes clipboard data asynchronously.
            if (!WaitUntil(() => Normalize(Value(edit).CurrentValue) == Normalize(text), 4000, cancel))
                throw new InvalidOperationException("专用编辑器未逐字确认粘贴草稿，请核对原交办。");
        }
        finally { clipboard.ClearOwnedText(); }
    }
    private static bool WaitUntil(Func<bool> check, int timeoutMs, CancellationToken cancel)
    {
        var timer = Stopwatch.StartNew();
        do
        {
            cancel.ThrowIfCancellationRequested();
            if (check()) return true;
            cancel.WaitHandle.WaitOne(40);
        } while (timer.ElapsedMilliseconds < timeoutMs);
        cancel.ThrowIfCancellationRequested();
        return false;
    }
    private static bool DraftPrefixMatches(string actual, string expected) => actual == expected ||
        (actual.Length == expected.Length && actual.EndsWith('\u00A0') && expected.EndsWith(' ') &&
            actual.AsSpan(0, actual.Length - 1).SequenceEqual(expected.AsSpan(0, expected.Length - 1)));

    public string WaitForFinalReply(CancellationToken cancellationToken)
    {
        var token = turn ?? throw new InvalidOperationException("没有已发送的轮次。");
        var anchor = "[OF-TURN-" + token + "]";
        string? stable = null;
        bool observedAnchor = false;
        while (true)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var main = ThreadPane(anchor);
            var sent = main == null ? null : SentText(main, anchor);
            var ownsThread = sent != null;
            if (observedAnchor && !ownsThread)
                throw new InvalidOperationException("原会话已切换，等待工作台核对。");
            observedAnchor |= ownsThread;
            if (ownsThread && main != null && !HasStop(main) && FindButton(main, "发送") is not null)
            {
                // UIA filters within the centre pane on the unpredictable per-turn
                // prefix. Read only matching response nodes, never sidebar, old chats
                // or general document text. A visible question alone cannot match.
                string? body = null;
                foreach (var message in TranscriptText(main, "OFBEGIN-" + token))
                {
                    if (!IsSubsequentAssistantMessage(main, sent!, message) ||
                        !TryReply(token, message.CurrentName, out var candidate)) continue;
                    if (body != null && body != candidate) throw new InvalidOperationException("本轮存在多个不同的答复，请人工核对。");
                    body = candidate;
                }
                if (body != null && body == stable)
                {
                    previousAnchor = anchor;
                    turn = null;
                    return body;
                }
                stable = body;
            }
            else stable = null;
            if (cancellationToken.WaitHandle.WaitOne(500)) cancellationToken.ThrowIfCancellationRequested();
        }
    }

    internal static string? MatchesOriginal(string visible, string original)
    {
        const string start = "[OF-TURN-";
        if (string.IsNullOrWhiteSpace(original) || !visible.StartsWith(start, StringComparison.Ordinal) ||
            visible.Length < 34 || visible[33] != ']') return null;
        var token = visible.Substring(start.Length, 24);
        if (token.Any(c => !char.IsAsciiHexDigit(c) || char.IsLower(c))) return null;
        return Normalize(visible) == Normalize(BuildPrompt(token, original)) ? token : null;
    }

    internal (string Token, string Reply) PreviewOriginal(string projectId, string taskId, string original, CancellationToken cancel)
    {
        // Match only the exact prompt in the verified application's current
        // conversation. Never select a different chat or read a draft.
        BindWindow();
        var root = DocumentRoot();
        var found = TranscriptText(root, "] 工作台交办（请按 JSON 字符串还原全部正文及换行）：")
            .Where(n => !PathFromMain(root, n).Any(p => p.CurrentControlType is Edit or 50000 or 50019))
            .Select(n => MatchesOriginal(n.CurrentName, original)).Where(token => token is not null).Take(2).ToList();
        if (found.Count != 1) throw new InvalidOperationException("原交办不唯一或未显示。请打开对应会话。");
        var token = found[0]!;
        var reply = RecoverFinalReply(projectId, taskId, original, token, cancel);
        if (reply.Length > 64000 || VerifiedAnchor != "[OF-TURN-" + token + "]")
            throw new InvalidOperationException("无法确认唯一的原回复。");
        return (token, reply);
    }

    public string RecoverFinalReply(string projectId, string taskId, string originalText, string token, CancellationToken cancel)
    {
        if (string.IsNullOrWhiteSpace(projectId) || string.IsNullOrWhiteSpace(taskId) || string.IsNullOrWhiteSpace(originalText) ||
            token.Length != 24 || !token.All(char.IsAsciiHexDigit)) throw new InvalidOperationException("恢复交办标识不完整。");
        BindWindow();
        var anchor = "[OF-TURN-" + token + "]";
        var pane = ThreadPane(anchor);
        var sent = pane == null ? null : SentText(pane, anchor);
        if (sent == null || Normalize(sent.CurrentName) != Normalize(BuildPrompt(token, originalText)))
            throw new InvalidOperationException("无法逐字确认原交办的已发送消息。");
        turn = token;
        return WaitForFinalReply(cancel);
    }

    private Ax.IUIAutomationElement ComposerPane()
    {
        if (previousAnchor == null) return WelcomePane();
        Ax.IUIAutomationElement? pane = null;
        if (!SpinWait.SpinUntil(() => (pane = ThreadPane(previousAnchor)) != null, 4000))
            throw new InvalidOperationException("无法确认原 WorkBuddy 会话。");
        return pane!;
    }

    private Ax.IUIAutomationElement? ThreadPane(string marker)
    {
        var root = DocumentRoot();
        var sent = SentText(root, marker);
        if (sent == null) return null;
        bool userActions = false;
        for (var p = ui.RawViewWalker.GetParentElement(sent); p != null && ui.CompareElements(p, root) == 0;
            p = ui.RawViewWalker.GetParentElement(p))
        {
            userActions |= HasAction(p, "编辑") && HasAction(p, "复制");
            if (userActions && (FindButton(p, "发送") != null || HasStop(p))) return p;
        }
        return null;
    }

    internal static bool TryReply(string token, string? value, out string body)
    {
        body = "";
        string start = "OFBEGIN-" + token + " ", end = " OFEND-" + token;
        var row = value?.Trim();
        if (row is null || row.Length > 256_000 || !row.StartsWith(start, StringComparison.Ordinal) ||
            !row.EndsWith(end, StringComparison.Ordinal) || row.Length <= start.Length + end.Length) return false;
        try
        {
            using var parsed = JsonDocument.Parse(row[start.Length..^end.Length]);
            if (parsed.RootElement.ValueKind != JsonValueKind.Object) return false;
            var properties = parsed.RootElement.EnumerateObject().ToArray();
            if (properties.Length != 1 || !properties[0].NameEquals("body") || properties[0].Value.ValueKind != JsonValueKind.String) return false;
            body = properties[0].Value.GetString()!;
            return !string.IsNullOrWhiteSpace(body);
        }
        catch (JsonException) { return false; }
    }

    private static string Normalize(string value) => value.Replace("\r\n", "\n").TrimEnd('\n');
    private static bool IsEmptyDraft(string value, Ax.IUIAutomationElement? send)
    {
        if (value.Length == 0) return true;
        // The 5.11.3 welcome editor exposes its visible grey placeholder as Value.
        // Match only that label, and require a disabled submit control independently.
        return send != null && send.CurrentIsEnabled == 0 && IsWelcomePlaceholder(value);
    }
    internal static bool IsWelcomePlaceholder(string value)
    {
        var display = value.Normalize(NormalizationForm.FormKC);
        var compact = new string(display.Where(c => !char.IsWhiteSpace(c) &&
            char.GetUnicodeCategory(c) != System.Globalization.UnicodeCategory.Format).ToArray());
        return compact == "今天帮你做些什么?@添加上下文,/调用技能与指令";
    }
    private static Ax.IUIAutomationValuePattern Value(Ax.IUIAutomationElement e) =>
        e.GetCurrentPattern(ValuePattern) as Ax.IUIAutomationValuePattern ??
            throw new InvalidOperationException("客户端未提供可验证的文本写入能力。");
    private Ax.IUIAutomationElement Editor(Ax.IUIAutomationElement main)
    {
        var send = FindButton(main, "发送") ?? throw new InvalidOperationException("当前会话没有可见的发送控件。");
        // Code blocks can also expose an Edit with ValuePattern. Choose the
        // editor in the submit button's nearest common container.
        for (var p = ui.RawViewWalker.GetParentElement(send); p != null; p = ui.RawViewWalker.GetParentElement(p))
        {
            var visible = Candidates(p);
            if (visible.Count == 1) return visible[0];
            if (visible.Count > 1 || ui.CompareElements(p, main) != 0) break;
        }
        throw new InvalidOperationException("无法唯一识别 WorkBuddy 会话输入框。");
    }

    private List<Ax.IUIAutomationElement> Candidates(Ax.IUIAutomationElement scope)
    {
        var all = scope.FindAll(Ax.TreeScope.TreeScope_Descendants, ui.CreatePropertyCondition(TypeProperty, Edit));
        var visible = new List<Ax.IUIAutomationElement>();
        for (int i = 0; i < all.Length; i++)
        {
            var e = all.GetElement(i);
            if (e.CurrentIsOffscreen == 0 && e.CurrentIsEnabled != 0 && e.CurrentIsPassword == 0) visible.Add(e);
        }
        return visible;
    }
    private Ax.IUIAutomationElement? FindButton(Ax.IUIAutomationElement main, string name)
    {
        var all = main.FindAll(Ax.TreeScope.TreeScope_Descendants, ui.CreateAndCondition(
            ui.CreatePropertyCondition(TypeProperty, 50000), ui.CreatePropertyCondition(NameProperty, name)));
        Ax.IUIAutomationElement? visible = null;
        for (int i = 0; i < all.Length; i++)
        {
            var button = all.GetElement(i);
            if (button.CurrentIsOffscreen != 0) continue;
            if (visible != null) throw new InvalidOperationException("会话中的可见操作按钮不唯一。");
            visible = button;
        }
        return visible;
    }
    private bool HasStop(Ax.IUIAutomationElement main) => StopLabels.Any(label => FindButton(main, label) is not null);
    private bool HasAction(Ax.IUIAutomationElement row, string label) => row.FindFirst(Ax.TreeScope.TreeScope_Descendants,
        ui.CreateAndCondition(ui.CreatePropertyCondition(TypeProperty, 50000), ui.CreatePropertyCondition(NameProperty, label))) != null;
    private Ax.IUIAutomationElementArray MatchingText(Ax.IUIAutomationElement main, string marker) =>
        main.FindAll(Ax.TreeScope.TreeScope_Descendants, ui.CreateAndCondition(ui.CreatePropertyCondition(TypeProperty, Text),
            ui.CreatePropertyConditionEx(NameProperty, marker, Ax.PropertyConditionFlags.PropertyConditionFlags_MatchSubstring)));
    private bool HasText(Ax.IUIAutomationElement main, string marker) => SentText(main, marker) != null;
    private IEnumerable<Ax.IUIAutomationElement> TranscriptText(Ax.IUIAutomationElement main, string marker)
    {
        // Chromium's legacy provider can omit inline text in subtree FindAll.
        // Query the verified input host by the exact per-turn marker, then prove membership
        // with RawViewWalker before reading any matched text.
        var host = InputHost(window);
        if (host == IntPtr.Zero) yield break;
        var matches = MatchingText(ui.ElementFromHandle(host), marker);
        for (int i = 0; i < matches.Length; i++)
        {
            var node = matches.GetElement(i);
            if (PathFromMain(main, node).Count > 0) yield return node;
        }
    }
    private Ax.IUIAutomationElement? SentText(Ax.IUIAutomationElement main, string marker)
    {
        var valid = TranscriptText(main, marker + " 工作台交办（请按 JSON 字符串还原全部正文及换行）：")
            .Where(n => !PathFromMain(main, n).Any(p => p.CurrentControlType is Edit or 50000 or 50019) &&
                n.CurrentName.StartsWith(marker, StringComparison.Ordinal) && n.CurrentName.EndsWith(PromptEnd, StringComparison.Ordinal))
            .Take(2).ToList();
        return valid.Count == 1 ? valid[0] : null;
    }

    private bool WaitForSubmission(string marker, string expected, CancellationToken cancel)
    {
        // Some clients hide Edit until generation has finished. Keep checking
        // the same exact user message, without sending or clicking again.
        var elapsed = Stopwatch.StartNew();
        bool visible = false;
        while (elapsed.ElapsedMilliseconds < (visible ? 120_000 : 15_000))
        {
            cancel.ThrowIfCancellationRequested();
            if (ConfirmSentPrompt(marker, expected, out var found)) return true;
            if (visible && !found) return false;
            visible |= found;
            if (cancel.WaitHandle.WaitOne(visible ? 650 : 180)) cancel.ThrowIfCancellationRequested();
        }
        return false;
    }

    private bool ConfirmSentPrompt(string marker, string expected, out bool found)
    {
        found = false;
        var root = DocumentRoot();
        var node = SentText(root, marker);
        if (node == null || !string.Equals(node.CurrentName, expected, StringComparison.Ordinal)) return false;
        found = true;
        // Submission is acknowledged by the user's message controls. The composer
        // can temporarily lose its send button while the assistant is responding.
        for (var p = ui.RawViewWalker.GetParentElement(node); p != null && ui.CompareElements(p, root) == 0;
            p = ui.RawViewWalker.GetParentElement(p))
        {
            if (HasAction(p, "朗读")) return false;
            if (HasAction(p, "编辑") && HasAction(p, "复制")) return true;
        }
        return false;
    }

    private bool IsSubsequentAssistantMessage(Ax.IUIAutomationElement main, Ax.IUIAutomationElement sent, Ax.IUIAutomationElement reply)
    {
        var sentPath = PathFromMain(main, sent);
        var replyPath = PathFromMain(main, reply);
        int split = 0;
        while (split < Math.Min(sentPath.Count, replyPath.Count) && ui.CompareElements(sentPath[split], replyPath[split]) != 0)
            split++;
        if (split == sentPath.Count || split == replyPath.Count) return false;
        var userRow = sentPath[split];
        var assistantRow = replyPath[split];
        // The reply must be in the next message branch. Separate log/tool cards or
        // another user's intervening turn cannot supply a completion for this turn.
        var next = ui.RawViewWalker.GetNextSiblingElement(userRow);
        if (next == null || ui.CompareElements(next, assistantRow) == 0) return false;
        if (!HasAction(userRow, "编辑") || !HasAction(userRow, "复制") || HasAction(assistantRow, "编辑")) return false;
        var replyBranch = replyPath.Skip(split);
        bool assistant = false;
        foreach (var element in replyBranch)
        {
            // Only structural accessibility metadata is inspected here.
            var classes = element.CurrentClassName.Split(' ', StringSplitOptions.RemoveEmptyEntries);
            foreach (var item in classes)
            {
                if (item.Contains("tool-", StringComparison.OrdinalIgnoreCase) || item.Contains("thinking", StringComparison.OrdinalIgnoreCase) ||
                    item.Contains("reasoning", StringComparison.OrdinalIgnoreCase) || item.Contains("user-message", StringComparison.OrdinalIgnoreCase))
                    return false;
                assistant |= item is "assistant-message" or "message-assistant" or "assistant-response" or "assistant-message-body";
            }
        }
        return assistant || (HasAction(assistantRow, "朗读") && HasAction(assistantRow, "复制")) ||
            FindButton(assistantRow, "重新生成") != null || FindButton(assistantRow, "Regenerate response") != null;
    }

    private List<Ax.IUIAutomationElement> PathFromMain(Ax.IUIAutomationElement main, Ax.IUIAutomationElement leaf)
    {
        var result = new List<Ax.IUIAutomationElement>();
        for (var node = leaf; node != null && result.Count < 64; node = ui.RawViewWalker.GetParentElement(node))
        {
            if (ui.CompareElements(main, node) != 0)
            {
                result.Reverse();
                return result;
            }
            result.Add(node);
        }
        return [];
    }
    private Ax.IUIAutomationElement WelcomePane()
    {
        var root = DocumentRoot();
        var tabs = root.FindAll(Ax.TreeScope.TreeScope_Descendants, NewTaskTabCondition());
        if (tabs.Length != 1) throw new InvalidOperationException("无法唯一定位 WorkBuddy 新任务入口。");
        var tab = tabs.GetElement(0);
        if (tab.CurrentIsOffscreen != 0 || tab.GetCurrentPattern(10010) is not Ax.IUIAutomationSelectionItemPattern selection ||
            selection.CurrentIsSelected == 0)
            throw new InvalidOperationException("请在 WorkBuddy 左栏选择专用的「新建任务」空白页。");
        var send = FindButton(root, "发送") ?? throw new InvalidOperationException("新任务页无可见提交按钮。");
        for (var scope = ui.RawViewWalker.GetParentElement(send); scope != null && ui.CompareElements(scope, root) == 0;
            scope = ui.RawViewWalker.GetParentElement(scope))
        {
            var inputs = Candidates(scope);
            if (inputs.Count == 1) return scope;
            if (inputs.Count > 1) break;
        }
        throw new InvalidOperationException("新任务页提交按钮和编辑器无法唯一绑定。");
    }
    private Ax.IUIAutomationCondition NewTaskTabCondition() => ui.CreateAndCondition(
        ui.CreatePropertyCondition(TypeProperty, 50019), ui.CreatePropertyCondition(NameProperty, "新建任务"));

    private Ax.IUIAutomationElement DocumentRoot()
    {
        GetWindowThreadProcessId(window, out var current);
        if (window == IntPtr.Zero || current != processId || !IsWindowVisible(window) || IsIconic(window))
            throw new InvalidOperationException("WorkBuddy 专用窗口已关闭或最小化。");
        var iid = typeof(IAccessible).GUID;
        int attempts = target.IsInternational ? 30 : 15;
        for (int attempt = 0; attempt < attempts; attempt++)
        {
            // Chromium can create its renderer HWND after the accessibility provider is warmed.
            var host = InputHost(window);
            if (host == IntPtr.Zero) throw new InvalidOperationException("无法唯一定位 WorkBuddy 文档窗口。");
            int hr = AccessibleObjectFromWindow(host, unchecked((uint)-4), ref iid, out object accessible);
            bool accessibleDocument = hr == 0 && accessible is IAccessible doc && doc.accChildCount > 0;
            if (target.IsInternational || accessibleDocument || attempt == 0)
            {
                // Request the public renderer accessibility tree, then reacquire
                // OBJID_CLIENT. On first launch Windows can return an empty proxy.
                var root = ui.ElementFromHandle(host);
                if (!target.IsInternational && accessibleDocument) return root;
                var tab = root.FindFirst(Ax.TreeScope.TreeScope_Descendants, NewTaskTabCondition());
                if (target.IsInternational && tab != null) return root;
            }
            Thread.Sleep(100);
        }
        throw new InvalidOperationException(target.IsInternational
            ? "WorkBuddy AI 未公开「新建任务」控件，请保持专用窗口可见并置于前台。"
            : "WorkBuddy 未公开可访问的文档。");
    }

    private IntPtr InputHost(IntPtr root)
    {
        var hosts = RenderHosts(root);
        if (hosts.Count == 1) return hosts[0];
        // WorkBuddy AI 5.9 exposes its accessibility tree on the main Chromium window.
        return target.IsInternational && hosts.Count == 0 && WindowClass(root) == "Chrome_WidgetWin_1" ? root : IntPtr.Zero;
    }

    private static string WindowClass(IntPtr hwnd)
    {
        var name = new StringBuilder(100);
        GetClassName(hwnd, name, name.Capacity);
        return name.ToString();
    }

    private static List<IntPtr> RenderHosts(IntPtr root)
    {
        var hosts = new List<IntPtr>();
        EnumChildWindows(root, (h, _) => {
            if (WindowClass(h) == "Chrome_RenderWidgetHostHWND" && IsWindowVisible(h)) hosts.Add(h);
            return true;
        }, IntPtr.Zero);
        return hosts;
    }

    private void VerifyPublisher(int pid)
    {
        // QUERY_LIMITED_INFORMATION obtains only the executable path. No process memory access.
        using var process = OpenProcess(0x1000, false, pid);
        var path = new StringBuilder(32768);
        int length = path.Capacity;
        if (process.IsInvalid || !QueryFullProcessImageName(process, 0, path, ref length))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        string file = path.ToString();
        if (!target.MatchesExecutable(Path.GetFileName(file)))
            throw new InvalidOperationException($"目标窗口不属于 {target.Label}。");
        var fileInfo = new TrustFile { size = (uint)Marshal.SizeOf<TrustFile>(), path = file };
        var native = Marshal.AllocHGlobal(Marshal.SizeOf<TrustFile>());
        try
        {
            Marshal.StructureToPtr(fileInfo, native, false);
            var trust = new TrustData { size = (uint)Marshal.SizeOf<TrustData>(), uiChoice = 2, unionChoice = 1,
                fileInfo = native, providerFlags = 0x1000 }; // cache-only retrieval
            var policy = new Guid("00AAC56B-CD44-11D0-8CC2-00C04FC295EE");
            if (WinVerifyTrust(new IntPtr(-1), ref policy, ref trust) != 0)
                throw new InvalidOperationException("WorkBuddy 可执行文件的 Windows 签名校验未通过。");
            using var cert = new X509Certificate2(X509Certificate.CreateFromSignedFile(file));
            if (cert.GetNameInfo(X509NameType.SimpleName, false) != "Tencent Technology (Shenzhen) Company Limited")
                throw new InvalidOperationException("WorkBuddy 签名发布者与腾讯不匹配。");
        }
        finally { Marshal.DestroyStructure<TrustFile>(native); Marshal.FreeHGlobal(native); }
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct TrustFile { public uint size; [MarshalAs(UnmanagedType.LPWStr)] public string path; public IntPtr file, subject; }
    [StructLayout(LayoutKind.Sequential)]
    private struct TrustData
    {
        public uint size; public IntPtr callback, client; public uint uiChoice, revocation, unionChoice;
        public IntPtr fileInfo; public uint stateAction; public IntPtr state, url; public uint providerFlags, context; public IntPtr settings;
    }
    private delegate bool ChildWindow(IntPtr hwnd, IntPtr data);
    [StructLayout(LayoutKind.Sequential)]
    private struct GuiThreadInfo
    {
        public uint size, flags; public IntPtr active, focus, capture, menuOwner, moveSize, caret;
        public Ax.tagRECT caretRect;
    }
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern bool GetGUIThreadInfo(uint tid, ref GuiThreadInfo info);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr result);
    [DllImport("wintrust.dll", ExactSpelling = true)] private static extern int WinVerifyTrust(IntPtr hwnd, ref Guid action, ref TrustData data);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern Microsoft.Win32.SafeHandles.SafeProcessHandle OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool QueryFullProcessImageName(Microsoft.Win32.SafeHandles.SafeProcessHandle process, int flags, StringBuilder path, ref int count);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] private static extern bool ShowWindowAsync(IntPtr window, int command);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out int pid);
    [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, ChildWindow callback, IntPtr parameter);
    [DllImport("user32.dll")] private static extern bool EnumWindows(ChildWindow callback, IntPtr parameter);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr handle, StringBuilder value, int capacity);
    [DllImport("oleacc.dll")] private static extern int AccessibleObjectFromWindow(IntPtr window, uint identifier, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out object accessible);
}

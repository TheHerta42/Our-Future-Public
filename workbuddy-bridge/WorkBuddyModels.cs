using System.Runtime.InteropServices;
using System.Text.Json;
using Ax = WorkBuddy.Windows.UIAutomation;

namespace OurFuture.WorkBuddy;

internal sealed class ModelProbeUnavailable(string reason, Exception? cause = null) : InvalidOperationException(reason, cause)
{
    internal string Reason { get; } = reason;
}

internal sealed partial class WorkBuddyDesktop
{
    private const int ModelButtonType = 50000, ModelMenuType = 50009, ListItemType = 50007;
    private const int ExpandCollapsePattern = 10005, LegacyPattern = 10018;
    private const string ModelPrefix = "Select model: ";
    private string? requiredModelLabel;

    internal (string Current, string[] Models) ModelCapabilities(CancellationToken cancel, bool restore = false)
    {
        ProbeStage("window_unavailable", () => { BindWindow(modelProbe: true); return true; });
        // BindWindow verifies the signed publisher first. Do not restore a window
        // during background status checks or when multiple candidates are present.
        var original = GetForegroundWindow();
        bool minimized = IsIconic(window);
        if (minimized)
        {
            GetWindowThreadProcessId(window, out var owner);
            if (!restore || owner != processId || !ShowWindowAsync(window, 9) ||
                !WaitUntil(() => !IsIconic(window), 1800, cancel))
                throw new ModelProbeUnavailable("window_minimized");
        }
        // An occluded Chromium renderer may stop exposing its controls even
        // though the process is alive. Only a user-requested refresh can raise it.
        bool raised = false;
        try
        {
            if (restore && original != window && !PickerOnMainWindow())
            {
                GetWindowThreadProcessId(window, out var owner);
                cancel.ThrowIfCancellationRequested();
                if (owner != processId) throw new ModelProbeUnavailable("window_unverified");
                raised = SetForegroundWindow(window);
            }
            return ReadModelPicker(cancel, restore);
        }
        finally
        {
            // Preserve user focus changes made during the probe.
            GetWindowThreadProcessId(window, out var owner);
            if (owner == processId && (raised || minimized) && original != window && GetForegroundWindow() == window &&
                original != IntPtr.Zero && IsWindowVisible(original) && !IsIconic(original))
                SetForegroundWindow(original);
        }
    }

    private bool PickerOnMainWindow()
    {
        try { return ModelControl(ui.ElementFromHandle(window), ModelButtonType) != null; }
        catch (Exception e) when (e is COMException or InvalidOperationException) { return false; }
    }

    private (string Current, string[] Models) ReadModelPicker(CancellationToken cancel, bool restore)
    {
        return ProbeStage("picker_unavailable", () =>
        {
            if (restore)
            {
                // Chromium populates the accessibility tree after the frame appears.
                WaitUntil(() => {
                    try { return ModelControl(ModelProbeDocument(), ModelButtonType) != null; }
                    catch (Exception e) when (e is COMException or InvalidOperationException) { return false; }
                }, 1900, cancel);
            }
            var root = ModelProbeDocument();
            // Probe only an idle composer by checking controls, without reading its
            // draft or transcript. Sending uses the separate task and anchor checks.
            if (HasStop(root)) throw new ModelProbeUnavailable("idle_composer_required");
            var send = FindButton(root, "发送") ?? FindButton(root, "Send")
                ?? throw new ModelProbeUnavailable("composer_unavailable");
            if (send.CurrentIsEnabled != 0)
                throw new ModelProbeUnavailable("idle_composer_required");
            string current = ModelLabel(ModelControl(root, ModelButtonType))
                ?? throw new InvalidOperationException("无法读取 WorkBuddy 当前选择的模型。");
            string[] models;
            var menu = ProbeStage("picker_not_opened", () => OpenModelMenu(root, current, cancel));
            try
            {
                // Some versions render another group a frame after showing the
                // picker. Read until the list settles, without selecting an item.
                models = [];
                for (int read = 0, stable = 0; read < 5 && stable < 2; read++)
                {
                    cancel.ThrowIfCancellationRequested();
                    var values = ModelOptions(menu).Select(option => option.Label).Distinct(StringComparer.Ordinal).ToArray();
                    stable = values.Length > 1 && values.SequenceEqual(models) ? stable + 1 : 0;
                    models = values;
                    if (stable < 2) cancel.WaitHandle.WaitOne(125);
                }
            }
            finally { CloseModelMenu(root, current); }
            if (!models.Contains(current, StringComparer.Ordinal) || models.Length < 2)
                throw new ModelProbeUnavailable("options_unavailable");
            return (current, models);
        });
    }

    private Ax.IUIAutomationElement ModelProbeDocument()
    {
        // WorkBuddy 5.13 may retain a stale renderer HWND while publishing the
        // actual composer in another subtree of the signed main window.
        GetWindowThreadProcessId(window, out var owner);
        if (owner != processId || !IsWindowVisible(window) || IsIconic(window))
            throw new ModelProbeUnavailable("window_unavailable");
        if (PickerOnMainWindow()) return ui.ElementFromHandle(window);
        try { return DocumentRoot(); }
        catch (InvalidOperationException)
        {
            GetWindowThreadProcessId(window, out var current);
            if (current != processId || !IsWindowVisible(window) || IsIconic(window) ||
                WindowClass(window) != "Chrome_WidgetWin_1") throw;
            // Some Chromium clients expose the UIA tree on the verified main
            // window while their individual renderer HWNDs are being replaced.
            return ui.ElementFromHandle(window);
        }
    }

    private static T ProbeStage<T>(string reason, Func<T> read)
    {
        try { return read(); }
        catch (Exception error) when ((error is InvalidOperationException and not ModelProbeUnavailable) || error is COMException)
        {
            throw new ModelProbeUnavailable(reason, error);
        }
    }

    public void PrepareModel(string? requestedModel, CancellationToken cancel)
    {
        requiredModelLabel = null;
        if (requestedModel == null) return;
        try
        {
            var route = JsonSerializer.Deserialize<string[]>(requestedModel);
            if (route is not { Length: 2 } || route[0] != target.Member || !IsModelLabel(route[1]))
                throw new InvalidOperationException("交办指定的模型不属于当前 WorkBuddy 版本。");
            var composer = ComposerPane();
            if (!IsEmptyDraft(Value(Editor(composer)).CurrentValue, FindButton(composer, "发送")) || HasStop(composer))
                throw new InvalidOperationException("请在原 WorkBuddy 专用会话空闲时选择模型。");
            var root = DocumentRoot();
            string current = ModelLabel(ModelControl(root, ModelButtonType))
                ?? throw new InvalidOperationException("无法读取 WorkBuddy 当前选择的模型。");
            string desired = route[1];
            if (current != desired)
            {
                RequireModelForeground();
                var menu = OpenModelMenu(root, current, cancel);
                try
                {
                    var option = ModelOptions(menu).Where(choice => choice.Label == desired).ToArray();
                    if (option.Length != 1)
                        throw new InvalidOperationException("当前 WorkBuddy 模型菜单没有该交办指定的唯一选项。");
                    cancel.ThrowIfCancellationRequested();
                    RequireModelForeground();
                    InvokeModelControl(option[0].Control);
                    if (!WaitUntil(() => ModelLabel(ModelControl(root, ModelButtonType)) == desired &&
                        ModelControl(root, ModelMenuType) == null, 2500, cancel))
                        throw new InvalidOperationException("WorkBuddy 未确认切换至指定模型。");
                }
                finally
                {
                    if (ModelLabel(ModelControl(root, ModelButtonType)) == current) CloseModelMenu(root, current);
                }
            }
            requiredModelLabel = desired;
        }
        catch (Exception error) when (error is JsonException or COMException)
        {
            throw new InvalidOperationException("当前 WorkBuddy 模型选择无法验证，请核对对应版本和专用会话。", error);
        }
    }

    private void RequireModelForeground()
    {
        if (GetForegroundWindow() != window)
            throw new InvalidOperationException($"请将 {target.Label} 的事项专用会话置于前台。");
    }

    private Ax.IUIAutomationElement? ModelControl(Ax.IUIAutomationElement root, int type)
    {
        var controls = root.FindAll(Ax.TreeScope.TreeScope_Descendants, ui.CreateAndCondition(
            ui.CreatePropertyCondition(TypeProperty, type),
            ui.CreatePropertyConditionEx(NameProperty, ModelPrefix, Ax.PropertyConditionFlags.PropertyConditionFlags_MatchSubstring)));
        Ax.IUIAutomationElement? match = null;
        for (int index = 0; index < controls.Length; index++)
        {
            var control = controls.GetElement(index);
            if (control.CurrentIsOffscreen != 0 || ModelLabel(control) == null) continue;
            if (match != null) throw new InvalidOperationException("WorkBuddy 可见的模型控件不唯一。");
            match = control;
        }
        return match;
    }

    private static string? ModelLabel(Ax.IUIAutomationElement? control)
    {
        var name = control?.CurrentName;
        if (name == null || !name.StartsWith(ModelPrefix, StringComparison.Ordinal)) return null;
        var label = name[ModelPrefix.Length..];
        return IsModelLabel(label) ? label : null;
    }

    internal static bool IsModelLabel(string? label) => label is { Length: >= 1 and <= 256 } &&
        label.Trim() == label && !label.Any(char.IsControl);

    private Ax.IUIAutomationElement OpenModelMenu(Ax.IUIAutomationElement root, string current, CancellationToken cancel)
    {
        if (ModelControl(root, ModelMenuType) != null)
            throw new InvalidOperationException("请先关闭客户端中已打开的模型菜单。");
        var button = ModelControl(root, ModelButtonType);
        if (button == null || ModelLabel(button) != current)
            throw new InvalidOperationException("WorkBuddy 模型菜单的入口已变化。");
        cancel.ThrowIfCancellationRequested();
        SetModelMenuOpen(button, true);
        Ax.IUIAutomationElement? menu = null;
        try
        {
            if (WaitUntil(() => ModelLabel(menu = ModelControl(root, ModelMenuType)) == current, 2000, cancel))
                return menu!;
            throw new InvalidOperationException("WorkBuddy 未打开可验证的模型菜单。");
        }
        catch
        {
            CloseModelMenu(root, current);
            throw;
        }
    }

    private void CloseModelMenu(Ax.IUIAutomationElement root, string current)
    {
        if (ModelLabel(ModelControl(root, ModelMenuType)) != current) return;
        var button = ModelControl(root, ModelButtonType);
        if (button == null || ModelLabel(button) != current)
            throw new InvalidOperationException("请关闭 WorkBuddy 模型菜单后重试。");
        SetModelMenuOpen(button, false);
        if (!WaitUntil(() => ModelControl(root, ModelMenuType) == null, 1200, CancellationToken.None))
            throw new InvalidOperationException("请关闭 WorkBuddy 模型菜单后重试。");
    }

    private IEnumerable<(Ax.IUIAutomationElement Control, string Label)> ModelOptions(Ax.IUIAutomationElement menu)
    {
        var options = menu.FindAll(Ax.TreeScope.TreeScope_Descendants, ui.CreatePropertyCondition(TypeProperty, ListItemType));
        for (int index = 0; index < options.Length; index++)
        {
            var option = options.GetElement(index);
            if (option.CurrentIsEnabled == 0) continue;
            // The first text child is the label. Later text nodes are the description.
            var label = option.FindFirst(Ax.TreeScope.TreeScope_Children, ui.CreatePropertyCondition(TypeProperty, Text))?.CurrentName;
            if (IsModelLabel(label)) yield return (option, label!);
        }
    }

    private static void InvokeModelControl(Ax.IUIAutomationElement control)
    {
        if (control.CurrentIsEnabled != 0 && control.GetCurrentPattern(InvokePattern) is Ax.IUIAutomationInvokePattern invoke)
            invoke.Invoke();
        else if (control.CurrentIsEnabled != 0 && control.GetCurrentPattern(LegacyPattern) is Ax.IUIAutomationLegacyIAccessiblePattern legacy)
            legacy.DoDefaultAction();
        else throw new InvalidOperationException("WorkBuddy 模型控件未提供可访问的操作。");
    }

    private static void SetModelMenuOpen(Ax.IUIAutomationElement button, bool open)
    {
        if (button.CurrentIsEnabled != 0 &&
            button.GetCurrentPattern(ExpandCollapsePattern) is Ax.IUIAutomationExpandCollapsePattern expandable)
        {
            if (open) expandable.Expand();
            else expandable.Collapse();
        }
        else InvokeModelControl(button);
    }
}

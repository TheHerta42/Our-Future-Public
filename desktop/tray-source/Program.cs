using System.Diagnostics;
using System.Drawing.Drawing2D;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.Json;

namespace OurFutureTray;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        ApplicationConfiguration.Initialize();
        string action = args.FirstOrDefault() switch {
            "--chat" => "chat", "--service" => "service", "--dock" => "dock",
            "--status" => "status", _ => "home"
        };
        try
        {
            string identity = WindowsIdentity.GetCurrent().User?.Value + "|" +
                Path.GetFullPath(AppContext.BaseDirectory).ToUpperInvariant();
            string key = @"Local\OurFuture.Workbench." +
                Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(identity)))[..24];
            if (action == "status")
            {
                if (!Mutex.TryOpenExisting(key, out var active)) return 1;
                active.Dispose();
                return 0;
            }
            // Set up the three navigation events before electing the owner. A fast
            // second launch during startup cannot lose its request or start a Hub.
            var events = new[] { "home", "chat", "service" }.ToDictionary(
                name => name, name => new EventWaitHandle(false, EventResetMode.AutoReset, key+"."+name));
            try
            {
                using var instance = new Mutex(true, key, out bool first);
                if (!first)
                {
                    if (events.TryGetValue(action, out var previous)) previous.Set();
                    return 0;
                }
                try
                {
                    using var tray = new TrayContext(events, action);
                    Application.Run(tray);
                }
                finally { instance.ReleaseMutex(); }
            }
            finally { foreach (var signal in events.Values) signal.Dispose(); }
            return 0;
        }
        catch
        {
            MessageBox.Show("托盘暂时无法启动。请使用主工作台目录中的网页备用入口。", "主工作台",
                MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return 2;
        }
    }
}

internal sealed class TrayContext : ApplicationContext
{
    private const string Title = "主工作台";
    private readonly string desktop = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, ".."));
    private readonly Control ui = new();
    private readonly List<RegisteredWaitHandle> watchers = [];
    private readonly Icon icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath) ?? SystemIcons.Application;
    private readonly NotifyIcon tray;
    private readonly ContextMenuStrip menu = new() { ShowImageMargin = true, ShowCheckMargin = false };
    private readonly ToolStripMenuItem status, home, chat, service, restart, quit;
    private readonly List<Image> images = [];
    private readonly List<Font> fonts = [];
    private Process? host, observed;
    private string mode = "starting";
    private int? active;
    private bool closing, confirming;
    private long lastOpen;
    private string lastPage = "";

    internal TrayContext(Dictionary<string, EventWaitHandle> events, string action)
    {
        _ = ui.Handle;
        menu.Font = MenuFont(FontStyle.Regular);
        menu.RenderMode = ToolStripRenderMode.System;
        status = Item("主工作台 · 正在启动", null, null);
        status.Enabled = false;
        menu.Items.Add(new ToolStripSeparator());
        home = Item("打开主控制台", "home", () => Navigate("home"));
        home.Font = MenuFont(FontStyle.Bold);
        chat = Item("日常聊天", "chat", () => Navigate("chat"));
        service = Item("服务与升级", "service", () => Navigate("service"));
        menu.Items.Add(new ToolStripSeparator());
        restart = Item("重启主服务…", "restart", () => Confirm(true));
        quit = Item("退出工作台…", "quit", () => Confirm(false));
        tray = new NotifyIcon { Icon = icon, ContextMenuStrip = menu, Text = "主工作台 · 正在启动" };
        tray.MouseClick += (_, e) => { if (e.Button == MouseButtons.Left) Navigate("home"); };
        tray.MouseDoubleClick += (_, e) => { if (e.Button == MouseButtons.Left) Navigate("home"); };
        tray.BalloonTipClicked += (_, _) => Navigate("home");
        menu.Opening += (_, _) => {
            if (mode is "managed" or "attached") Send("refresh");
        };
        foreach (var (page, signal) in events)
            watchers.Add(ThreadPool.RegisterWaitForSingleObject(signal,
                (_, _) => Post(() => Navigate(page)), null, Timeout.Infinite, false));
        SetState("starting", null);
        tray.Visible = true;
        Navigate(action);
    }

    private Font MenuFont(FontStyle style)
    {
        var font = new Font("Microsoft YaHei UI", 9.5f, style);
        fonts.Add(font);
        return font;
    }

    private ToolStripMenuItem Item(string label, string? glyph, Action? click)
    {
        var item = new ToolStripMenuItem(label) { Padding = new Padding(4, 5, 10, 5) };
        if (click != null) item.Click += (_, _) => click();
        if (glyph != null)
        {
            var image = new Bitmap(32, 32);
            using var g = Graphics.FromImage(image);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.ScaleTransform(2, 2);
            using var pen = new Pen(SystemInformation.HighContrast ? SystemColors.MenuText :
                ColorTranslator.FromHtml(glyph == "quit" ? "#9C4936" : "#424DA2"), 1.45f) {
                LineJoin = LineJoin.Round, StartCap = LineCap.Round, EndCap = LineCap.Round
            };
            switch (glyph)
            {
                case "home":
                    g.DrawRectangle(pen, 1.8f, 2.8f, 12.4f, 10.4f);
                    g.DrawLine(pen, 5.8f, 3.1f, 5.8f, 13); break;
                case "chat":
                    g.DrawPolygon(pen, new PointF[] { new(2,3),new(14,3),new(14,11),new(7,11),new(3,14),new(3,11),new(2,11) });
                    g.DrawLine(pen, 5, 7, 11, 7); break;
                case "service":
                    g.DrawLine(pen, 3, 8, 3, 13); g.DrawLine(pen, 8, 3, 8, 13);
                    g.DrawLine(pen, 13, 5, 13, 13); break;
                case "restart":
                    g.DrawArc(pen, 2, 2, 12, 12, -75, 295);
                    g.DrawLines(pen, new PointF[] { new(2,2),new(2,6),new(6,6) }); break;
                case "quit":
                    g.DrawArc(pen, 2.4f, 2.4f, 11.2f, 11.2f, -52, 284);
                    g.DrawLine(pen, 8, 1.5f, 8, 7); break;
            }
            item.Image = image;
            images.Add(image);
        }
        menu.Items.Add(item);
        return item;
    }

    private void Post(Action action)
    {
        if (closing) return;
        try { ui.BeginInvoke(new Action(() => { if (!closing) action(); })); }
        catch (InvalidOperationException) { /* the message loop has stopped */ }
    }

    private void Navigate(string page)
    {
        if (closing || confirming || mode == "stopping") return;
        long now = Environment.TickCount64;
        if (lastPage == page && now - lastOpen < 1100) return;
        lastPage = page;
        lastOpen = now;
        Send(page);
    }

    private void Connect()
    {
        var script = Path.Combine(desktop, "webTray.cjs");
        if (!File.Exists(script)) throw new FileNotFoundException();
        var start = new ProcessStartInfo {
            FileName = Environment.GetEnvironmentVariable("OUR_FUTURE_NODE") ?? "node.exe",
            WorkingDirectory = Path.GetDirectoryName(desktop)!, UseShellExecute = false,
            CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true,
            RedirectStandardError = true, StandardInputEncoding = new UTF8Encoding(false),
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
        };
        start.ArgumentList.Add("--no-warnings");
        start.ArgumentList.Add(script);
        var child = new Process { StartInfo = start, EnableRaisingEvents = true };
        child.OutputDataReceived += (_, e) => {
            if (e.Data is string line) Post(() => { if (host == child) Receive(line); });
        };
        child.Exited += (_, _) => Post(() => {
            if (host != child) return;
            host = null;
            child.Dispose();
            SetState("offline", null);
            Warn("启动程序已退出。可再次点击图标连接主库。");
        });
        if (!child.Start()) throw new IOException();
        host = child;
        child.BeginOutputReadLine();
        child.BeginErrorReadLine();
    }

    private void Send(string action)
    {
        if (closing) return;
        try
        {
            if (host == null || host.HasExited) Connect();
            host!.StandardInput.WriteLine(action);
            host.StandardInput.Flush();
        }
        catch
        {
            SetState("offline", null);
            Warn("未能连接启动程序。请确认本机有 Node.js 24，并保留完整的工作台目录。");
        }
    }

    private void Receive(string line)
    {
        try
        {
            using var json = JsonDocument.Parse(line);
            var data = json.RootElement;
            switch (data.GetProperty("type").GetString())
            {
                case "state":
                    var next = data.GetProperty("mode").GetString()!;
                    var count = data.GetProperty("active");
                    SetState(next, count.ValueKind == JsonValueKind.Number ? count.GetInt32() : null);
                    WatchAttached(next == "attached" ? data.GetProperty("pid").GetInt32() : 0);
                    break;
                case "question":
                    var reply = MessageBox.Show(data.GetProperty("message").GetString(), Title,
                        MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2);
                    Send(reply == DialogResult.Yes ? "yes" : "no");
                    break;
                case "notice": Warn(data.GetProperty("message").GetString()!); break;
                case "exit": ExitThread(); break;
            }
        }
        catch (JsonException) { /* diagnostic output never becomes a command */ }
    }

    private void WatchAttached(int pid)
    {
        if (observed?.Id == pid) return;
        observed?.Dispose();
        observed = null;
        if (pid <= 0) return;
        try
        {
            var previous = Process.GetProcessById(pid);
            observed = previous;
            previous.Exited += (_, _) => Post(() => { if (observed == previous) Send("refresh"); });
            previous.EnableRaisingEvents = true;
        }
        catch (ArgumentException) { SetState("offline", null); }
        catch (System.ComponentModel.Win32Exception) { /* checked when the menu opens */ }
    }

    private void SetState(string state, int? running)
    {
        mode = state;
        active = running;
        string detail = mode switch {
            "managed" when active is > 0 => $"{active} 项执行中",
            "managed" when active == 0 => "空闲",
            "managed" => "待核对", "starting" => "正在连接",
            "attached" => "已连接原服务", "stopping" => "正在退出",
            _ => "已停止 · 单击启动"
        };
        status.Text = Title+"  ·  "+detail;
        tray.Text = Title+" · "+detail+"  |  单击打开，右键管理";
        home.Text = mode == "offline" ? "启动主控制台" : "打开主控制台";
        home.Enabled = chat.Enabled = service.Enabled = mode is not ("starting" or "stopping");
        restart.Visible = mode == "managed";
        restart.Enabled = mode == "managed" && active == 0;
        quit.Text = mode switch {
            "attached" => "退出托盘，保留原服务", "offline" => "退出托盘", _ => "停止服务并退出…"
        };
        quit.Enabled = mode is "attached" or "offline" || mode == "managed" && active == 0;
    }

    private void Confirm(bool reboot)
    {
        if (confirming) return;
        if (mode is "attached" or "offline") {
            if (host == null || host.HasExited) ExitThread();
            else Send("hide");
            return;
        }
        if (mode != "managed" || active != 0) return;
        confirming = true;
        var question = reboot ? "重启主工作台并打开新页面吗？" : "停止主工作台并退出托盘吗？";
        var reply = MessageBox.Show(question+"\n\n已打开的页面会断开，请先保存输入。发现有任务执行时将取消操作。",
            Title, MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2);
        confirming = false;
        if (reply == DialogResult.Yes) Send(reboot ? "restart" : "stop");
    }

    private void Warn(string message)
    {
        if (closing) return;
        MessageBox.Show(message, Title, MessageBoxButtons.OK, MessageBoxIcon.Information);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing && !closing)
        {
            closing = true;
            tray.Visible = false;
            foreach (var wait in watchers) wait.Unregister(null);
            observed?.Dispose();
            host?.Dispose();
            tray.Dispose();
            icon.Dispose();
            menu.Dispose();
            foreach (var item in images) item.Dispose();
            foreach (var font in fonts) font.Dispose();
            ui.Dispose();
        }
        base.Dispose(disposing);
    }
}

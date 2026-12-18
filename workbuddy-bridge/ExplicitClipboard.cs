using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

namespace OurFuture.WorkBuddy;

// One caller-authorized replacement. Old clipboard data is never requested.
internal sealed class ExplicitClipboard : IDisposable
{
    private readonly NativeWindow owner = new();
    private uint sequence;
    private bool attempted;

    internal ExplicitClipboard()
    {
        owner.CreateHandle(new CreateParams { Parent = (IntPtr)(-3), Caption = "Our Future WorkBuddy paste" });
    }

    internal bool StillOwnsText => IsCurrentWrite(sequence, GetClipboardSequenceNumber(), owner.Handle, GetClipboardOwner());
    internal static bool IsCurrentWrite(uint published, uint current, IntPtr ownWindow, IntPtr currentOwner) =>
        published != 0 && published == current && ownWindow != IntPtr.Zero && ownWindow == currentOwner;

    internal void Replace(string text)
    {
        if (attempted) throw new InvalidOperationException("该剪贴板操作已执行。");
        attempted = true;
        uint privacy = RegisterClipboardFormat("ExcludeClipboardContentFromMonitorProcessing");
        if (privacy == 0) throw Error("无法禁用本条剪贴板数据的历史和同步");
        var protectedFlag = Allocate(BitConverter.GetBytes(1));
        var unicode = IntPtr.Zero;
        try
        {
            unicode = Allocate(Encoding.Unicode.GetBytes(text + "\0"));
            if (!OpenClipboard(owner.Handle)) throw Error("系统剪贴板正在使用");
            try
            {
                if (!EmptyClipboard()) throw Error("无法替换系统剪贴板");
                Publish(privacy, ref protectedFlag);
                Publish(13, ref unicode); // CF_UNICODETEXT
            }
            finally { CloseClipboard(); }
            // Some providers complete their clipboard transaction at CloseClipboard.
            // A competing writer owns a different HWND and cannot be mistaken for us.
            if (GetClipboardOwner() == owner.Handle) sequence = GetClipboardSequenceNumber();
        }
        finally
        {
            if (unicode != IntPtr.Zero) GlobalFree(unicode);
            if (protectedFlag != IntPtr.Zero) GlobalFree(protectedFlag);
        }
    }

    private static IntPtr Allocate(byte[] data)
    {
        var memory = GlobalAlloc(2, (UIntPtr)data.Length); // GMEM_MOVEABLE
        if (memory == IntPtr.Zero) throw Error("无法分配剪贴板数据");
        var target = GlobalLock(memory);
        if (target == IntPtr.Zero) { GlobalFree(memory); throw Error("无法锁定剪贴板数据"); }
        try { Marshal.Copy(data, 0, target, data.Length); }
        finally { GlobalUnlock(memory); }
        return memory;
    }

    private static void Publish(uint format, ref IntPtr memory)
    {
        if (SetClipboardData(format, memory) == IntPtr.Zero) throw Error("发布剪贴板数据失败");
        memory = IntPtr.Zero; // Windows owns this handle after a successful call.
    }

    internal void Paste()
    {
        if (!StillOwnsText) throw new InvalidOperationException("本次剪贴板数据已变化，未粘贴。");
        // Insert the shortcut as one native batch. A partial result is never replayed.
        WindowsKeyboard.Paste();
    }

    internal void ClearOwnedText()
    {
        if (sequence == 0 || !OpenClipboard(owner.Handle)) return;
        try { if (StillOwnsText) EmptyClipboard(); }
        finally { CloseClipboard(); }
    }

    public void Dispose() => owner.DestroyHandle();
    private static InvalidOperationException Error(string message) => new(message, new Win32Exception(Marshal.GetLastWin32Error()));
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr GlobalAlloc(uint flags, UIntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr GlobalLock(IntPtr memory);
    [DllImport("kernel32.dll")] private static extern bool GlobalUnlock(IntPtr memory);
    [DllImport("kernel32.dll")] private static extern IntPtr GlobalFree(IntPtr memory);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern uint RegisterClipboardFormat(string name);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool OpenClipboard(IntPtr window);
    [DllImport("user32.dll")] private static extern bool CloseClipboard();
    [DllImport("user32.dll", SetLastError = true)] private static extern bool EmptyClipboard();
    [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr SetClipboardData(uint format, IntPtr data);
    [DllImport("user32.dll")] private static extern uint GetClipboardSequenceNumber();
    [DllImport("user32.dll")] private static extern IntPtr GetClipboardOwner();
}

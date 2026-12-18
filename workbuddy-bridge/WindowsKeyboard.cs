using System.Runtime.InteropServices;

namespace OurFuture.WorkBuddy;

internal static class WindowsKeyboard
{
    private const ushort Control = 0x11;
    private const ushort V = 0x56;
    private const uint KeyUp = 2;
    private const uint Unicode = 4;
    private static readonly int[] ModifiersAndPaste = [0x10, Control, 0x12, 0x5B, 0x5C, V];

    internal static bool NoShortcutModifiers() => ModifiersAndPaste.All(key => (GetAsyncKeyState(key) & 0x8000) == 0);

    internal static void Paste()
    {
        Input[] keys = [Key(Control), Key(V), Key(V, flags: KeyUp), Key(Control, flags: KeyUp)];
        var inserted = Insert(keys);
        if (inserted == keys.Length) return;
        if (inserted is 1 or 2 or 3)
        {
            Input[] releases = inserted == 2 ? [Key(V, flags: KeyUp), Key(Control, flags: KeyUp)] : [Key(Control, flags: KeyUp)];
            Insert(releases);
        }
        throw new InvalidOperationException("Windows 未完整接收粘贴快捷键，已停止。");
    }

    internal static void TypeText(ReadOnlySpan<char> text)
    {
        var keys = new Input[2 * text.Length];
        for (int i = 0; i < text.Length; i++)
        {
            keys[2 * i] = Key(0, text[i], Unicode);
            keys[2 * i + 1] = Key(0, text[i], Unicode | KeyUp);
        }
        if (Insert(keys) != keys.Length) throw new InvalidOperationException("Windows 未完整接收工作流文本输入，已停止。");
    }

    private static uint Insert(Input[] keys) => SendInput((uint)keys.Length, keys, Marshal.SizeOf<Input>());

    private static Input Key(ushort vk, ushort scan = 0, uint flags = 0) => new() { type = 1,
        data = new InputUnion { keyboard = new KeyboardInput { vk = vk, scan = scan, flags = flags } } };
    [StructLayout(LayoutKind.Sequential)] private struct Input { public uint type; public InputUnion data; }
    [StructLayout(LayoutKind.Explicit)] private struct InputUnion
    {
        [FieldOffset(0)] public KeyboardInput keyboard;
        [FieldOffset(0)] public MouseInput mouse;
    }
    [StructLayout(LayoutKind.Sequential)] private struct KeyboardInput { public ushort vk, scan; public uint flags, time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] private struct MouseInput { public int x, y; public uint data, flags, time; public UIntPtr extra; }
    [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] private static extern uint SendInput(uint count, Input[] events, int size);
}

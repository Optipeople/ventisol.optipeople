using System.Runtime.InteropServices;

namespace Ventisol.Station.Core;

// The keys a scanner in keyboard mode presses, as the characters of a barcode (KeyboardScanSource).
// The scanner presses keys, not characters: Windows turns them into characters by the PC's own
// keyboard layout, Danish at Ventisol. So a key is read for the character it makes in the layout in
// use (a layout function, KeyboardLayouts.Current in the app), never by a table of US keys: the key
// a scanner set to a US keyboard presses for "-" makes "+" on a Danish layout, and ScanCodes.Classify
// takes VS+START as VS-START. The numpad keys make the same character in every layout.
// Only the characters of a payload Ventisol prints (docs/plan-scan-commands.md §3.1) belong to a scan:
// letters, digits, "-" and the "+" a Danish layout makes of it. Anything else, and every key with Ctrl
// or Alt (AltGr is both), stays the window's or the text field's.
public static class ScanKeys
{
    // Windows virtual-key codes.
    public const int VkNumPad0 = 0x60, VkNumPad9 = 0x69, VkAdd = 0x6B, VkSubtract = 0x6D;

    public static bool Belongs(char c) => char.IsAsciiLetterOrDigit(c) || c is '-' or '+';

    // The character the key makes, when it belongs to a scan; else null.
    // layout: the character a virtual key makes in the layout in use, with or without Shift; null for
    // a key that makes none (or a dead key).
    public static char? CharOf(int virtualKey, bool shift, bool ctrlOrAlt, Func<int, bool, char?> layout)
    {
        if (ctrlOrAlt) return null;
        var c = virtualKey switch
        {
            >= VkNumPad0 and <= VkNumPad9 => (char)('0' + (virtualKey - VkNumPad0)),
            VkAdd => '+',
            VkSubtract => '-',
            _ => layout(virtualKey, shift),
        };
        return c is { } ch && Belongs(ch) ? ch : null;
    }
}

// The PC's keyboard layouts, through Windows (user32). Windows only.
public static class KeyboardLayouts
{
    // The layout the calling thread types with (the UI thread's is the app's input language).
    public static char? Current(int virtualKey, bool shift) => CharOf(GetKeyboardLayout(0), virtualKey, shift);

    // The character a virtual key makes in a layout, or null (no character, a dead key, or more than one).
    // It leaves Windows' keyboard state alone (flag 4), so a dead key a person pressed in a text field
    // (´ before e) still works.
    public static char? CharOf(IntPtr layout, int virtualKey, bool shift)
    {
        try
        {
            var state = new byte[256];
            if (shift) state[VkShift] = state[VkLShift] = 0x80;
            var scanCode = MapVirtualKeyEx((uint)virtualKey, MapVkToVsc, layout);
            var buffer = new char[8];
            var n = ToUnicodeEx((uint)virtualKey, scanCode, state, buffer, buffer.Length, DontChangeState, layout);
            return n == 1 ? buffer[0] : null;
        }
        catch (Exception e) when (e is DllNotFoundException or EntryPointNotFoundException)
        {
            return null;
        }
    }

    // The layouts loaded on this PC (the input languages of the language bar).
    public static IReadOnlyList<IntPtr> Loaded()
    {
        var n = GetKeyboardLayoutList(0, null);
        var list = new IntPtr[Math.Max(n, 0)];
        n = GetKeyboardLayoutList(list.Length, list);
        return list[..Math.Max(n, 0)];
    }

    const int VkShift = 0x10, VkLShift = 0xA0;
    const uint MapVkToVsc = 0, DontChangeState = 4;

    [DllImport("user32.dll")]
    static extern IntPtr GetKeyboardLayout(uint threadId);

    [DllImport("user32.dll")]
    static extern int GetKeyboardLayoutList(int count, [Out] IntPtr[]? list);

    [DllImport("user32.dll")]
    static extern uint MapVirtualKeyEx(uint code, uint mapType, IntPtr layout);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int ToUnicodeEx(uint virtualKey, uint scanCode, byte[] keyState,
        [Out, MarshalAs(UnmanagedType.LPArray, SizeParamIndex = 4)] char[] buffer, int bufferSize, uint flags, IntPtr layout);
}

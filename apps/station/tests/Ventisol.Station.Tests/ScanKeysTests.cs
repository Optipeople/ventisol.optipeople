using Ventisol.Station.Core;

namespace Ventisol.Station.Tests;

public class ScanKeysTests
{
    // Windows virtual keys.
    const int VkShift = 0x10, VkOemPlus = 0xBB, VkOemMinus = 0xBD, VkOem2 = 0xBF, VkD1 = 0x31;
    static int Vk(char c) => char.ToUpperInvariant(c); // A to Z and 0 to 9 are their own capitals.

    // The two layouts as tables: the character each key makes, plain and with Shift.
    // On a Danish layout the key right of 0 (VK_OEM_PLUS) is + / ?, and - / _ sits by the full stop (VK_OEM_MINUS).
    static char? Danish(int vk, bool shift) => vk switch
    {
        VkOemPlus => shift ? '?' : '+',
        VkOemMinus => shift ? '_' : '-',
        VkD1 when shift => '!',
        _ => Letters(vk, shift),
    };

    // US: the key right of 0 is VK_OEM_MINUS, - / _; then = / + (VK_OEM_PLUS).
    static char? Us(int vk, bool shift) => vk switch
    {
        VkOemPlus => shift ? '+' : '=',
        VkOemMinus => shift ? '_' : '-',
        VkOem2 => shift ? '?' : '/',
        VkD1 when shift => '!',
        _ => Letters(vk, shift),
    };

    static char? Letters(int vk, bool shift) => vk switch
    {
        >= 'A' and <= 'Z' => (char)(shift ? vk : char.ToLowerInvariant((char)vk)),
        >= '0' and <= '9' when !shift => (char)vk,
        _ => null,
    };

    // A scanner set to a US keyboard types text: the US key and Shift for each character. It presses
    // physical keys, and Windows names a key (its virtual key) by the PC's layout: the US "-" key,
    // right of 0, is VK_OEM_MINUS on a US layout and VK_OEM_PLUS on a Danish one.
    static IEnumerable<(int Vk, bool Shift)> UsKeys(string text, bool danishPc) => text.Select(c => c switch
    {
        '-' => (danishPc ? VkOemPlus : VkOemMinus, false),
        _ => (Vk(c), char.IsAsciiLetterUpper(c)),
    });

    static string Typed(IEnumerable<(int Vk, bool Shift)> keys, Func<int, bool, char?> layout) =>
        string.Concat(keys.Select(k => ScanKeys.CharOf(k.Vk, k.Shift, false, layout)).OfType<char>());

    [Fact]
    public void A_command_card_keeps_its_dash_on_a_US_layout()
    {
        Assert.Equal("VS-START", Typed(UsKeys("VS-START", false), Us));
    }

    [Fact]
    public void On_a_Danish_layout_the_scanners_dash_key_makes_a_plus_and_the_card_still_reads()
    {
        var text = Typed(UsKeys("VS-START", true), Danish);
        Assert.Equal("VS+START", text);
        Assert.Equal(ScanCommand.Start, Assert.IsType<CommandCode>(ScanCodes.Classify(text, null, [])).Command);
    }

    [Fact]
    public void A_pallet_label_reads_on_a_Danish_layout()
    {
        var text = Typed(UsKeys("VS-PL-2611251007", true), Danish);
        Assert.Equal("2611251007", Assert.IsType<PalletCode>(ScanCodes.Classify(text, null, [])).Number);
    }

    [Fact]
    public void A_scanner_set_to_a_Danish_keyboard_types_the_dash_itself()
    {
        // It presses the Danish - key, VK_OEM_MINUS.
        Assert.Equal('-', ScanKeys.CharOf(VkOemMinus, false, false, Danish));
    }

    [Fact]
    public void An_element_label_is_unchanged()
    {
        Assert.Equal("058556050103", Typed(UsKeys("058556050103", true), Danish));
        Assert.Equal("058556050103", Typed(UsKeys("058556050103", false), Us));
    }

    [Theory]
    [InlineData(0x60, '0')]
    [InlineData(0x69, '9')]
    [InlineData(0x6B, '+')] // Add
    [InlineData(0x6D, '-')] // Subtract
    public void The_numpad_makes_the_same_character_in_every_layout(int vk, char expected)
    {
        Assert.Equal(expected, ScanKeys.CharOf(vk, false, false, (_, _) => null));
        Assert.Equal(expected, ScanKeys.CharOf(vk, false, false, Danish));
    }

    [Theory]
    [InlineData(VkD1, true)]       // Shift+1: !, the demo's "scan a different element".
    [InlineData(VkOemPlus, true)]  // ? on a Danish layout.
    [InlineData(VkOemMinus, true)] // _
    [InlineData(VkShift, false)]
    [InlineData(0xDE, false)]      // æ / ø / å keys make no character in this table.
    public void Keys_that_make_no_payload_character_are_not_taken(int vk, bool shift)
    {
        Assert.Null(ScanKeys.CharOf(vk, shift, false, Danish));
    }

    [Fact]
    public void Ctrl_or_Alt_keys_are_never_taken()
    {
        Assert.Null(ScanKeys.CharOf('A', false, true, Danish));
        Assert.Null(ScanKeys.CharOf(0x6D, false, true, Danish));
    }

    [Theory]
    [InlineData('æ', false)]
    [InlineData('/', false)]
    [InlineData(' ', false)]
    [InlineData('_', false)]
    [InlineData('a', true)]
    [InlineData('Z', true)]
    [InlineData('7', true)]
    [InlineData('-', true)]
    [InlineData('+', true)]
    public void Only_the_characters_of_a_payload_belong_to_a_scan(char c, bool belongs)
    {
        Assert.Equal(belongs, ScanKeys.Belongs(c));
    }

    [Fact]
    public void A_burst_of_card_keys_is_a_scan_and_a_short_one_is_typing()
    {
        var at = new DateTimeOffset(2026, 11, 30, 8, 0, 0, TimeSpan.FromHours(1));
        var b = new KeyBurst();
        foreach (var c in Typed(UsKeys("VS-HOLD", true), Danish)) { b.Key(c, at, out _); at = at.AddMilliseconds(8); }
        Assert.Equal("VS+HOLD", b.Enter(at, out _));

        // A person typing "-1-" stays a person: too short, and the keys come back.
        foreach (var c in "-1-") { b.Key(c, at, out _); at = at.AddMilliseconds(8); }
        Assert.Null(b.Enter(at, out var released));
        Assert.Equal("-1-", released);
    }

    // Windows' own layouts, when this PC has them loaded (they are not loaded for the test: that
    // would change the user's input languages).
    [LayoutFact(LayoutFactAttribute.Danish)]
    public void Windows_Danish_layout_makes_the_characters_the_table_says()
    {
        var da = LayoutFactAttribute.Find(LayoutFactAttribute.Danish)!.Value;
        Assert.Equal('+', KeyboardLayouts.CharOf(da, VkOemPlus, false));
        Assert.Equal('-', KeyboardLayouts.CharOf(da, VkOemMinus, false));
        Assert.Equal('V', KeyboardLayouts.CharOf(da, 'V', true));
        Assert.Equal('s', KeyboardLayouts.CharOf(da, 'S', false));
        Assert.Equal('5', KeyboardLayouts.CharOf(da, '5', false));
        Assert.Equal('!', KeyboardLayouts.CharOf(da, VkD1, true));
        Assert.Equal("VS+START", Typed(UsKeys("VS-START", true), (vk, shift) => KeyboardLayouts.CharOf(da, vk, shift)));
    }

    [LayoutFact(LayoutFactAttribute.Us)]
    public void Windows_US_layout_makes_the_characters_the_table_says()
    {
        var us = LayoutFactAttribute.Find(LayoutFactAttribute.Us)!.Value;
        Assert.Equal('-', KeyboardLayouts.CharOf(us, VkOemMinus, false));
        Assert.Equal('=', KeyboardLayouts.CharOf(us, VkOemPlus, false));
        Assert.Equal('+', KeyboardLayouts.CharOf(us, VkOemPlus, true));
        Assert.Equal("VS-START", Typed(UsKeys("VS-START", false), (vk, shift) => KeyboardLayouts.CharOf(us, vk, shift)));
    }

    [Fact]
    public void The_current_layout_makes_digits_on_this_PC()
    {
        if (!OperatingSystem.IsWindows()) return;
        Assert.Equal('4', KeyboardLayouts.Current('4', false));
    }
}

public sealed class LayoutFactAttribute : FactAttribute
{
    // A keyboard, whatever language it is loaded with (the high word of a layout handle; this
    // dev PC has English (US) with the Danish keyboard, 0x04060409).
    public const ushort Danish = 0x0406, Us = 0x0409;

    public static IntPtr? Find(ushort keyboard) => !OperatingSystem.IsWindows() ? null
        : KeyboardLayouts.Loaded().Where(l => (((long)l >> 16) & 0xFFFF) == keyboard).Select(l => (IntPtr?)l).FirstOrDefault();

    public LayoutFactAttribute(ushort keyboard)
    {
        if (Find(keyboard) is null) Skip = $"The keyboard {keyboard:X4} is not loaded on this PC";
    }
}

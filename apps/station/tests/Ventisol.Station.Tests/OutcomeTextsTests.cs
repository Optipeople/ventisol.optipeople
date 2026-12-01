using Ventisol.Station.Core;

namespace Ventisol.Station.Tests;

// The tile's words after a scan (docs/plan-scan-commands.md §2, §7.6), driven through the workflows
// as the screen drives them: each scan's outcome, then its flash.
public class OutcomeTextsTests
{
    static readonly DateTimeOffset T0 = new(2026, 10, 21, 8, 0, 0, TimeSpan.FromHours(2));
    static Barcode Code(string raw) => Barcode.TryParse(raw, out var b) ? b : throw new ArgumentException(raw);

    const string A = "058556050103", B = "058557010101", C = "058556050101";

    sealed class Tile(StationConfig config)
    {
        public StationState State { get; } = new(config);
        IStationWorkflow? _flow;
        IStationWorkflow Flow => _flow ??= StationWorkflow.For(State);
        public List<ScanResult> Recorded { get; } = [];

        public OutcomeFlash Scan(string raw, DateTimeOffset at)
        {
            var code = ScanCodes.Classify(raw, null, State.Active.Select(a => a.Barcode).Concat(State.Paused.Select(p => p.Barcode))
                .Concat(State.Ready.Select(r => r.Barcode)));
            var outcome = Flow.Handle(code, at);
            Recorded.AddRange(outcome.Records);
            return OutcomeTexts.Flash(outcome, State.Station, State.MaxActive > 1);
        }
    }

    static Tile Enkel(int max = 1) => new(StationConfig.Defaults[0] with { MaxActive = max });
    static Tile Session(int max = 4) => new(StationConfig.Defaults[2] with { MaxActive = max, WorkMode = StationWorkMode.Session });

    // ----- Enkel: the words it had before Arbejdsform

    [Fact]
    public void Enkel_at_a_station_with_one_says_what_it_always_said()
    {
        var t = Enkel();
        Assert.Equal(new OutcomeFlash(false, "Scannet ind", "Ordre 58556 · Pos. 5 · stk. 3"), t.Scan(A, T0));
        Assert.Equal(new OutcomeFlash(false, "Skiftet fra 58556", "Pos. 5 stk. 3 stoppet · 05:00"), t.Scan(B, T0.AddMinutes(5)));
        Assert.Equal(new OutcomeFlash(false, "Scannet ud", "Ordre 58557 · Pos. 1 · stk. 1 · 1:02:03"), t.Scan(B, T0.AddMinutes(5).AddSeconds(3723)));
        Assert.Equal(new OutcomeFlash(true, "Ukendt stregkode", "5701234567892 er ikke en elementlabel"), t.Scan(" 5701234567892 ", T0.AddHours(2)));
    }

    [Fact]
    public void Enkel_with_several_counts_and_refuses_beyond_the_max()
    {
        var t = Enkel(max: 2);
        Assert.Equal("Startet – 1 i gang", t.Scan(A, T0).Title);
        Assert.Equal("Startet – 2 i gang", t.Scan(B, T0).Title);
        Assert.Equal(new OutcomeFlash(true, "Maks 2 i gang – scan en ud først", "Ordre 58556 · Pos. 5 · stk. 1 er ikke startet"), t.Scan(C, T0));
    }

    [Fact]
    public void A_card_at_an_enkel_station_is_not_used_here_and_says_its_mode()
    {
        var t = Enkel();
        Assert.Equal(new OutcomeFlash(true, "Kortet bruges ikke her", "Station 10 kører Enkel"), t.Scan("VS-START", T0));
        Assert.Equal(new OutcomeFlash(true, "Kortet bruges ikke her", "Station 10 kører Enkel"), t.Scan("vs+pl+2611251007", T0));
        Assert.Empty(t.Recorded);
    }

    [Fact]
    public void An_unknown_card_says_what_was_scanned()
    {
        Assert.Equal(new OutcomeFlash(true, "Ukendt kort", "VS-XYZ"), Enkel().Scan("VS-XYZ", T0));
        Assert.Equal(new OutcomeFlash(true, "Ukendt kort", "VS-HOLD-GLAS"), Session().Scan("VS-HOLD-GLAS", T0));
        Assert.Equal(new OutcomeFlash(true, "Ukendt pallelabel", "VS+PL+0042"), Session().Scan("VS+PL+0042", T0));
    }

    // ----- Session: the day of §2.2 to §2.5, flash by flash

    [Fact]
    public void Session_a_normal_day()
    {
        var t = Session();
        Assert.Equal(new OutcomeFlash(false, "Startet", "Scan elementerne, og Hold når du er færdig"), t.Scan("VS-START", T0));
        Assert.Equal(new OutcomeFlash(false, "Startet – 1 i gang", "Ordre 58556 · Pos. 5 · stk. 3"), t.Scan(A, T0.AddMinutes(1)));
        Assert.Equal("Startet – 2 i gang", t.Scan(B, T0.AddMinutes(2)).Title);
        Assert.Equal("Startet – 3 i gang", t.Scan(C, T0.AddMinutes(3)).Title);
        Assert.Equal(new OutcomeFlash(false, "Scannet ud", "Ordre 58557 · Pos. 1 · stk. 1 · 08:00"), t.Scan(B, T0.AddMinutes(10)));
        Assert.Equal(new OutcomeFlash(false, "Hold – 2 afsluttet", "58556 (2) · 2 t 0 min"), t.Scan("VS-HOLD", T0.AddHours(1).AddMinutes(2)));
        Assert.Equal([ScanKind.In, ScanKind.In, ScanKind.In, ScanKind.Out, ScanKind.Out, ScanKind.Out], t.Recorded.Select(r => r.Kind));
    }

    // Ventisol's own order (2026-12-01): the elements first, then START starts the clock.
    [Fact]
    public void Session_elements_scanned_before_start_are_ready_and_start_starts_them()
    {
        var t = Session();
        Assert.Equal(new OutcomeFlash(false, "Klar – 1 element", "Scan Start for at starte tiden"), t.Scan(A, T0));
        Assert.Equal(new OutcomeFlash(false, "Klar – 2 elementer", "Scan Start for at starte tiden"), t.Scan(B, T0.AddMinutes(1)));
        Assert.Equal(new OutcomeFlash(false, "Klar – 3 elementer", "Scan Start for at starte tiden"), t.Scan(C, T0.AddMinutes(2)));
        Assert.Equal(new OutcomeFlash(false, "Fjernet fra klar", "Ordre 58557 · Pos. 1 · stk. 1 · 2 klar"), t.Scan(B, T0.AddMinutes(3)));
        Assert.Empty(t.Recorded);
        Assert.Equal(new OutcomeFlash(false, "Startet – 2 i gang", "Tiden kører for 58556 (2)"), t.Scan("VS-START", T0.AddMinutes(5)));
        Assert.Equal(new OutcomeFlash(false, "Startet – 3 i gang", "Ordre 58557 · Pos. 1 · stk. 1"), t.Scan(B, T0.AddMinutes(6)));
        Assert.Equal([ScanKind.In, ScanKind.In, ScanKind.In], t.Recorded.Select(r => r.Kind));
    }

    [Fact]
    public void Session_start_with_one_ready_names_it_and_with_orders_counts_them()
    {
        var one = Session();
        one.Scan(A, T0);
        Assert.Equal(new OutcomeFlash(false, "Startet – 1 i gang", "Ordre 58556 · Pos. 5 · stk. 3"), one.Scan("VS-START", T0.AddMinutes(1)));
        var two = Session();
        two.Scan(A, T0);
        two.Scan(B, T0);
        two.Scan(C, T0);
        Assert.Equal("Tiden kører for 58556 (2), 58557 (1)", two.Scan("VS-START", T0.AddMinutes(1)).Detail);
    }

    [Fact]
    public void Session_the_last_ready_one_scanned_off_and_hold_with_only_ready_ones()
    {
        var t = Session();
        t.Scan(A, T0);
        Assert.Equal(new OutcomeFlash(false, "Fjernet fra klar", "Ordre 58556 · Pos. 5 · stk. 3"), t.Scan(A, T0.AddMinutes(1)));
        t.Scan(A, T0.AddMinutes(2));
        t.Scan(B, T0.AddMinutes(2));
        Assert.Equal(new OutcomeFlash(false, "Hold – 2 elementer fjernet", "Tiden blev ikke startet"), t.Scan("VS-HOLD", T0.AddMinutes(3)));
        Assert.Empty(t.Recorded);
    }

    [Fact]
    public void Session_a_break()
    {
        var t = Session();
        t.Scan("VS-START", T0);
        t.Scan(A, T0);
        t.Scan(B, T0.AddMinutes(1));
        t.Scan(C, T0.AddMinutes(2));
        Assert.Equal(new OutcomeFlash(false, "Pause", "3 elementer på pause · tiden er stoppet"), t.Scan("VS-PAUSE", T0.AddMinutes(30)));
        Assert.Equal(new OutcomeFlash(true, "Pause – scan Start først", "Ordre 58556 · Pos. 5 · stk. 3 er ikke startet"), t.Scan(A, T0.AddMinutes(35)));
        Assert.Equal(new OutcomeFlash(true, "Allerede på pause", "Scan Start for at fortsætte"), t.Scan("VS-PAUSE", T0.AddMinutes(36)));
        Assert.Equal(new OutcomeFlash(false, "Fortsætter", "3 i gang igen"), t.Scan("VS-START", T0.AddMinutes(45)));
        Assert.Equal(new OutcomeFlash(true, "Allerede i gang", "3 i gang"), t.Scan("VS-START", T0.AddMinutes(46)));
        // The flash says the time worked, the pause left out: 30 before it, 15 after.
        Assert.Equal("Ordre 58556 · Pos. 5 · stk. 3 · 45:00", t.Scan(A, T0.AddMinutes(60)).Detail);
    }

    [Fact]
    public void Session_one_paused_element_has_the_singular()
    {
        var t = Session();
        t.Scan(A, T0);
        t.Scan("VS-START", T0);
        Assert.Equal("1 element på pause · tiden er stoppet", t.Scan("VS+PAUSE", T0.AddMinutes(5)).Detail);
        Assert.Equal("Hold – 1 afsluttet", t.Scan("VS-HOLD", T0.AddMinutes(9)).Title);
        Assert.Equal("58556 (1) · 5 min", OutcomeTexts.Held([WorkRecord.Chain(t.State.Station, Code(A), [new Pass(T0, T0.AddMinutes(5))], ScanEventKind.Hold)]));
    }

    [Fact]
    public void Session_shortcuts_and_mistakes()
    {
        var t = Session(max: 2);
        Assert.Equal(new OutcomeFlash(true, "Intet i gang", "Scan elementerne og Start først"), t.Scan("VS-PAUSE", T0));
        Assert.Equal(new OutcomeFlash(true, "Intet i gang", "Scan elementerne og Start først"), t.Scan("VS-HOLD", T0));
        Assert.Equal("Klar – 1 element", t.Scan(A, T0.AddMinutes(1)).Title);
        t.Scan(B, T0.AddMinutes(2));
        // "Max i gang" counts the ready ones.
        Assert.Equal(new OutcomeFlash(true, "Maks 2 i gang – scan en ud eller Hold", "Ordre 58556 · Pos. 5 · stk. 1 er ikke startet"), t.Scan(C, T0.AddMinutes(3)));
        Assert.Equal(new OutcomeFlash(true, "Intet i gang", "Scan elementerne og Start først"), t.Scan("VS-PAUSE", T0.AddMinutes(3)));
        t.Scan("VS-START", T0.AddMinutes(4));
        Assert.Equal(new OutcomeFlash(true, "Maks 2 i gang – scan en ud eller Hold", "Ordre 58556 · Pos. 5 · stk. 1 er ikke startet"), t.Scan(C, T0.AddMinutes(5)));
        Assert.Equal(new OutcomeFlash(true, "Kortet bruges ikke her", "Station 30 kører Session"), t.Scan("VS-UNDO", T0.AddMinutes(4)));
    }

    [Fact]
    public void Session_with_one_says_started_not_scanned_in_and_never_switches()
    {
        var t = Session(max: 1);
        Assert.Equal("Klar – 1 element", t.Scan(A, T0).Title);
        Assert.Equal("Maks 1 i gang – scan en ud eller Hold", t.Scan(B, T0.AddMinutes(1)).Title);
        Assert.Equal("Startet – 1 i gang", t.Scan("VS-START", T0.AddMinutes(2)).Title);
        Assert.Equal("Maks 1 i gang – scan en ud eller Hold", t.Scan(B, T0.AddMinutes(3)).Title);
    }

    [Fact]
    public void The_pause_time_shows_hours_minutes_and_seconds()
    {
        Assert.Equal("Pause 0:12:40", OutcomeTexts.PauseTime(TimeSpan.FromSeconds(760)));
        Assert.Equal("Pause 1:02:03", OutcomeTexts.PauseTime(TimeSpan.FromSeconds(3723)));
        Assert.Equal("Pause 0:00:00", OutcomeTexts.PauseTime(TimeSpan.FromSeconds(-5)));
    }

    // A command card read twice by the cradle is one scan (RepeatScans keys it by its word).
    [Fact]
    public void A_card_read_twice_within_the_window_is_a_repeat()
    {
        var repeats = new RepeatScans();
        Assert.False(repeats.IsRepeat(3, "VS-START", T0));
        Assert.True(repeats.IsRepeat(3, "VS-START", T0.AddSeconds(0.3)));
        Assert.False(repeats.IsRepeat(3, "VS-PAUSE", T0.AddSeconds(0.5)));
        Assert.False(repeats.IsRepeat(3, Code(A), T0.AddSeconds(0.6)));
        Assert.True(repeats.IsRepeat(3, A, T0.AddSeconds(0.7)));
    }
}

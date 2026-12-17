namespace Ventisol.Station.Core.Cloud;

// What the screen shows, rebuilt from scans: per station number the elements in progress and
// since when (oldest first, at most the station's "Max i gang"; a station with none is left out),
// and the finished work, in the order it finished.
// AutoStopped: per station number, its latest stop at shift end in the scans given (the window, not
// only today) and the elements it stopped; a station with none is left out. For the idle line and
// the "Startet igen" text (docs/plan-shift-end.md §6.4).
// Paused: per station number, the elements on pause there (Session, docs/plan-scan-commands.md
// §7.5), in the order they were in progress; a station with none is left out. Those on hold (§13)
// have Held set.
public sealed record ReplayResult(IReadOnlyDictionary<int, IReadOnlyList<ActiveElement>> InProgress, IReadOnlyList<WorkRecord> Done)
{
    public static ReplayResult Empty { get; } = new(new Dictionary<int, IReadOnlyList<ActiveElement>>(), []);

    public IReadOnlyDictionary<int, AutoStop> AutoStopped { get; init; } = new Dictionary<int, AutoStop>();

    public IReadOnlyDictionary<int, IReadOnlyList<PausedElement>> Paused { get; init; } = new Dictionary<int, IReadOnlyList<PausedElement>>();
}

// A stop at shift end at a station: its time (the ShiftEnd rows' ScanTime) and the elements stopped then.
public sealed record AutoStop(DateTimeOffset At, IReadOnlyList<Barcode> Elements);

// The scans CloudSync has, raw, from Since (the start of the window read) on. The app adds the
// scans it recorded itself and replays them on its own thread, so none of its scans is undone.
// FromCloud: read from OptiCloud, not only this PC's journal and outbox.
// Refresh: a Scan mode PC reading OptiCloud again after its start, for the widgets and the report.
// The stations on the screen keep their own state then; only what is done today follows OptiCloud.
public sealed record LoadedScans(IReadOnlyList<ScanEvent> Events, DateTimeOffset Since, bool FromCloud = false, bool Refresh = false);

// The rules are in docs/opticloud-scans.md (Rules), shared with the reports site and checked
// against the same vectors (docs/scan-rules-vectors.json).
public static class ScanReplay
{
    // Pairs by station number and barcode, oldest first; at the same time as TieRank.
    // - In then Out: one pass. Scanning it in again later (rework) makes another record.
    // - A second In while one is open: the earlier never got its Out (a missed scan), the later wins.
    // - An Out with no In: its In is older than the scans given, so the start is put back from
    //   DurationSec; without one it can't be timed and is skipped.
    // - In progress at a station: its latest Ins with no Out, as many as its "Max i gang" (one at a
    //   station with 1), over all the scans given, so an element scanned in before midnight is still
    //   there in the morning. An older open In beyond that is a missed scan-out.
    // - Session (docs/plan-scan-commands.md §7.5): an Out with Pause does not end the record, it
    //   pauses it. An In with Resume at the same station joins the next pass to it: a chain, one
    //   record, Start its first In, End its last Out, Active the sum of its passes. An element whose
    //   last row anywhere is such a Pause Out is paused there (Paused), not done; its In carries the
    //   chain so far (ActiveElement.Earlier, Before). A Mark closes a pause: the record is done at its
    //   Pause Out with the Mark's Event (Hold, or ShiftEnd). Any other row of the element, here or at
    //   another station, ends the pause too: the record is done at its Pause Out (EndEvent Pause).
    // - On hold (docs/plan-scan-commands.md §13): a paused element is on hold, not paused by PAUSE,
    //   when its Pause Out's ScanId is among held (this PC's marks, HeldMarks), or when another
    //   element was in progress at the station at that Pause Out and stayed so after it (PAUSE stops
    //   every element at once, so only a hold leaves one running). Else it is taken as paused by PAUSE.
    // - A record's EndEvent is the Event of the row that ended it.
    // - A late Out (docs/plan-shift-end.md §4.6): an Out with no open In, when the last record of that
    //   station and barcode ended with ShiftEnd at most ShiftEndRule.LateOutWins before, ends that
    //   record instead (EndEvent Scan); later than that it is skipped.
    // - Pakning (docs/plan-packing-checklist.md §5): an Out with CheckedOut pairs like any Out (a
    //   record of no length when it has no In; DurationSec 0), but is never a late Out. A Mark with
    //   Undo cancels the latest CheckedOut record of its barcode at its station not cancelled yet, and
    //   is itself dropped; with none, it does nothing.
    // - Done: with today, only records that end at or after today (one spanning midnight counts
    //   for the day it ends); without, all.
    // Each ScanId counts once. Stations come from the settings by number, so records compare
    // equal to the screen's; a station number the settings don't know is built from the scan.
    // "Max i gang" per station number: maxOpen when it has the station, else the station's own
    // (StationConfig.MaxActive), else 1.
    // The order of rows at the same time: an ordinary In, a Pause Out, a Resume In, any other Out, a
    // Mark. A Pause Out and a Resume In of one START in the same second then pause and resume the
    // running pass, whichever came in first. As the portal's pairing (apps/web lib/derive/pairing.ts
    // tieRank).
    public static int TieRank(ScanEvent e) => e switch
    {
        { Direction: ScanDirection.Mark } => 4,
        { Direction: ScanDirection.In } => e.Event == ScanEventKind.Resume ? 2 : 0,
        _ => e.Event == ScanEventKind.Pause ? 1 : 3,
    };

    public static ReplayResult Replay(IEnumerable<ScanEvent> events, IEnumerable<StationConfig> stations, DateTimeOffset? today = null,
        IReadOnlyDictionary<int, int>? maxOpen = null, IReadOnlySet<Guid>? held = null)
    {
        var known = stations.GroupBy(s => s.Number).ToDictionary(g => g.Key, g => g.First());
        // Per station and barcode: its open In, and the passes of its chain before that In.
        var open = new Dictionary<(int Station, string Barcode), (ScanEvent In, IReadOnlyList<Pass> Earlier)>();
        // Per station and barcode: a chain on pause, its passes (the last ends at the Pause Out) and its last In.
        var paused = new Dictionary<(int Station, string Barcode), (IReadOnlyList<Pass> Passes, ScanEvent? LastIn, ScanEvent Pause)>();
        var records = new List<WorkRecord>();
        // Per station and barcode, its last record (an index into records), while no In came after it.
        var last = new Dictionary<(int Station, string Barcode), int>();
        // Records that ended with ShiftEnd, when that stop was (the Out's or the Mark's time), and
        // whether an Out ended it (only then can a late Out follow).
        var stops = new Dictionary<int, (DateTimeOffset At, bool ByOut)>();
        // Check-outs an Undo cancelled (indexes into records).
        var undone = new HashSet<int>();
        // Per Pause Out (its ScanId): the Ins of the other elements in progress at its station then.
        // Per In (its ScanId): when it stopped being in progress (its Out, or a later In of the element).
        var witnesses = new Dictionary<Guid, IReadOnlyList<Guid>>();
        var closedAt = new Dictionary<Guid, DateTimeOffset>();

        StationConfig StationOf(ScanEvent e) => known.GetValueOrDefault(e.StationNo) ?? new StationConfig(e.StationNo, "", e.StationKind);

        int Add((int Station, string Barcode) key, WorkRecord record)
        {
            last[key] = records.Count;
            records.Add(record);
            return records.Count - 1;
        }

        // A chain on pause that ends without a Resume: done at its pause, with endEvent.
        int EndPause((int Station, string Barcode) key, ScanEventKind endEvent)
        {
            var (passes, _, pause) = paused[key];
            paused.Remove(key);
            return Add(key, WorkRecord.Chain(StationOf(pause), pause.Barcode, passes, endEvent));
        }

        foreach (var e in events.DistinctBy(e => e.ScanId).OrderBy(e => e.At).ThenBy(ScanReplay.TieRank))
        {
            var key = (e.StationNo, e.Barcode.Raw);

            // A Mark carries no time and never pairs. One that closes a pause ends that chain.
            if (e.Direction == ScanDirection.Mark)
            {
                if (e.Event == ScanEventKind.Undo)
                {
                    for (var i = records.Count - 1; i >= 0; i--)
                        if (!undone.Contains(i) && records[i] is { IsCheckout: true } r && r.Station.Number == e.StationNo && r.Barcode.Raw == e.Barcode.Raw && r.End <= e.At)
                        {
                            undone.Add(i);
                            break;
                        }
                }
                else if (paused.ContainsKey(key))
                {
                    var i = EndPause(key, e.Event);
                    if (e.Event == ScanEventKind.ShiftEnd) stops[i] = (e.At, false);
                }
                continue;
            }

            // Any other row of the element ends its pauses, but a Resume where it was paused: that goes on.
            var resumes = e is { Direction: ScanDirection.In, Event: ScanEventKind.Resume } && paused.ContainsKey(key);
            foreach (var other in paused.Keys.Where(k => k.Barcode == e.Barcode.Raw && !(resumes && k == key)).ToList())
                EndPause(other, ScanEventKind.Pause);

            if (e.Direction == ScanDirection.In)
            {
                IReadOnlyList<Pass> earlier = [];
                if (resumes)
                {
                    earlier = paused[key].Passes;
                    paused.Remove(key);
                }
                if (open.TryGetValue(key, out var missed)) closedAt[missed.In.ScanId] = e.At;
                open[key] = (e, earlier);
                last.Remove(key);
                continue;
            }

            IReadOnlyList<Pass> chain;
            ScanEvent? lastIn = null;
            if (open.Remove(key, out var opening))
            {
                chain = [.. opening.Earlier, new Pass(opening.In.At, e.At)];
                lastIn = opening.In;
                closedAt[opening.In.ScanId] = e.At;
            }
            else if (e.Event != ScanEventKind.CheckedOut && last.TryGetValue(key, out var i) && stops.TryGetValue(i, out var stop) && stop.ByOut)
            {
                // A late Out after a stop at shift end: the real Out wins within LateOutWins, else it is skipped.
                if (e.At - records[i].End <= ShiftEndRule.LateOutWins)
                {
                    records[i] = WorkRecord.Chain(records[i].Station, records[i].Barcode, [.. records[i].Worked.SkipLast(1), new Pass(records[i].Worked.Last().From, e.At)], e.Event);
                    stops.Remove(i);
                }
                continue;
            }
            // A stop at shift end after the element was already scanned out (a real Out that came in
            // late from another PC's outbox, before the stop time): the element is done; the stop
            // must not count its time again from its DurationSec.
            else if (e.Event == ScanEventKind.ShiftEnd && last.ContainsKey(key)) continue;
            else if (e.DurationSec is { } seconds) chain = [new Pass(e.At - TimeSpan.FromSeconds(Math.Max(0, seconds)), e.At)];
            else continue;

            if (e.Event == ScanEventKind.Pause)
            {
                // Only the Ins the station kept then (its newest "Max i gang", this one's included): an
                // older one is a missed scan-out.
                var then = open.Where(o => o.Key.Station == e.StationNo).Select(o => o.Value.In);
                if (lastIn is not null) then = then.Append(lastIn);
                witnesses[e.ScanId] = [.. then.OrderBy(i => i.At).TakeLast(Max(e.StationNo)).Where(i => i != lastIn).Select(i => i.ScanId)];
                paused[key] = (chain, lastIn, e);
                continue;
            }
            var added = Add(key, WorkRecord.Chain(StationOf(e), e.Barcode, chain, e.Event));
            if (e.Event == ScanEventKind.ShiftEnd) stops[added] = (e.At, true);
        }

        // In the order they finished; a record a late Out moved finishes at that Out.
        var done = records.Where((r, i) => !undone.Contains(i) && (today is not { } t || r.End >= t)).OrderBy(r => r.End).ToList();

        var autoStopped = stops.GroupBy(s => records[s.Key].Station.Number).ToDictionary(
            g => g.Key,
            g =>
            {
                var at = g.Max(s => s.Value.At);
                return new AutoStop(at, [.. g.Where(s => s.Value.At == at).Select(s => records[s.Key].Barcode)]);
            });

        int Max(int station)
        {
            var max = maxOpen is not null && maxOpen.TryGetValue(station, out var given) ? given : known.GetValueOrDefault(station)?.MaxActive ?? 1;
            return Math.Clamp(max, 1, StationConfig.MaxActiveLimit);
        }
        var inProgress = open.Values.GroupBy(o => o.In.StationNo).ToDictionary(
            g => g.Key,
            g => (IReadOnlyList<ActiveElement>)[.. g.OrderBy(o => o.In.At).ThenBy(o => o.In.Barcode.Raw, StringComparer.Ordinal)
                .TakeLast(Max(g.Key)).Select(o => new ActiveElement(o.In.Barcode, o.In.At, o.In.ScanId) { Earlier = o.Earlier })]);

        // On hold: marked so on this PC, or another element ran on past its Pause Out (ended later, or
        // still in progress; an open In beyond "Max i gang" is a missed scan-out and does not count).
        var running = inProgress.Values.SelectMany(a => a).Select(a => a.InScanId).OfType<Guid>().ToHashSet();
        bool Held(ScanEvent pause) =>
            held?.Contains(pause.ScanId) == true
            || witnesses.GetValueOrDefault(pause.ScanId, []).Any(i => closedAt.TryGetValue(i, out var end) ? end > pause.At : running.Contains(i));

        // A paused element as the station holds it: its last pass's In (Since, its ScanId when the In
        // is among the scans), the passes before it, and its pause.
        var pausedNow = paused.Values.GroupBy(p => p.Pause.StationNo).ToDictionary(
            g => g.Key,
            g => (IReadOnlyList<PausedElement>)[.. g
                .Select(p => new PausedElement(new ActiveElement(p.Pause.Barcode, p.Passes[^1].From, p.LastIn?.ScanId) { Earlier = [.. p.Passes.SkipLast(1)] }, p.Pause.At)
                    { Held = Held(p.Pause), PauseScanId = p.Pause.ScanId })
                .OrderBy(p => p.Element.Since).ThenBy(p => p.Barcode.Raw, StringComparer.Ordinal)]);

        return new ReplayResult(inProgress, done) { AutoStopped = autoStopped, Paused = pausedNow };
    }
}

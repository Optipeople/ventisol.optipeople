using System.Net;
using Ventisol.Station.Core;
using Ventisol.Station.Core.Cloud;
using static Ventisol.Station.Tests.TestScans;

namespace Ventisol.Station.Tests;

public sealed class CloudSyncTests : IDisposable
{
    // Midday today, local time, so "since midnight" holds the morning.
    static readonly DateTimeOffset Now = new(DateTime.Today.AddHours(12));
    static readonly DateTimeOffset Midnight = CloudSync.Midnight(Now);
    const string A = "058556050103", B = "058556050102", C = "058556050101";

    readonly string _folder = TempFolder();
    readonly List<string> _log = [];
    readonly List<TimeSpan> _waits = [];

    public void Dispose()
    {
        try { Directory.Delete(_folder, recursive: true); } catch (IOException) { }
    }

    Task Fast(TimeSpan t, CancellationToken ct)
    {
        lock (_waits) _waits.Add(t);
        return Task.Delay(5, ct);
    }

    CloudSync Sync(FakeOptiCloud api, StationMode mode = StationMode.Scan, string? password = FakeOptiCloud.Password, StationSettings? settings = null,
        Ticking? monotonic = null) =>
        new(settings ?? FakeOptiCloud.Settings(mode), password, _folder, m => { lock (_log) _log.Add(m); }, () => Now, api, Fast, monotonic is null ? null : () => monotonic.Now);

    // A monotonic clock the test moves on; the PC's clock stands still at Now.
    public sealed class Ticking
    {
        long _ticks = CloudSyncTests.Now.UtcTicks;
        public DateTimeOffset Now => new(Interlocked.Read(ref _ticks), TimeSpan.Zero);
        public void Add(TimeSpan t) => Interlocked.Add(ref _ticks, t.Ticks);
    }

    // What the app does with Loaded: replays it for today.
    static ReplayResult Today(LoadedScans l) => ScanReplay.Replay(l.Events, TestStations.Named, Midnight);

    static List<LoadedScans> Watch(CloudSync sync)
    {
        var loaded = new List<LoadedScans>();
        sync.Loaded += (_, l) => { lock (loaded) loaded.Add(l); };
        return loaded;
    }

    static int Count(List<LoadedScans> loaded) { lock (loaded) return loaded.Count; }

    // Pakning: an order's rows however old, once connected (docs/plan-packing-checklist.md §5).
    [Fact(Timeout = 10000)]
    public async Task An_order_is_read_with_its_old_rows_once_connected()
    {
        var api = new FakeOptiCloud();
        var old = In(A, 1, Now.AddDays(-5));
        api.AddRow(old);
        api.AddRow(In("058557010101", 1, Now.AddHours(-1)));
        using var sync = Sync(api);
        Assert.Null(await sync.ReadOrderAsync(58556));
        var loaded = Watch(sync);

        sync.Start();
        await Until(() => sync.Status.State == CloudState.Online && Count(loaded) >= 1);

        Assert.Equal([old], await sync.ReadOrderAsync(58556));
    }

    [Fact(Timeout = 10000)]
    public async Task A_recorded_scan_becomes_a_row()
    {
        var api = new FakeOptiCloud();
        using var sync = Sync(api);
        var loaded = Watch(sync);

        sync.Start();
        await Until(() => sync.Status.State == CloudState.Online && Count(loaded) >= 2);
        Assert.True(sync.Record(In(A, 1, Now.AddMinutes(-1))));
        await Until(() => api.RowCount == 1 && sync.Pending == 0);

        Assert.Equal(ScanEvent.Columns.Count, api.Scans.Columns.Count);
        Assert.Equal(A, (string?)api.Scans.Rows[0]["Barcode"]);
        Assert.Equal("Forbundet · Ventisol", sync.Status.Text);
        Assert.Equal(Now, sync.Status.LastSync);
    }

    [Fact(Timeout = 10000)]
    public async Task At_start_what_the_pc_has_is_shown_at_once_then_with_opticloud()
    {
        var api = new FakeOptiCloud();
        api.AddRow(In(A, 1, Now.AddHours(-2)));
        api.AddRow(Out(A, 1, Now.AddHours(-1)));
        api.AddRow(In(B, 2, Now.AddDays(-2)));
        new Outbox(Path.Combine(_folder, "outbox")).Add(In(B, 3, Now.AddMinutes(-5)));
        api.Down = true;
        var mono = new Ticking();
        using var sync = Sync(api, monotonic: mono);
        var loaded = Watch(sync);

        sync.Start();
        // Before any network.
        Assert.Equal([3], Today(Assert.Single(loaded)).InProgress.Keys);
        // A scan from before the start waits from the start: the first tries get their minute.
        await Until(() => api.Count("login") > 1);
        Assert.Equal(CloudState.Connecting, sync.Status.State);
        mono.Add(TimeSpan.FromSeconds(61));
        await Until(() => sync.Status.State == CloudState.Offline);
        Assert.Equal("Offline · 1 scanning venter", sync.Status.Text);
        api.Down = false;
        await Until(() => Count(loaded) >= 2);

        var today = Today(loaded[1]);
        Assert.Single(today.Done);
        Assert.Equal(TimeSpan.FromHours(1), today.Done[0].Duration);
        Assert.Equal([3], today.InProgress.Keys);
        Assert.Equal(Now - CloudSync.Window, loaded[1].Since);
        await Until(() => api.RowCount == 4);
    }

    [Fact(Timeout = 10000)]
    public async Task An_element_in_progress_at_midnight_is_still_there_after_a_restart()
    {
        var api = new FakeOptiCloud();
        api.AddRow(In(A, 1, Midnight.AddHours(-2)));
        api.AddRow(In(B, 2, Midnight.AddHours(-1)));
        api.AddRow(Out(B, 2, Midnight.AddHours(7)));
        api.AddRow(In(C, 3, Midnight.AddHours(-3)));
        api.AddRow(Out(C, 3, Midnight.AddHours(-2.5)));
        // Older than the window: forgotten.
        api.AddRow(In(C, 4, Now.AddHours(-40)));
        using var sync = Sync(api);
        var loaded = Watch(sync);

        sync.Start();
        await Until(() => Count(loaded) >= 2);

        var today = Today(loaded[1]);
        Assert.Equal([1], today.InProgress.Keys);
        Assert.Equal(Midnight.AddHours(-2), Assert.Single(today.InProgress[1]).Since);
        var done = Assert.Single(today.Done);
        Assert.Equal((Code(B), Midnight.AddHours(-1)), (done.Barcode, done.Start));
    }

    [Fact(Timeout = 10000)]
    public async Task A_restart_without_network_shows_what_was_sent_before_from_the_journal()
    {
        var api = new FakeOptiCloud();
        using (var first = Sync(api))
        {
            first.Start();
            first.Record(In(A, 1, Now.AddMinutes(-10)));
            first.Record(Out(A, 1, Now.AddMinutes(-4)));
            await Until(() => api.RowCount == 2 && first.Pending == 0);
        }
        Assert.Single(Directory.GetFiles(Path.Combine(_folder, "journal"), $"{Now:yyyy-MM-dd}.jsonl"));

        api.Down = true;
        using var sync = Sync(api);
        var loaded = Watch(sync);
        sync.Start();

        var today = Today(Assert.Single(loaded));
        Assert.Equal(TimeSpan.FromMinutes(6), Assert.Single(today.Done).Duration);
    }

    // A Session station paused, then a restart (docs/plan-scan-commands.md §10 step 6): the paused
    // set comes back from the journal alone, from OptiCloud alone, and from both (each row once).
    [Fact(Timeout = 10000)]
    public async Task A_restart_while_paused_brings_the_paused_set_back_from_journal_cloud_or_both()
    {
        ScanEvent[] rows =
        [
            In(A, 3, Now.AddMinutes(-40)),
            In(B, 3, Now.AddMinutes(-35)),
            Scan(A, 3, ScanDirection.Out, Now.AddMinutes(-10), 1800) with { Event = ScanEventKind.Pause },
            Scan(B, 3, ScanDirection.Out, Now.AddMinutes(-10), 1500) with { Event = ScanEventKind.Pause },
            // C was paused and closed with a Mark: done, not paused.
            In(C, 3, Now.AddMinutes(-50)),
            Scan(C, 3, ScanDirection.Out, Now.AddMinutes(-45), 300) with { Event = ScanEventKind.Pause },
            Scan(C, 3, ScanDirection.Mark, Now.AddMinutes(-44)) with { Event = ScanEventKind.Hold },
        ];
        static void Paused(ReplayResult r)
        {
            Assert.Empty(r.InProgress);
            Assert.Equal([(A, 30), (B, 25)], r.Paused[3].Select(p => (p.Barcode.Raw, (int)p.Before.TotalMinutes)));
            var c = Assert.Single(r.Done);
            Assert.Equal((C, ScanEventKind.Hold, TimeSpan.FromMinutes(5)), (c.Barcode.Raw, c.EndEvent, c.Active));
        }

        // Recorded here and sent: the journal has them, and so does OptiCloud.
        var api = new FakeOptiCloud();
        using (var first = Sync(api))
        {
            first.Start();
            foreach (var row in rows) first.Record(row);
            await Until(() => api.RowCount == rows.Length && first.Pending == 0);
        }

        // Journal only: no network.
        api.Down = true;
        using (var offline = Sync(api))
        {
            var loaded = Watch(offline);
            offline.Start();
            Paused(Today(Assert.Single(loaded)));
        }

        // Both: the journal at once, then OptiCloud with the same rows.
        api.Down = false;
        using (var both = Sync(api))
        {
            var loaded = Watch(both);
            both.Start();
            await Until(() => Count(loaded) >= 2);
            Assert.True(loaded[1].FromCloud);
            Paused(Today(loaded[1]));
        }

        // OptiCloud only: another PC (no journal here).
        Directory.Delete(Path.Combine(_folder, "journal"), recursive: true);
        using (var cloud = Sync(api))
        {
            var loaded = Watch(cloud);
            cloud.Start();
            await Until(() => Count(loaded) >= 2);
            Assert.Empty(Today(loaded[0]).Paused);
            Paused(Today(loaded[1]));
        }
    }

    [Fact(Timeout = 10000)]
    public async Task A_viewer_keeps_no_journal_and_shows_nothing_before_it_has_read()
    {
        var api = new FakeOptiCloud { Down = true };
        using var sync = Sync(api, StationMode.Viewer);
        var loaded = Watch(sync);

        sync.Start();
        await Until(() => sync.Status.State == CloudState.Offline);

        Assert.Empty(loaded);
        Assert.False(sync.Record(In(A, 1, Now)));
        Assert.False(Directory.Exists(Path.Combine(_folder, "journal")));
    }

    [Fact(Timeout = 10000)]
    public async Task A_pc_switched_to_viewer_still_sends_what_waits()
    {
        new Outbox(Path.Combine(_folder, "outbox")).Add(In(A, 1, Now.AddMinutes(-3)));
        var api = new FakeOptiCloud();
        using var sync = Sync(api, StationMode.Viewer);

        sync.Start();

        await Until(() => api.RowCount == 1 && sync.Pending == 0);
    }

    [Fact(Timeout = 10000)]
    public async Task A_viewer_without_machines_names_its_stations_after_the_machines_their_scans_go_to()
    {
        var machine = Guid.NewGuid();
        var api = new FakeOptiCloud();
        api.Machines.Add((machine, "Montage 10"));
        api.AddRow(In(A, 1, Now.AddMinutes(-30)) with { MachineId = machine });
        using var sync = Sync(api, StationMode.Viewer);
        var renamed = new List<IReadOnlyDictionary<int, string>>();
        sync.StationsRenamed += (_, r) => { lock (renamed) renamed.Add(r); };

        sync.Start();

        await Until(() => { lock (renamed) return renamed.Count > 0; });
        lock (renamed) Assert.Equal(new Dictionary<int, string> { [1] = "Montage 10" }, renamed[0]);
        // Said once: the names it has given are the names it has.
        var reads = api.Count("GetByAccountId");
        await Until(() => api.Count("GetByAccountId") > reads + 2);
        lock (renamed) Assert.Single(renamed);
    }

    [Fact(Timeout = 10000)]
    public async Task A_viewer_names_its_stations_as_the_scan_pc_does_whatever_it_was_set_up_with()
    {
        var machine = Guid.NewGuid();
        var old = Guid.NewGuid();
        var api = new FakeOptiCloud();
        api.Machines.Add((machine, "KMW Svejser"));
        api.Machines.Add((old, "KMW"));
        // Station 1 goes to the machine on the scan PC; station 5 has none there, and is called Bord 1 on its rows.
        api.AddRow(In(A, 1, Now.AddMinutes(-30)) with { MachineId = machine });
        api.AddRow(In(B, 5, Now.AddMinutes(-20)) with { Station = "Bord 1" });
        // This viewer was set up with the old machine for station 1, and has a saved name for station 5.
        var settings = FakeOptiCloud.Settings(StationMode.Viewer);
        settings = settings with
        {
            Stations = [.. settings.Stations.Select(s => s.Number switch
            {
                1 => s with { MachineId = old },
                5 => s with { Name = "Gemt navn" },
                _ => s,
            })],
        };
        using var sync = Sync(api, StationMode.Viewer, settings: settings);
        var renamed = new Dictionary<int, string>();
        sync.StationsRenamed += (_, r) => { lock (renamed) foreach (var (n, name) in r) renamed[n] = name; };

        sync.Start();

        await Until(() => { lock (renamed) return renamed.Count == 2; });
        // Station 5's scans go to no machine: it has no name, never the one on its rows.
        lock (renamed) Assert.Equal(new Dictionary<int, string> { [1] = "KMW Svejser", [5] = "" }, renamed);
    }

    [Fact(Timeout = 10000)]
    public async Task A_scan_pc_keeps_the_machine_of_a_station_it_scans_and_follows_the_others()
    {
        var mine = Guid.NewGuid();
        var other = Guid.NewGuid();
        var api = new FakeOptiCloud();
        api.Machines.Add((mine, "Montage 10"));
        api.Machines.Add((other, "Montage 20"));
        // Another PC scanned station 1 to another machine, and scans station 3 (no scanner here) as Bord 3.
        api.AddRow(In(A, 1, Now.AddMinutes(-30)) with { MachineId = other });
        api.AddRow(In(B, 3, Now.AddMinutes(-20)) with { Station = "Bord 3" });
        var settings = FakeOptiCloud.Settings();
        settings = settings with
        {
            Stations = [.. settings.Stations.Select(s => s.Number switch
            {
                1 => s with { MachineId = mine, ScannerSerial = "usb:1" },
                3 => s with { Name = "Gemt navn" },
                _ => s,
            })],
        };
        using var sync = Sync(api, settings: settings);
        var renamed = new Dictionary<int, string>();
        sync.StationsRenamed += (_, r) => { lock (renamed) foreach (var (n, name) in r) renamed[n] = name; };

        sync.Start();

        await Until(() => { lock (renamed) return renamed.Count == 2; });
        lock (renamed) Assert.Equal(new Dictionary<int, string> { [1] = "Montage 10", [3] = "" }, renamed);
    }

    [Fact(Timeout = 10000)]
    public async Task A_viewer_polls_and_tells_when_something_changed()
    {
        var api = new FakeOptiCloud();
        api.AddRow(In(A, 1, Now.AddMinutes(-30)));
        using var sync = Sync(api, StationMode.Viewer);
        var loaded = Watch(sync);

        sync.Start();
        await Until(() => Count(loaded) == 1);
        Assert.Equal(Code(A), Assert.Single(Today(loaded[0]).InProgress[1]).Barcode);

        var polls = api.Count("GetRowsPaged");
        await Until(() => api.Count("GetRowsPaged") > polls + 2);
        Assert.Single(loaded);

        api.AddRow(Out(A, 1, Now.AddMinutes(-2)));
        await Until(() => Count(loaded) == 2);
        Assert.Empty(Today(loaded[1]).InProgress);
        Assert.Single(Today(loaded[1]).Done);
        Assert.Equal(0, api.Count("CreateRow"));
    }

    [Fact(Timeout = 10000)]
    public async Task A_scan_station_keeps_following_other_pcs_scans()
    {
        var api = new FakeOptiCloud();
        using var sync = Sync(api);
        var loaded = Watch(sync);

        sync.Start();
        await Until(() => Count(loaded) >= 2);
        Assert.False(loaded[1].Refresh);

        // Another PC scans an element in and out at its station; this one has its own unsent scan.
        Assert.True(sync.Record(In(A, 1, Now.AddMinutes(-1))));
        api.AddRow(In(B, 2, Now.AddMinutes(-20)));
        api.AddRow(Out(B, 2, Now.AddMinutes(-10)));

        await Until(() => { lock (loaded) return loaded.Any(l => l.Refresh && Today(l).Done.Count == 1 && l.Events.Any(e => e.Barcode.Raw == A)); });
        Assert.Equal(0, api.Count("SetOrderToMachine"));
    }

    [Fact(Timeout = 10000)]
    public async Task A_viewer_also_sees_scans_sent_late()
    {
        var api = new FakeOptiCloud();
        api.AddRow(In(A, 1, Now.AddMinutes(-1)));
        using var sync = Sync(api, StationMode.Viewer);
        var loaded = Watch(sync);
        sync.Start();
        await Until(() => Count(loaded) == 1);

        // Scanned hours ago at a station that was offline, sent now.
        api.AddRow(In(B, 2, Now.AddHours(-3)));
        api.AddRow(Out(B, 2, Now.AddHours(-2)));

        await Until(() => Count(loaded) == 2);
        Assert.Single(Today(loaded[1]).Done);
    }

    [Fact(Timeout = 10000)]
    public async Task Not_set_up_keeps_scans_on_disk_and_calls_nobody()
    {
        var api = new FakeOptiCloud();
        using (var sync = Sync(api, password: null))
        {
            sync.Start();
            Assert.True(sync.Record(In(A, 1, Now)));

            Assert.Equal(CloudState.NotSetUp, sync.Status.State);
            Assert.Equal("Ikke sat op · 1 scanning venter", sync.Status.Text);
        }
        Assert.Empty(api.Requests);

        using var later = Sync(api);
        later.Start();
        await Until(() => api.RowCount == 1);
    }

    [Fact(Timeout = 10000)]
    public async Task A_wrong_password_is_an_error_and_is_tried_again_every_quarter_of_an_hour()
    {
        var api = new FakeOptiCloud();
        // Each wait moves the clock on by what was waited: the client itself holds a wrong password back.
        var mono = new Ticking();
        using var sync = new CloudSync(FakeOptiCloud.Settings(), "forkert", _folder, m => { lock (_log) _log.Add(m); }, () => Now, api, (t, ct) =>
        {
            mono.Add(t);
            return Fast(t, ct);
        }, () => mono.Now);

        sync.Start();
        await Until(() => sync.Status.State == CloudState.Error);
        await Until(() => api.LoginCount("password") > 2);

        Assert.Equal("Fejl: " + OptiCloudException.BadLogin, sync.Status.Text);
        Assert.Single(_log, l => l.Contains(OptiCloudException.BadLogin));
        Assert.DoesNotContain(_log, l => l.Contains("forkert"));
        lock (_waits) Assert.All(_waits, w => Assert.Equal(TimeSpan.FromMinutes(15), w));
    }

    [Fact(Timeout = 10000)]
    public async Task A_user_without_access_is_an_error_and_the_scan_waits_for_it_to_be_fixed()
    {
        var api = new FakeOptiCloud { Override = (_, path, _) => path.Contains("CreateRow") ? new HttpResponseMessage(HttpStatusCode.Forbidden) : null };
        using var sync = Sync(api);
        sync.Start();
        await Until(() => sync.Status.State == CloudState.Online);

        sync.Record(In(A, 1, Now));
        await Until(() => api.Count("CreateRow") > 4 && sync.Status.State == CloudState.Error);

        Assert.Equal("Fejl: " + OptiCloudException.Forbidden + " · 1 scanning venter", sync.Status.Text);
        Assert.Equal((1, 0), (sync.Pending, sync.Status.Failed));
        api.Override = null;
        await Until(() => api.RowCount == 1 && sync.Status.State == CloudState.Online);
    }

    [Fact(Timeout = 10000)]
    public async Task A_refused_scan_is_counted_and_sent_again_after_a_restart()
    {
        var api = new FakeOptiCloud
        {
            Override = (_, path, _) => path.Contains("CreateRow")
                ? FakeOptiCloud.Json(new { errors = new[] { new { title = "Bad", message = "Ugyldig værdi" } } })
                : null,
        };
        using (var sync = Sync(api))
        {
            var statuses = new List<CloudStatus>();
            sync.StatusChanged += (_, s) => { lock (statuses) statuses.Add(s); };
            sync.Start();
            sync.Record(In(A, 1, Now));
            await Until(() => sync.Status.Failed == 1);
            // A refused scan needs a person: red, not "connected".
            await Until(() => sync.Status.State == CloudState.Error);

            Assert.Equal(Outbox.RefusalsBeforeAside, api.Count("CreateRow"));
            Assert.Equal("1 scanning afvist, se log", sync.Status.Text);
            Assert.Equal(0, sync.Pending);
            lock (statuses) Assert.Contains(statuses, s => s.Failed == 1);
        }

        api.Override = null;
        using var again = Sync(api);
        again.Start();
        await Until(() => api.RowCount == 1 && again.Pending == 0);
        Assert.Equal(0, again.Status.Failed);
    }

    [Fact(Timeout = 10000)]
    public async Task Reads_working_while_scans_fail_to_send_is_amber_not_green()
    {
        var api = new FakeOptiCloud { Override = (_, path, _) => path.Contains("CreateRow") ? new HttpResponseMessage(HttpStatusCode.InternalServerError) : null };
        var mono = new Ticking();
        using var sync = Sync(api, monotonic: mono);
        sync.Start();
        await Until(() => sync.Status.State == CloudState.Online);

        // Not sent for two minutes.
        sync.Record(In(A, 1, Now));
        await Until(() => api.Count("CreateRow") > 2);
        Assert.Equal(CloudState.Online, sync.Status.State);
        mono.Add(TimeSpan.FromMinutes(2));
        var polls = api.Count("GetRowsPaged");
        await Until(() => api.Count("GetRowsPaged") > polls + 1);

        Assert.Equal(CloudState.Offline, sync.Status.State);
        Assert.StartsWith("Sender ikke · 1 scanning venter", sync.Status.Text);
        Assert.NotNull(sync.Status.Banner);
        api.Override = null;
        await Until(() => api.RowCount == 1 && sync.Status.State == CloudState.Online);
        Assert.Null(sync.Status.Banner);
    }

    [Fact(Timeout = 10000)]
    public async Task Waking_cuts_a_long_wait_short()
    {
        var api = new FakeOptiCloud();
        var waits = 0;
        // Every wait but the first poll's lasts "forever" unless woken.
        using var sync = new CloudSync(FakeOptiCloud.Settings(StationMode.Viewer), FakeOptiCloud.Password, _folder, _ => { }, () => Now, api,
            (t, ct) => Interlocked.Increment(ref waits) == 1 ? Task.CompletedTask : Task.Delay(Timeout.Infinite, ct));
        api.Down = true;
        sync.Start();
        await Until(() => sync.Status.State == CloudState.Offline && Volatile.Read(ref waits) >= 2);

        api.Down = false;
        sync.Wake();

        await Until(() => sync.Status.State == CloudState.Online);
    }

    [Fact(Timeout = 10000)]
    public async Task How_long_a_scan_waited_is_measured_not_read_off_the_pc_clock()
    {
        var api = new FakeOptiCloud { Override = (_, path, _) => path.Contains("CreateRow") ? new HttpResponseMessage(HttpStatusCode.InternalServerError) : null };
        var mono = new Ticking();
        using var sync = Sync(api, monotonic: mono);
        sync.Start();
        await Until(() => sync.Status.State == CloudState.Online);

        // Its scan time says two hours ago (the PC's clock was set back since): it has just come.
        sync.Record(In(A, 1, Now.AddHours(-2)));
        await Until(() => api.Count("CreateRow") > 2);
        var polls = api.Count("GetRowsPaged");
        await Until(() => api.Count("GetRowsPaged") > polls + 1);
        Assert.Equal(CloudState.Online, sync.Status.State);

        // A minute on by the monotonic clock alone (the PC's clock stands still): now it says so.
        mono.Add(TimeSpan.FromSeconds(61));
        await Until(() => sync.Status.State == CloudState.Offline);
        Assert.StartsWith("Sender ikke", sync.Status.Text);
    }

    [Fact(Timeout = 10000)]
    public async Task Reads_that_work_do_not_cut_short_the_wait_after_a_refusal()
    {
        var api = new FakeOptiCloud
        {
            Override = (_, path, _) => path.Contains("CreateRow")
                ? FakeOptiCloud.Json(new { errors = new[] { new { title = "Bad", message = "Ugyldig værdi" } } })
                : null,
        };
        // Polls wait 5 ms; every other wait (the sender's backoff) lasts until stopped.
        using var sync = new CloudSync(FakeOptiCloud.Settings(), FakeOptiCloud.Password, _folder, _ => { }, () => Now, api,
            (t, ct) => Task.Delay(t == CloudSync.PollInterval ? TimeSpan.FromMilliseconds(5) : Timeout.InfiniteTimeSpan, ct));
        sync.Start();
        await Until(() => sync.Status.State == CloudState.Online);

        sync.Record(In(A, 1, Now));
        await Until(() => api.Count("CreateRow") == 1);
        var polls = api.Count("GetRowsPaged");
        await Until(() => api.Count("GetRowsPaged") > polls + 20);

        Assert.Equal(1, api.Count("CreateRow"));
        Assert.Equal((1, 0), (sync.Pending, sync.Status.Failed));
    }

    [Fact(Timeout = 10000)]
    public async Task A_wrong_password_while_polling_is_not_tried_again_when_the_network_changes()
    {
        var wrong = false;
        var api = new FakeOptiCloud
        {
            Override = (_, path, _) => Volatile.Read(ref wrong) && path.Contains("login")
                ? FakeOptiCloud.Json(new { errors = new[] { new { title = "Login", message = "Invalid credentials" } } })
                : null,
        };
        var loginWaits = 0;
        // The quarter of an hour after a wrong password lasts until stopped, every other wait 5 ms.
        using var sync = new CloudSync(FakeOptiCloud.Settings(StationMode.Viewer), FakeOptiCloud.Password, _folder, _ => { }, () => Now, api, (t, ct) =>
        {
            if (t != Outbox.LoginBackoff) return Task.Delay(5, ct);
            Interlocked.Increment(ref loginWaits);
            return Task.Delay(Timeout.Infinite, ct);
        });
        sync.Start();
        await Until(() => sync.Status.State == CloudState.Online);

        // The password was changed in OptiCloud: the token runs out and logging in again fails.
        Volatile.Write(ref wrong, true);
        api.ExpireToken();
        await Until(() => Volatile.Read(ref loginWaits) == 1);
        var logins = api.Count("login");

        sync.Wake();
        // Nothing to wait for when it works: a short look, which can miss a fault but never invent one.
        await Task.Delay(300);

        Assert.Equal(logins, api.Count("login"));
        Assert.Equal(1, Volatile.Read(ref loginWaits));
        Assert.Equal("Fejl: " + OptiCloudException.BadLogin, sync.Status.Text);
    }

    [Fact(Timeout = 10000)]
    public async Task A_password_changed_in_opticloud_is_tried_once_by_all_the_loops_together()
    {
        var wrong = false;
        var api = new FakeOptiCloud
        {
            Override = (_, path, _) => Volatile.Read(ref wrong) && path.Contains("login")
                ? FakeOptiCloud.Json(new { errors = new[] { new { title = "Login", message = "Invalid credentials" } } })
                : null,
        };
        // Every wait is 5 ms and the clock stands still: each loop comes back as often as it likes.
        using var sync = Sync(api);
        var loaded = Watch(sync);
        sync.Start();
        await Until(() => Count(loaded) > 0 && loaded.Any(l => l.FromCloud));
        sync.SetMachineOrders(new Dictionary<Guid, MachineOrder> { [api.Machines[0].Id] = MachineOrder.From(Code(A), Now), [api.Machines[1].Id] = MachineOrder.From(Code(B), Now) }, fromCloud: true);
        await Until(() => sync.Status.State == CloudState.Online);

        // The password is changed in OptiCloud: the token runs out, and the poll, the sender and
        // both machines' orders all find out.
        var before = api.LoginCount("\"password\"");
        Volatile.Write(ref wrong, true);
        api.ExpireToken();
        sync.Record(In(C, 3, Now));
        await Until(() => sync.Status.State == CloudState.Error);
        await Task.Delay(400);

        Assert.Equal(1, api.LoginCount("\"password\"") - before);
        Assert.StartsWith("Fejl: " + OptiCloudException.BadLogin, sync.Status.Text);
    }

    [Fact(Timeout = 10000)]
    public async Task The_journal_is_pruned_at_each_new_day_while_the_app_runs()
    {
        var api = new FakeOptiCloud();
        var ticks = Now.UtcTicks;
        using var sync = new CloudSync(FakeOptiCloud.Settings(), FakeOptiCloud.Password, _folder, m => { lock (_log) _log.Add(m); },
            () => new DateTimeOffset(Interlocked.Read(ref ticks), TimeSpan.Zero), api, Fast);
        sync.Start();
        await Until(() => sync.Status.State == CloudState.Online && api.Count("GetRowsPaged") > 2);

        // A day the journal no longer keeps, there since the start.
        var journal = Path.Combine(_folder, "journal");
        Directory.CreateDirectory(journal);
        var old = Path.Combine(journal, $"{Now.AddDays(-10):yyyy-MM-dd}.jsonl");
        File.WriteAllText(old, "");
        var polls = api.Count("GetRowsPaged");
        await Until(() => api.Count("GetRowsPaged") > polls + 3);
        Assert.True(File.Exists(old));

        Interlocked.Add(ref ticks, TimeSpan.FromDays(1).Ticks);
        await Until(() => !File.Exists(old));
    }

    [Fact]
    public async Task Plain_http_is_only_for_this_pc()
    {
        var api = new FakeOptiCloud();
        var settings = FakeOptiCloud.Settings() with { ApiBaseUrl = "http://fake.opticloud.test" };

        Assert.Equal(SetupRules.HttpsOnly, await CloudSync.TestConnectionAsync(settings, FakeOptiCloud.Password, handler: api));
        var e = await Assert.ThrowsAsync<OptiCloudException>(() => CloudSync.LoadMachinesAsync(settings, FakeOptiCloud.Password, handler: api));
        Assert.Equal(SetupRules.HttpsOnly, e.Message);
        // The password never left the PC.
        Assert.Empty(api.Requests);

        Assert.Null(await CloudSync.TestConnectionAsync(settings with { ApiBaseUrl = "http://localhost:5099" }, FakeOptiCloud.Password, handler: api));
    }

    [Fact(Timeout = 10000)]
    public async Task Settings_saved_with_plain_http_are_not_connected_with()
    {
        var api = new FakeOptiCloud();
        using var sync = Sync(api, settings: FakeOptiCloud.Settings() with { ApiBaseUrl = "http://fake.opticloud.test" });
        sync.Start();

        await Until(() => sync.Status.State == CloudState.Error);

        // The reason in plain Danish on the screen, and once in the log, however long it runs.
        Assert.Equal($"Fejl: {SetupRules.HttpsOnly}", sync.Status.Text);
        Assert.True(sync.Record(In(A, 1, Now)));
        await Task.Delay(200);
        Assert.StartsWith($"Fejl: {SetupRules.HttpsOnly}", sync.Status.Text);
        lock (_log)
        {
            Assert.Single(_log, l => l.Contains(SetupRules.HttpsOnly));
            Assert.DoesNotContain(_log, l => l.Contains("Exception"));
        }
        // The scan waits on the PC, and nothing was sent anywhere.
        Assert.Equal(1, sync.Status.Pending);
        Assert.Empty(api.Requests);
    }

    [Fact]
    public void Dispose_stops_cleanly()
    {
        var api = new FakeOptiCloud { Down = true };
        var sync = Sync(api);
        sync.Start();

        sync.Dispose();
        sync.Dispose();
    }

    [Fact(Timeout = 10000)]
    public async Task Testing_the_connection_says_null_when_it_works_and_why_when_not()
    {
        var api = new FakeOptiCloud();
        var settings = FakeOptiCloud.Settings() with { AccountId = null };

        Assert.Null(await CloudSync.TestConnectionAsync(settings, FakeOptiCloud.Password, handler: api));
        Assert.Equal(OptiCloudException.BadLogin, await CloudSync.TestConnectionAsync(settings, "forkert", handler: api));
        Assert.Equal(OptiCloudException.Unreachable, await CloudSync.TestConnectionAsync(settings, FakeOptiCloud.Password, handler: new FakeOptiCloud { Down = true }));
        Assert.NotNull(await CloudSync.TestConnectionAsync(settings with { Username = null }, FakeOptiCloud.Password, handler: api));
    }

    [Fact(Timeout = 10000)]
    public async Task Machines_come_sorted_by_name()
    {
        var api = new FakeOptiCloud();

        var machines = await CloudSync.LoadMachinesAsync(FakeOptiCloud.Settings(), FakeOptiCloud.Password, handler: api);

        Assert.Equal(["montagebord 1", "Pakning", "Station 10"], machines.Select(m => m.Name));
    }
}

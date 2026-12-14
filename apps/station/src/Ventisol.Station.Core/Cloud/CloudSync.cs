using System.Net.NetworkInformation;
using Ventisol.Station.Core.Documents;

namespace Ventisol.Station.Core.Cloud;

// Online green; Error red (needs a person); every other amber. Warning: connected, but something
// else is off (an order not sent to a machine, the PC's clock). See CloudHealth.
public enum CloudState { NotSetUp, Connecting, Online, Warning, Offline, Error }

// What the menu shows. Text is Danish, shown as it is. Failed: scans OptiCloud refused, in outbox\failed.
// LastSync: OptiCloud last answered (a read or a scan sent). LastRead: last read without fault.
// Banner: the calm line for the main screen of a scan station whose scans wait, else null.
public sealed record CloudStatus(CloudState State, string Text, int Pending, DateTimeOffset? LastSync, int Failed = 0,
    string? Banner = null, DateTimeOffset? LastRead = null);

// The station's link to OptiCloud, the one object the app talks to.
// Scan mode: every scan goes to the outbox on disk at once and is sent in the background, and to
// a local journal. At start Loaded comes at once from the journal and the outbox, then again
// when OptiCloud has been read, with everything together.
// After that load a Scan mode PC keeps reading OptiCloud like a viewer, so its widgets and report
// follow every station's scans, also those of other PCs (Loaded with Refresh).
// Viewer mode: OptiCloud is read every 5 seconds and Loaded is raised whenever the scans changed
// (and at midnight). A viewer records nothing, but still sends what an earlier Scan mode left.
// Loaded holds the raw scans of the last Window (36 hours), so an element scanned in yesterday
// evening is still in progress; the app replays them (ScanReplay.Replay, today = Midnight(now)).
// Scan mode also keeps each station's machine in OptiPeople on the order in progress there
// (SetMachineOrders, MachineOrders); a viewer never does. When an order is stopped or changed in
// OptiPeople, the machine is not set back: MachineOrderChanged tells the app to end the element.
// Everything retries with backoff and nothing throws to the caller. Events come on any thread
// (StatusChanged also on the one calling Record or Start, Loaded also on the one calling Start);
// Status is safe to read from any thread. One per settings: when the setup changes, dispose this
// one and make a new one.
public sealed class CloudSync : IDisposable
{
    public static readonly TimeSpan PollInterval = TimeSpan.FromSeconds(5);

    // How often the machines' names are read again from OptiPeople (StationNames).
    public static readonly TimeSpan NamesInterval = TimeSpan.FromMinutes(5);

    // How far back scans are read. Longer than a night, so an element in progress at midnight
    // survives a restart; an In older than this with no Out is forgotten.
    public static readonly TimeSpan Window = TimeSpan.FromHours(36);

    // A viewer reads only the last stretch on most polls, and the whole window on every 12th:
    // a station that was offline sends its scans late, with their own (older) scan time.
    const int FullReadEvery = 12;
    static readonly TimeSpan RecentWindow = TimeSpan.FromMinutes(10);

    readonly StationSettings _settings;
    readonly string? _password;
    readonly Action<string> _log;
    readonly Func<DateTimeOffset> _clock;
    // Ages the status judges by, and settle and backoff of the machine orders: monotonic, so a
    // change of the PC's clock can't stall or rush them, or hide an outage. Injected in tests.
    readonly Func<DateTimeOffset> _mono;
    readonly HttpMessageHandler? _handler;
    readonly Func<TimeSpan, CancellationToken, Task> _delay;
    readonly Outbox _outbox;
    readonly string _uploadState;
    readonly ScanJournal? _journal;
    readonly CancellationTokenSource _stop = new();
    readonly Lock _gate = new();
    readonly List<ScanEvent> _recorded = [];
    // Scan mode with OptiCloud set up only: the order each mapped machine should have.
    readonly MachineOrders? _orders;
    Task? _run;
    bool _started, _disposed;
    string _account = "";
    Guid _accountId;
    string? _logged;
    // What CloudHealth judges by, under _gate. The *Mono times are on _mono, the others only shown.
    DateTimeOffset _startedMono;
    DateTimeOffset? _lastRead, _lastSent, _readMono, _sentMono;
    // The oldest scan waiting, and when each scan recorded in this run began to wait.
    Guid? _oldest;
    readonly Dictionary<Guid, DateTimeOffset> _queuedAt = [];
    readonly Lock _oldestGate = new();
    bool _readFailing;
    CloudProblem _readProblem, _writeProblem;
    string _readError = "", _writeError = "";
    string? _fatal;
    OptiCloudClient? _client;
    // The scans table while connected, for reading one order's rows (ReadOrderAsync).
    ScanTable? _table;
    bool _connected;
    TimeSpan? _skewLogged;
    // Cancelled (and replaced) by Wake: ends a retry wait of the reads at once.
    CancellationTokenSource _wake = new();
    // Judges again now and then: an age passing a limit is no event.
    Timer? _tick;
    // The local day the journal was last pruned on. Under _gate.
    DateTimeOffset? _pruned;
    CloudStatus _status;
    // Which machine each station scans to (StationNames.Links) and what the PC that scans it calls it
    // (StationNames.ScanNames), learned from the scans read, under _gate. Cancelling _linked makes the
    // names loop look again at once when something new is learned.
    Dictionary<int, Guid?> _links = [];
    Dictionary<int, string> _scanNames = [];
    CancellationTokenSource _linked = new();

    // monotonic: a test's, else clock (also a test's), else the Stopwatch.
    public CloudSync(StationSettings settings, string? password, string dataFolder, Action<string> log, Func<DateTimeOffset>? clock = null,
        HttpMessageHandler? handler = null, Func<TimeSpan, CancellationToken, Task>? delay = null, Func<DateTimeOffset>? monotonic = null)
    {
        _settings = settings;
        _password = password;
        _log = log;
        _clock = clock ?? (() => DateTimeOffset.Now);
        _mono = monotonic ?? clock ?? Monotonic();
        _handler = handler;
        _delay = delay ?? Task.Delay;
        _outbox = new Outbox(Path.Combine(dataFolder, "outbox"), log);
        _uploadState = Path.Combine(dataFolder, "document-uploads.json");
        // A viewer records nothing, so it has nothing of its own to remember.
        if (settings.Mode == StationMode.Scan) _journal = new ScanJournal(Path.Combine(dataFolder, "journal"), log);
        // A file a power cut left empty is rebuilt from the journal, not given up.
        if (_journal is not null) _outbox.Rebuild = _journal.Find;
        _startedMono = _mono();
        // Held until the screen has been rebuilt from OptiCloud (SetMachineOrders with rebuilt).
        if (settings.Mode == StationMode.Scan && IsSetUp) _orders = new MachineOrders(held: true, verify: MachineOrders.DefaultVerify);
        NoteOldest();
        _status = Make();
        _outbox.PendingChanged += (_, _) =>
        {
            NoteOldest();
            Publish();
        };
        _outbox.Sent += (_, e) => SentOk(e);
        _outbox.SendFailed += (_, x) => WriteFailed(x);
        // The server answered, it just won't take that scan: counted (Failed), so it shows red.
        _outbox.Refused += (_, e) => SentOk(e, sent: false);
    }

    // The documents folder, when its order PDFs are to be put in OptiCloud too (OrderDocumentUpload).
    // In both modes: any PC that sees the folder and is connected helps, and the list sorts out who uploads.
    public OrderDocumentLocator? Documents { get; init; }

    public event EventHandler<CloudStatus>? StatusChanged;
    public event EventHandler<LoadedScans>? Loaded;

    // Scan mode only: a machine's order was stopped or changed in OptiPeople, so the element its
    // station has in progress ends. Comes on any thread.
    public event EventHandler<MachineOrderChange>? MachineOrderChanged;

    // A station's machine is called something else in OptiPeople: the new names, by station number.
    // Read when connected and every NamesInterval after, in both modes. Comes on any thread.
    public event EventHandler<IReadOnlyDictionary<int, string>>? StationsRenamed;

    public CloudStatus Status { get { lock (_gate) return _status; } }

    // The client and account once connected, for others to read OptiCloud with (CloudDocumentSource);
    // null before that and after the connection has ended.
    public (OptiCloudClient Client, Guid AccountId)? Connection
    {
        get { lock (_gate) return _connected && _client is { } c ? (c, _accountId) : null; }
    }

    public int Pending => _outbox.Pending;

    // One order's rows however old (ScanTable.ReadOrderAsync), for a Pakning station's checklist: an
    // order is often assembled days before it is packed. Null when not connected, or when the read
    // failed (logged): the checklist then goes on with what the window and this PC hold.
    public async Task<IReadOnlyList<ScanEvent>?> ReadOrderAsync(int order, CancellationToken ct = default)
    {
        ScanTable? table;
        lock (_gate) table = _connected ? _table : null;
        if (table is null) return null;
        try { return await table.ReadOrderAsync(order, WindowStart(_clock()), ct); }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception x)
        {
            _log($"OptiCloud: ordre {order} kunne ikke læses ({x.Message})");
            return null;
        }
    }

    bool IsSetUp => _settings.IsConnected && !string.IsNullOrEmpty(_password);

    public void Start()
    {
        lock (_gate)
        {
            if (_started || _disposed) return;
            _started = true;
        }

        // Once per start, so a fixed setup sends again what was refused; a scan that did get in
        // is recognised by its ScanId.
        _outbox.RetryFailed();
        lock (_gate)
        {
            // Scans waiting from before count from now: the first tries get their chance first.
            _startedMono = _mono();
            // Under the lock with _disposed, so a Dispose meanwhile can't miss it.
            if (!_disposed) _tick = new Timer(_ => Tick(), null, TimeSpan.FromSeconds(5), TimeSpan.FromSeconds(5));
        }
        Publish();

        if (_journal is not null)
        {
            // Before any network: the screen is back at once, also when OptiCloud can't be reached.
            var now = _clock();
            var since = WindowStart(now);
            PruneJournal(now);
            Raise(Local(since), since);
        }

        lock (_gate)
        {
            if (_disposed) return;
            if (!IsSetUp)
            {
                _log($"OptiCloud: ikke sat op, scanninger gemmes på PC'en ({_outbox.Pending} venter)");
                return;
            }
            // The network back (a cable, the Wi-Fi, the VPN): try at once, not after the backoff.
            // Under the lock with _disposed: the events are static, so a Dispose that came between
            // would have taken off handlers not on yet, and they would hold this object for good.
            NetworkChange.NetworkAvailabilityChanged += OnNetworkAvailability;
            NetworkChange.NetworkAddressChanged += OnNetworkAddress;
            _run = Task.Run(() => RunAsync(_stop.Token));
        }
    }

    void Tick()
    {
        Publish();
        if (_disposed) return;
        // The app runs for weeks: the journal's old days go at each new day, not only at a start.
        try { PruneJournal(_clock()); }
        catch (Exception x) { _log($"OptiCloud: journalen kunne ikke ryddes op: {x.Message}"); }
    }

    // Once per local day (and at the start): days older than the journal keeps go.
    void PruneJournal(DateTimeOffset now)
    {
        if (_journal is null) return;
        var today = Midnight(now);
        lock (_gate)
        {
            if (_pruned == today) return;
            _pruned = today;
        }
        // A scan still waiting keeps its day, so an outbox file a power cut emptied can be rebuilt.
        _journal.Prune(now, _outbox.WaitingIds());
    }

    void OnNetworkAvailability(object? sender, NetworkAvailabilityEventArgs e)
    {
        if (e.IsAvailable) Wake();
    }

    void OnNetworkAddress(object? sender, EventArgs e) => Wake();

    // Cuts the backoffs short: the waiting scans are tried and OptiCloud read at once (not after a
    // wrong password, nor a send OptiCloud answered with an error). Called when the network
    // changes; safe from any thread.
    public void Wake()
    {
        if (_disposed) return;
        _outbox.Nudge();
        CancellationTokenSource old;
        lock (_gate)
        {
            old = _wake;
            _wake = new CancellationTokenSource();
        }
        // Async: the woken loops go on on the thread pool, not on the caller's (the UI) thread.
        _ = old.CancelAsync();
    }

    // The wait after a failed read or login. A wrong password waits its quarter of an hour even
    // when the network changes: tried more often it can get the OptiCloud user locked out.
    Task BackoffAsync(Exception x, int failures, CancellationToken ct) => x is OptiCloudException { IsBadLogin: true }
        ? _delay(Outbox.Wait(x, failures), ct)
        : WaitAsync(Outbox.Wait(x, failures), ct);

    // A retry wait that Wake ends early. Only ct cancelling throws.
    async Task WaitAsync(TimeSpan span, CancellationToken ct)
    {
        CancellationToken woken;
        lock (_gate) woken = _wake.Token;
        using var both = CancellationTokenSource.CreateLinkedTokenSource(ct, woken);
        try { await _delay(span, both.Token); }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { }
    }

    // Scan mode only. On disk before it returns; false (and logged) if it could not be saved.
    public bool Record(ScanEvent e)
    {
        if (_settings.Mode != StationMode.Scan)
        {
            _log("OptiCloud: en skærm i visningstilstand gemmer ikke scanninger");
            return false;
        }
        // Before Add, which tells PendingChanged: the scan's wait counts from now.
        lock (_gate) _queuedAt[e.ScanId] = _mono();
        try { _outbox.Add(e); }
        catch (Exception x) when (x is IOException or UnauthorizedAccessException)
        {
            lock (_gate) _queuedAt.Remove(e.ScanId);
            _log($"OptiCloud: scanningen {e.Barcode.Raw} kunne ikke gemmes: {x.Message}");
            return false;
        }
        // The outbox has it, so it will be sent: a journal that can't be written only costs the quick start.
        try { _journal?.Append(e); }
        catch (Exception x) when (x is IOException or UnauthorizedAccessException) { _log($"OptiCloud: journalen kunne ikke skrives: {x.Message}"); }
        lock (_gate)
        {
            var since = WindowStart(_clock());
            _recorded.RemoveAll(r => r.At < since);
            _recorded.Add(e);
        }
        return true;
    }

    // Per mapped machine, the order it should have now (MachineOrder.None for none), as MachineOrders.DesiredFrom
    // gives it. Call after every scan and every rebuild of the screen; fromCloud when the rebuild was
    // from a Loaded with FromCloud. Nothing is sent before that: a journal alone may miss an element
    // in progress. Sent in the background once it has held for MachineOrders.DefaultSettle.
    // Ignored in Viewer mode or without OptiCloud.
    public void SetMachineOrders(IReadOnlyDictionary<Guid, MachineOrder> desired, bool fromCloud = false)
    {
        if (_orders is null) return;
        _orders.Want(desired, _mono());
        if (fromCloud) _orders.Release();
    }

    async Task RunAsync(CancellationToken ct)
    {
        // Settings saved before the rule: the password is not sent over plain http. Nothing is
        // tried again, so this is said once, in the log and as the status on the screen
        // ("Fejl: API-adressen skal begynde med https://"). Scans stay in the outbox until the
        // address is put right in the setup.
        if (SetupRules.ApiUrlProblem(_settings.ApiBaseUrl) is { } url)
        {
            _log($"OptiCloud: {url}. Der forbindes ikke, scanninger gemmes på PC'en til adressen er rettet i opsætningen");
            lock (_gate) _fatal = url;
            Publish();
            return;
        }
        try
        {
            // On _mono: the wait after a wrong password is the client's, and tests move that clock.
            using var client = new OptiCloudClient(_settings.ApiBaseUrl, _settings.Username!, _password!, _handler) { Clock = _mono };
            lock (_gate) _client = client;
            var table = new ScanTable(client, _log);
            // The sender and the machine orders use the client too: whatever ends this, they are
            // stopped and awaited before it is disposed.
            using var inner = CancellationTokenSource.CreateLinkedTokenSource(ct);
            Task sender = Task.CompletedTask, orders = Task.CompletedTask, uploads = Task.CompletedTask, names = Task.CompletedTask;
            try
            {
                await RetryAsync(() => ConnectAsync(client, table, ct), ct);
                if (Documents?.Folder is not null) uploads = RunUploadsAsync(client, Documents, inner.Token);
                // Always: a station with no machine of its own still learns one, or its name, from the scans.
                names = RunNamesAsync(client, inner.Token);

                // A PC switched from Scan to Viewer may still have scans to send.
                if (_settings.Mode == StationMode.Scan || _outbox.Pending > 0) sender = _outbox.RunAsync(table.AddAsync, inner.Token, _delay);
                if (_settings.Mode == StationMode.Scan)
                {
                    await RetryAsync(() => LoadOnceAsync(table, ct), ct);
                    // After the load, so it acts on the screen as OptiCloud has it (it also waits for Release).
                    if (_orders is not null) orders = RunOrdersAsync(client, inner.Token);
                    // It has just read the whole window, so the first poll waits its turn.
                    await _delay(PollInterval, ct);
                    await PollAsync(table, ct, refresh: true);
                }
                else await PollAsync(table, ct);
            }
            finally
            {
                // None throws: they end quietly when cancelled.
                inner.Cancel();
                lock (_gate) _connected = false;
                await Task.WhenAll(sender, orders, uploads, names);
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
        catch (Exception x)
        {
            // Not expected: everything is retried below. Logged so it is found afterwards.
            _log($"OptiCloud stoppede: {x}");
            lock (_gate) _fatal = x.Message;
            Publish();
        }
    }

    // Its own loop, its own failures: it never stops the scans, and they never stop it.
    async Task RunOrdersAsync(OptiCloudClient client, CancellationToken ct)
    {
        try { await new MachineOrderSync(_orders!, client, _log, _mono, _delay, Changed).RunAsync(ct); }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
        catch (Exception x) { _log($"OptiCloud: maskinernes ordrer stoppede: {x}"); }
    }

    // Its own loop too: the order PDFs going to OptiCloud never hold up the scans.
    async Task RunUploadsAsync(OptiCloudClient client, OrderDocumentLocator documents, CancellationToken ct)
    {
        Guid account;
        lock (_gate) account = _accountId;
        try { await new OrderDocumentUpload(client, documents, account, _log, delay: _delay, statePath: _uploadState).RunAsync(ct); }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
        catch (Exception x) { _log($"OptiCloud: ordredokumenterne stoppede: {x}"); }
    }

    // Its own loop: a failed read keeps the names this PC has, and is tried again next time.
    async Task RunNamesAsync(OptiCloudClient client, CancellationToken ct)
    {
        Guid account;
        lock (_gate) account = _accountId;
        var stations = _settings.Stations;
        string? failed = null;
        while (!ct.IsCancellationRequested)
        {
            // Taken together: a link learned from here on wakes the wait below at once.
            Dictionary<int, Guid?> links;
            Dictionary<int, string> scanNames;
            CancellationTokenSource linked;
            lock (_gate) (links, scanNames, linked) = (_links, _scanNames, _linked);
            try
            {
                var machines = await client.GetMachinesAsync(account, ct);
                var renamed = StationNames.Renamed(StationNames.Linked(stations, links, SetUpHere), machines.Select(m => (m.Id, m.Name)), scanNames);
                failed = null;
                if (renamed.Count > 0)
                {
                    stations = StationNames.Apply(_settings with { Stations = stations }, renamed).Stations;
                    _log($"OptiCloud: stationsnavne fra OptiPeople: {string.Join(", ", renamed.Select(r => $"{r.Key} = {r.Value}"))}");
                    if (!_disposed)
                    {
                        try { StationsRenamed?.Invoke(this, renamed); }
                        catch (Exception x) { _log($"OptiCloud: stationsnavnene kunne ikke bruges: {x.Message}"); }
                    }
                }
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { return; }
            catch (Exception x)
            {
                // Said once, not every five minutes while it lasts.
                if (failed != x.Message) _log($"OptiCloud: maskinernes navne kunne ikke læses, stationerne beholder deres navne ({x.Message})");
                failed = x.Message;
            }
            // Until it is time, or a scan has shown a station's machine.
            using var wait = CancellationTokenSource.CreateLinkedTokenSource(ct, linked.Token);
            try { await _delay(NamesInterval, wait.Token); }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { return; }
            catch (OperationCanceledException) { }
        }
    }

    bool SetUpHere(int station) => StationNames.SetUpHere(_settings, station);

    // A station set up here needs a link only when it has no machine of its own; every other station
    // (all of a viewer's) follows its scans for its machine and its name. Anything new wakes the names loop.
    void Learn(IEnumerable<ScanEvent> events)
    {
        var linkable = _settings.Stations.Where(s => s.MachineId is null || !SetUpHere(s.Number)).Select(s => s.Number).ToHashSet();
        var nameable = _settings.Stations.Where(s => !SetUpHere(s.Number)).Select(s => s.Number).ToHashSet();
        if (linkable.Count == 0 && nameable.Count == 0) return;
        var list = events as IReadOnlyCollection<ScanEvent> ?? [.. events];
        var learned = StationNames.Links(list.Where(e => linkable.Contains(e.StationNo)));
        var named = StationNames.ScanNames(list.Where(e => nameable.Contains(e.StationNo)));
        CancellationTokenSource? wake = null;
        lock (_gate)
        {
            var links = new Dictionary<int, Guid?>(_links);
            foreach (var (n, m) in learned) links[n] = m;
            var names = new Dictionary<int, string>(_scanNames);
            foreach (var (n, name) in named) names[n] = name;
            if (Same(links, _links) && Same(names, _scanNames)) return;
            (_links, _scanNames) = (links, names);
            wake = _linked;
            _linked = new();
        }
        // Not disposed: the names loop may still be linking to it.
        wake.Cancel();
    }

    static bool Same<T>(Dictionary<int, T> a, Dictionary<int, T> b) =>
        a.Count == b.Count && a.All(x => b.TryGetValue(x.Key, out var was) && EqualityComparer<T>.Default.Equals(was, x.Value));

    void Changed(MachineOrderChange change)
    {
        if (_disposed) return;
        // The app's handler failing must not stop the machine orders.
        try { MachineOrderChanged?.Invoke(this, change); }
        catch (Exception x) { _log($"OptiCloud: stop i OptiPeople kunne ikke behandles: {x.Message}"); }
    }

    static Func<DateTimeOffset> Monotonic()
    {
        var start = DateTimeOffset.UtcNow;
        var ticks = System.Diagnostics.Stopwatch.GetTimestamp();
        return () => start + System.Diagnostics.Stopwatch.GetElapsedTime(ticks);
    }

    async Task ConnectAsync(OptiCloudClient client, ScanTable table, CancellationToken ct)
    {
        await client.LoginAsync(ct);
        var (account, name) = await AccountAsync(client, _settings, ct);
        await table.EnsureAsync(account, ct);
        lock (_gate) (_account, _accountId, _connected, _table) = (name, account, true, table);
        _log($"OptiCloud: forbundet til {(name.Length > 0 ? name : account.ToString())}");
        ReadOk();
    }

    async Task LoadOnceAsync(ScanTable table, CancellationToken ct)
    {
        var since = WindowStart(_clock());
        // Scans not sent yet count too. Looked at before reading, so a scan the sender sends
        // meanwhile is in one or the other; the journal and _recorded hold every one recorded.
        var local = Local(since);
        var events = (await table.ReadSinceAsync(since, ct)).Concat(local).ToList();
        ReadOk();
        Raise(events, since, fromCloud: true);
    }

    // What this PC knows without the network.
    List<ScanEvent> Local(DateTimeOffset since)
    {
        var events = _outbox.Peek().ToList();
        if (_journal is not null) events.AddRange(_journal.ReadSince(since));
        lock (_gate) events.AddRange(_recorded);
        return events;
    }

    // refresh: Scan mode. Loaded then also holds this PC's scans not sent yet, and says Refresh.
    async Task PollAsync(ScanTable table, CancellationToken ct, bool refresh = false)
    {
        var cache = new Dictionary<Guid, ScanEvent>();
        HashSet<Guid>? shown = null;
        DateTimeOffset? day = null;
        var polls = 0;
        var failures = 0;

        while (!ct.IsCancellationRequested)
        {
            try
            {
                var now = _clock();
                var start = WindowStart(now);
                var full = polls % FullReadEvery == 0 || cache.Count == 0;
                // The newest scan read, but never after now: one stamped in the future (a PC with
                // a wrong clock) would push the short reads past the scans made since.
                var newest = full ? now : cache.Values.Max(e => e.At);
                var since = full ? start : Max(start, (newest < now ? newest : now) - RecentWindow);
                var events = await table.ReadSinceAsync(since, ct);

                // What was read is the whole truth from since on.
                foreach (var id in cache.Values.Where(e => e.At >= since || e.At < start).Select(e => e.ScanId).ToList()) cache.Remove(id);
                foreach (var e in events) cache[e.ScanId] = e;
                polls++;
                failures = 0;
                ReadOk();
                PruneJournal(now);

                // A new day changes what is done today even when no scan changed.
                var today = Midnight(now);
                if (shown is null || !shown.SetEquals(cache.Keys) || day != today)
                {
                    shown = [.. cache.Keys];
                    day = today;
                    if (refresh) Raise(cache.Values.Concat(Local(start)), start, fromCloud: true, refresh: true);
                    else Raise(cache.Values, start);
                }
                await _delay(PollInterval, ct);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { return; }
            catch (Exception x)
            {
                ReadFailed(x);
                await BackoffAsync(x, failures++, ct);
            }
        }
    }

    // A wrong password waits 15 minutes between tries, anything else the usual backoff.
    async Task RetryAsync(Func<Task> work, CancellationToken ct)
    {
        for (var failures = 0; ; failures++)
        {
            Exception error;
            try
            {
                await work();
                return;
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
            catch (Exception x)
            {
                ReadFailed(x);
                error = x;
            }
            await BackoffAsync(error, failures, ct);
        }
    }

    // Each ScanId once, oldest first, nothing from before since.
    void Raise(IEnumerable<ScanEvent> events, DateTimeOffset since, bool fromCloud = false, bool refresh = false)
    {
        List<ScanEvent> list = [.. events.Where(e => e.At >= since).DistinctBy(e => e.ScanId).OrderBy(e => e.At).ThenBy(ScanReplay.TieRank)];
        Learn(list);
        if (!_disposed) Loaded?.Invoke(this, new LoadedScans(list, since, fromCloud, refresh));
    }

    // OptiCloud was read (or logged in to). When reads come back after failing, scans waiting are
    // tried now: the network is back, the sender may still be in its backoff. Not on every poll,
    // which would make every wait of the sender a 5 second one.
    void ReadOk()
    {
        bool back;
        lock (_gate)
        {
            back = _readFailing;
            _lastRead = _clock();
            _readMono = _mono();
            _readFailing = false;
            _readProblem = CloudProblem.None;
            _logged = null;
        }
        if (back && _outbox.Pending > 0) _outbox.Nudge();
        Publish();
    }

    // A scan got in (or, sent false, was given up on: the server answered all the same).
    void SentOk(ScanEvent e, bool sent = true)
    {
        lock (_gate)
        {
            _queuedAt.Remove(e.ScanId);
            if (sent)
            {
                _lastSent = _clock();
                _sentMono = _mono();
            }
            _writeProblem = CloudProblem.None;
            _logged = null;
        }
        Publish();
    }

    void ReadFailed(Exception x)
    {
        var o = x as OptiCloudException;
        // A read OptiCloud refuses (404, bad request) won't pass by itself.
        var problem = o is null || o.IsRejected ? CloudProblem.Unexpected : o.IsAuth ? CloudProblem.Auth : CloudProblem.Network;
        var message = o?.Message ?? x.Message;
        lock (_gate)
        {
            _readFailing = true;
            _readProblem = problem;
            _readError = message;
        }
        Note(message);
    }

    // A refusal is tried again a few times before it is given up (Refused): no alarm before that.
    void WriteFailed(OptiCloudException x)
    {
        lock (_gate)
        {
            _writeProblem = x.IsAuth ? CloudProblem.Auth : CloudProblem.Network;
            _writeError = x.Message;
        }
        Note(x.Message);
    }

    // The same failure on every retry is logged once, until it works again.
    void Note(string message)
    {
        bool fresh;
        lock (_gate)
        {
            fresh = message != _logged;
            _logged = message;
        }
        if (fresh) _log($"OptiCloud: {message}");
        Publish();
    }

    void Publish()
    {
        CloudStatus? changed = null;
        TimeSpan? skew;
        lock (_gate)
        {
            skew = _client?.ClockSkew;
            var status = Make();
            if (status != _status) changed = _status = status;
        }
        NoteClock(skew);
        if (changed is not null && !_disposed) StatusChanged?.Invoke(this, changed);
    }

    // A PC clock off OptiCloud's is logged once, and again when it changed by a minute or more.
    void NoteClock(TimeSpan? skew)
    {
        if (skew is not { } d || CloudHealth.ClockText(d) is not { } text) return;
        lock (_gate)
        {
            if (_skewLogged is { } was && (was - d).Duration() < TimeSpan.FromMinutes(1)) return;
            _skewLogged = d;
        }
        _log($"OptiCloud: {text} (PC'en {d.TotalSeconds:+0;-0} s i forhold til OptiCloud)");
    }

    // Under _gate.
    CloudStatus Make()
    {
        var now = _mono();
        // A scan from before the start (or not recorded here) waits from the start.
        DateTimeOffset? waitingSince = _outbox.Pending > 0 && _oldest is { } id ? _queuedAt.GetValueOrDefault(id, _startedMono) : null;
        return CloudHealth.Evaluate(new CloudFacts(
            _settings.Mode, IsSetUp, _account,
            Pending: _outbox.Pending,
            OldestWaited: now - waitingSince,
            SinceContact: now - (Latest(_readMono, _sentMono) ?? _startedMono),
            SinceSent: now - _sentMono,
            Refused: _outbox.Failed,
            LastRead: _lastRead,
            LastSent: _lastSent,
            ReadFailing: _readFailing,
            ReadProblem: _readProblem,
            ReadError: _readError,
            WriteProblem: _writeProblem,
            WriteError: _writeError,
            Fatal: _fatal,
            OrdersFailingFor: _orders?.FailingFor(now),
            ClockSkew: _client?.ClockSkew));
    }

    // Which scan is the oldest waiting, as the outbox has it now. Read and set under one lock, so
    // two threads can't leave the older answer last.
    void NoteOldest()
    {
        lock (_oldestGate)
        {
            var oldest = _outbox.Oldest()?.ScanId;
            lock (_gate) _oldest = oldest;
        }
    }

    static DateTimeOffset? Latest(DateTimeOffset? a, DateTimeOffset? b) => a is null ? b : b is null ? a : a > b ? a : b;

    // The start of the scans read: Window back from now.
    public static DateTimeOffset WindowStart(DateTimeOffset now) => now - Window;

    static DateTimeOffset Max(DateTimeOffset a, DateTimeOffset b) => a > b ? a : b;

    // Local midnight of the day now falls on.
    public static DateTimeOffset Midnight(DateTimeOffset now)
    {
        var local = TimeZoneInfo.ConvertTime(now, TimeZoneInfo.Local);
        return new DateTimeOffset(local.Date, TimeZoneInfo.Local.GetUtcOffset(local.Date));
    }

    // The account in the settings, else the user's own. The name is only known for the user's own.
    static async Task<(Guid Id, string Name)> AccountAsync(OptiCloudClient client, StationSettings s, CancellationToken ct)
    {
        CloudUser? user = null;
        try { user = await client.GetCurrentUserAsync(ct); }
        // A user that may not read itself can still write to the account set up for it.
        catch (OptiCloudException x) when (s.AccountId is not null && (x.IsRejected || x.Status == 403)) { }
        var id = s.AccountId ?? user!.AccountId;
        return (id, user is not null && user.AccountId == id ? user.AccountName : "");
    }

    // For the setup screen. Null when it works: logs in, finds the account, reads its machines.
    // Otherwise the Danish reason.
    public static async Task<string?> TestConnectionAsync(StationSettings settings, string password, CancellationToken ct = default, HttpMessageHandler? handler = null)
    {
        if (SetupRules.ApiUrlProblem(settings.ApiBaseUrl) is { } url) return url;
        if (string.IsNullOrWhiteSpace(settings.Username) || string.IsNullOrEmpty(password)) return "Skriv brugernavn og adgangskode";
        try
        {
            using var client = new OptiCloudClient(settings.ApiBaseUrl, settings.Username.Trim(), password, handler);
            var (account, _) = await AccountAsync(client, settings, ct);
            await client.GetMachinesAsync(account, ct);
            return null;
        }
        catch (OptiCloudException x) { return x.Message; }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception x) { return $"Uventet fejl: {x.Message}"; }
    }

    // The account's machines, by name. Throws OptiCloudException with the Danish reason.
    public static async Task<IReadOnlyList<(Guid Id, string Name)>> LoadMachinesAsync(StationSettings settings, string password, CancellationToken ct = default, HttpMessageHandler? handler = null)
    {
        if (SetupRules.ApiUrlProblem(settings.ApiBaseUrl) is { } url) throw new OptiCloudException(url);
        if (string.IsNullOrWhiteSpace(settings.Username) || string.IsNullOrEmpty(password)) throw new OptiCloudException("Skriv brugernavn og adgangskode");
        using var client = new OptiCloudClient(settings.ApiBaseUrl, settings.Username.Trim(), password, handler);
        var (account, _) = await AccountAsync(client, settings, ct);
        var machines = await client.GetMachinesAsync(account, ct);
        return [.. machines.OrderBy(m => m.Name, StringComparer.CurrentCultureIgnoreCase).Select(m => (m.Id, m.Name))];
    }

    public void Dispose()
    {
        Task? run;
        lock (_gate)
        {
            if (_disposed) return;
            _disposed = true;
            run = _run;
        }
        NetworkChange.NetworkAvailabilityChanged -= OnNetworkAvailability;
        NetworkChange.NetworkAddressChanged -= OnNetworkAddress;
        Timer? tick;
        lock (_gate) tick = _tick;
        tick?.Dispose();
        _stop.Cancel();
        try { run?.Wait(TimeSpan.FromSeconds(3)); }
        catch (AggregateException) { }
    }
}

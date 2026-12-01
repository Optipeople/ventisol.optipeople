using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Threading;

namespace OptipeopleKmw
{
    /// <summary>Opens a connection to the PLC (UaClient in production, a fake reader in tests). Throws when it fails.</summary>
    delegate INodeReader ReaderFactory(string endpointUrl, int timeoutMs);

    /// <summary>
    /// The collector's poll loop: connect, poll every PollMs, turn snapshots into events, store them. Reconnects with
    /// a back-off of 5, 10, 20, 40, 60, 60 ... s and writes a `collector` event when the connection is lost / back,
    /// so gaps in the data are explainable. The connection counts as back (event, back-off reset to 5 s) only after
    /// the first successful poll: a connect that succeeds but whose reads fail keeps backing off.
    /// READ ONLY toward the PLC: the only call on the reader is Read.
    /// </summary>
    sealed class CollectorLoop
    {
        readonly CollectorConfig _cfg;
        readonly ReaderFactory _factory;
        Store _store;
        Tracker _tracker;
        INodeReader _reader;
        int _backoff = 5;
        DateTime _nextConnect = DateTime.MinValue;
        bool _everConnected, _lostReported, _connectPending;
        DateTime _lastLists = DateTime.MinValue, _lastBuffer = DateTime.MinValue, _lastPrune = DateTime.MinValue;
        int _pollErrors;
        public long Polls;

        /// <summary>Seconds the next failed connection waits before the attempt after it (tests read it).</summary>
        internal int Backoff { get { return _backoff; } }
        internal DateTime NextConnect { get { return _nextConnect; } }

        public CollectorLoop(CollectorConfig cfg, ReaderFactory factory)
        {
            _cfg = cfg;
            _factory = factory;
        }

        /// <summary>Runs until 'stop' is set (or one poll with once). Returns 0 = ok, 3 = once without a connection.</summary>
        public int Run(WaitHandle stop, bool once, string mode)
        {
            TrackerState st = Open();
            Log.Write("Collector started (" + mode + "), endpoint " + _cfg.EndpointUrl + ", data folder " + _cfg.DataDir +
                      ", poll " + _cfg.PollMs + " ms (buffer " + _cfg.BufferPollMs + " ms), " + st.Parts.Count + " known part(s), last seq " + _store.Seq);
            Emit(Collector(DateTime.Now, "start (" + mode + ")"));

            int rc = 0;
            try
            {
                while (true)
                {
                    DateTime started = DateTime.Now;
                    bool polled = Step(started);
                    if (once)
                    {
                        if (!polled) rc = 3;
                        break;
                    }
                    if (started.Date != _lastPrune)
                    {
                        try { _store.Prune(started, _cfg.RetentionDays); } catch (Exception ex) { Log.Write("Retention failed: " + ex.Message); }
                        _lastPrune = started.Date;
                    }
                    int wait = _cfg.PollMs - (int)(DateTime.Now - started).TotalMilliseconds;
                    if (_reader == null)
                    {
                        // Not connected: sleep until the next connect attempt (still waking for stop).
                        int untilConnect = (int)(_nextConnect - DateTime.Now).TotalMilliseconds;
                        if (untilConnect > wait) wait = untilConnect;
                    }
                    if (stop.WaitOne(Math.Max(10, wait))) break;
                }
            }
            finally
            {
                CloseReader();
                try
                {
                    Emit(Collector(DateTime.Now, "stop"));
                    _store.Save(_tracker.State, DateTime.Now);
                }
                catch (Exception ex) { Log.Write("Could not write the stop event: " + ex.Message); }
                Log.Write("Collector stopped after " + Polls + " poll(s), last seq " + _store.Seq);
            }
            return rc;
        }

        /// <summary>Store and tracker from the data folder (Run does this first; tests call it before Step).</summary>
        internal TrackerState Open()
        {
            Directory.CreateDirectory(_cfg.EventsDir);
            _store = new Store(_cfg.EventsDir, _cfg.PartsFile, _cfg.StateFile);
            TrackerState st = _store.Load();
            var opt = new TrackerOptions { GoneAfterPolls = _cfg.GoneAfterPolls, FillMinSeconds = _cfg.FillMinSeconds };
            _tracker = new Tracker(opt, st);
            return st;
        }

        /// <summary>One round: connect when due, then poll. True when a poll was processed.</summary>
        internal bool Step(DateTime now)
        {
            if (_reader == null)
            {
                if (now < _nextConnect) return false;
                try
                {
                    _reader = _factory(_cfg.EndpointUrl, _cfg.ConnectTimeoutMs);
                    _lastBuffer = DateTime.MinValue;   // after (re)connecting, read everything at once
                    _lastLists = DateTime.MinValue;
                    Log.Write("Connected to " + _cfg.EndpointUrl);
                    _connectPending = true;   // "connected" / "connection back" after the first good poll
                }
                catch (Exception ex)
                {
                    ConnectionFailed(now, "connect failed: " + ex.Message);
                    return false;
                }
            }

            try
            {
                var reader = new SnapshotReader(_reader, _cfg.BatchSize);
                bool lists = _lastLists == DateTime.MinValue || (now - _lastLists).TotalSeconds >= _cfg.ListSeconds;
                // 50 ms slack so a 5000 ms period does not slip to every 6th poll by timer jitter.
                bool buffer = _lastBuffer == DateTime.MinValue || (now - _lastBuffer).TotalMilliseconds >= _cfg.BufferPollMs - 50;
                Snapshot s = reader.Poll(_tracker, now, buffer, lists);
                if (lists) _lastLists = now;
                if (buffer) _lastBuffer = now;
                foreach (string m in reader.Messages) Log.Write(m);
                List<Ev> events = _tracker.Process(s);
                foreach (string m in _tracker.Messages) Log.Write(m);
                if (_connectPending)
                {
                    if (_lostReported) Emit(Collector(now, "connection back"));
                    else if (!_everConnected) Emit(Collector(now, "connected"));
                    _everConnected = true;
                    _lostReported = false;
                    _connectPending = false;
                    _backoff = 5;
                }
                Emit(events);
                if (_tracker.Dirty)
                {
                    _store.Save(_tracker.State, now);
                    _tracker.Dirty = false;
                }
                Polls++;
                _pollErrors = 0;
                return true;
            }
            catch (ReadFailedException ex)
            {
                _connectPending = false;
                CloseReader();
                ConnectionFailed(now, "read failed: " + ex.Message);
                return false;
            }
            catch (Exception ex)
            {
                // A bug or a full disk must not end the service; log sparingly and try again next poll.
                if (_pollErrors++ < 5 || _pollErrors % 600 == 0) Log.Write("Poll failed: " + ex);
                return false;
            }
        }

        void ConnectionFailed(DateTime now, string why)
        {
            if (!_lostReported)
            {
                Log.Write("PLC connection lost (" + why + "); retrying in " + _backoff + " s");
                Emit(Collector(now, "connection lost: " + why));
                _lostReported = true;
            }
            _nextConnect = now.AddSeconds(_backoff);
            _backoff = Math.Min(60, _backoff * 2);
        }

        void CloseReader()
        {
            if (_reader == null) return;
            try { _reader.Dispose(); } catch (Exception) { }
            _reader = null;
        }

        static List<Ev> Collector(DateTime t, string msg)
        {
            var l = new List<Ev>();
            l.Add(new Ev(t, Ev.Collector).Set("msg", msg));
            return l;
        }

        void Emit(List<Ev> events)
        {
            if (events.Count == 0) return;
            _store.Append(events, DateTime.Now);
            _tracker.State.Seq = _store.Seq;
        }
    }

    /// <summary>Process-level wrapper shared by console and service: config, log, single instance, priority.</summary>
    static class CollectorHost
    {
        /// <summary>Why the last Run could not start (config, data folder), or null. Log.Write may not work then.</summary>
        public static string StartError;

        public static int Run(WaitHandle stop, bool once, string mode, ReaderFactory factory)
        {
            CollectorConfig cfg;
            try
            {
                cfg = CollectorConfig.Load();
                Directory.CreateDirectory(cfg.DataDir);
                Directory.CreateDirectory(cfg.EventsDir);
                Log.Init(cfg.LogFile);
            }
            catch (Exception ex)
            {
                StartError = "Cannot start: " + ex.Message;
                try { Console.Error.WriteLine(StartError); } catch (Exception) { }
                return 1;
            }

            // Only one collector may write to the data folder.
            Mutex single;
            try
            {
                bool created;
                single = new Mutex(true, @"Global\OptipeopleKmwCollector", out created);
                if (!created)
                {
                    single.Dispose();
                    Log.Write("Another KMW collector is already running - exiting.");
                    return 2;
                }
            }
            catch (Exception)
            {
                Log.Write("Another KMW collector is already running (different account) - exiting.");
                return 2;
            }

            try
            {
                // Lowest scheduling priority: WinCC and the HMI always go first.
                try { Process.GetCurrentProcess().PriorityClass = ProcessPriorityClass.Idle; } catch (Exception) { }
                try { Thread.CurrentThread.Priority = ThreadPriority.Lowest; } catch (Exception) { }
                int rc = new CollectorLoop(cfg, factory).Run(stop, once, mode);
                Process me = Process.GetCurrentProcess();
                Log.Write("CPU used " + me.TotalProcessorTime.TotalSeconds.ToString("0.0", CultureInfo.InvariantCulture) +
                          " s, peak memory " + (me.PeakWorkingSet64 / (1024 * 1024)) + " MB");
                return rc;
            }
            catch (Exception ex)
            {
                Log.Write("Fatal: " + ex);
                return 1;
            }
            finally
            {
                try { single.ReleaseMutex(); } catch (Exception) { }
                single.Dispose();
            }
        }
    }
}

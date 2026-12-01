using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

namespace OptipeopleKmw.Sender
{
    /// <summary>
    /// Everything prepared but not yet confirmed by OptiCloud, kept on disk (outbox.jsonl) so nothing is lost
    /// or sent twice across restarts.
    ///
    /// Each prepare step appends its units followed by a commit line {"commit":C,"seq":S} in one write, and only
    /// then saves state.json with the same C. On load, units of a commit later than state.json's are dropped
    /// (state.json was not saved, so the same events are prepared again) and a half-written tail is dropped.
    /// sent.json holds the last confirmed seq per channel; a unit at or below it is never sent again.
    /// </summary>
    sealed class Outbox
    {
        readonly SenderConfig _cfg;
        public readonly List<Unit> Iot = new List<Unit>();
        public readonly List<Unit> Rows = new List<Unit>();
        /// <summary>Highest pending seq per row key: an older row of the same key is superseded (rows are always complete).</summary>
        readonly Dictionary<string, long> _latestRow = new Dictionary<string, long>(StringComparer.Ordinal);
        public long SentIot, SentRow;
        public long Commit, Seq;
        public int Dropped;
        /// <summary>
        /// sent.json is behind the in-memory SentIot/SentRow (its last write failed). The engine sends nothing more until
        /// FlushSent succeeds, so a crash meanwhile repeats at most the one message/row whose confirmation was not saved.
        /// </summary>
        public bool SentDirty;
        public string SentError;

        public Outbox(SenderConfig cfg) { _cfg = cfg; }

        public int Pending { get { return Iot.Count + Rows.Count; } }

        /// <summary>
        /// Loads sent.json and outbox.jsonl, keeping only units of commits up to stateCommit. minSentIot/minSentRow are the
        /// confirmations a running engine already has in memory (sent.json may be behind them after a failed write).
        /// A file that cannot be read right now throws IOException (try again later); unusable content throws CorruptStateException.
        /// </summary>
        public void Load(long stateCommit, long minSentIot, long minSentRow)
        {
            var js = new JavaScriptSerializer();
            js.MaxJsonLength = int.MaxValue;
            if (File.Exists(_cfg.SentFile))
            {
                string text = File.ReadAllText(_cfg.SentFile, Io.Utf8);
                try
                {
                    var d = js.Deserialize<Dictionary<string, object>>(text);
                    if (d == null) throw new InvalidDataException("empty");
                    SentIot = Json.GetLong(d, "iot", 0);
                    SentRow = Json.GetLong(d, "row", 0);
                }
                catch (Exception ex) { throw new CorruptStateException("sent.json", ex.Message + "; not sending, to avoid sending twice"); }
            }
            if (minSentIot > SentIot || minSentRow > SentRow)
            {
                SentIot = Math.Max(SentIot, minSentIot);
                SentRow = Math.Max(SentRow, minSentRow);
                SentDirty = true;
            }
            Commit = stateCommit;
            if (!File.Exists(_cfg.OutboxFile)) return;

            var batch = new List<Unit>();
            bool rewrite = false;
            int lines = 0;
            foreach (string line in File.ReadLines(_cfg.OutboxFile, Io.Utf8))
            {
                if (line.Length < 2) continue;
                Dictionary<string, object> d;
                try { d = js.Deserialize<Dictionary<string, object>>(line); }
                catch (Exception) { rewrite = true; continue; } // a half-written last line
                lines++;
                if (d.ContainsKey("commit"))
                {
                    long c = Json.GetLong(d, "commit", 0);
                    if (c <= stateCommit)
                    {
                        foreach (Unit u in batch) Keep(u);
                        Seq = Math.Max(Seq, Json.GetLong(d, "seq", 0));
                    }
                    else { Dropped += batch.Count; rewrite = true; }
                    batch.Clear();
                }
                else batch.Add(Unit.FromDict(d));
            }
            if (batch.Count > 0) { Dropped += batch.Count; rewrite = true; } // lines without their commit
            if (rewrite || lines > 2 * Pending + 2000) Compact();
        }

        public void Keep(Unit u)
        {
            if (u.Ch == Unit.Iot) { if (u.Seq > SentIot) Iot.Add(u); }
            else if (u.Ch == Unit.Row)
            {
                if (u.Seq <= SentRow) return;
                Rows.Add(u);
                _latestRow[u.RowKey] = u.Seq;
            }
        }

        public void KeepAll(List<Unit> units) { foreach (Unit u in units) Keep(u); }

        /// <summary>Writes one prepared batch and its commit line in a single write. The caller keeps the units after state.json is saved.</summary>
        public void Append(List<Unit> units, long commit, long seq)
        {
            var sb = new StringBuilder(units.Count * 300 + 80);
            foreach (Unit u in units) sb.Append(u.ToLine()).Append('\n');
            sb.Append(CommitLine(commit, seq)).Append('\n');
            byte[] bytes = Io.Utf8.GetBytes(sb.ToString());
            using (var fs = new FileStream(_cfg.OutboxFile, FileMode.Append, FileAccess.Write, FileShare.Read))
            {
                fs.Write(bytes, 0, bytes.Length);
                fs.Flush(true);
            }
            Commit = commit;
            Seq = seq;
        }

        static string CommitLine(long commit, long seq)
        {
            return "{\"commit\":" + commit.ToString(CultureInfo.InvariantCulture) + ",\"seq\":" + seq.ToString(CultureInfo.InvariantCulture) + "}";
        }

        /// <summary>Records a confirmation in memory and saves sent.json. Never throws: a failed save leaves SentDirty set.</summary>
        public void MarkSent(string ch, long seq)
        {
            if (ch == Unit.Iot) SentIot = seq; else SentRow = seq;
            SentDirty = true;
            FlushSent();
        }

        /// <summary>Saves sent.json when it is behind memory. False (with SentError) when the write failed.</summary>
        public bool FlushSent()
        {
            if (!SentDirty) return true;
            try
            {
                Io.WriteAtomic(_cfg.SentFile, "{\"iot\":" + SentIot.ToString(CultureInfo.InvariantCulture) +
                                              ",\"row\":" + SentRow.ToString(CultureInfo.InvariantCulture) + "}");
                SentDirty = false;
                SentError = null;
                return true;
            }
            catch (Exception ex)
            {
                SentError = ex.Message;
                return false;
            }
        }

        /// <summary>True when a later row with the same key is waiting, so this one need not be sent.</summary>
        public bool Superseded(Unit u)
        {
            long latest;
            return u.Ch == Unit.Row && _latestRow.TryGetValue(u.RowKey, out latest) && latest > u.Seq;
        }

        /// <summary>Removes the first row (sent, superseded or set aside) and records it as done.</summary>
        public void RowDone()
        {
            Unit u = Rows[0];
            Rows.RemoveAt(0);
            long latest;
            if (_latestRow.TryGetValue(u.RowKey, out latest) && latest == u.Seq) _latestRow.Remove(u.RowKey);
            MarkSent(Unit.Row, u.Seq);
        }

        /// <summary>Rewrites the outbox with only what is still waiting (the sender's own file).</summary>
        public void Compact()
        {
            var all = new List<Unit>(Pending);
            all.AddRange(Iot);
            all.AddRange(Rows);
            all.Sort(delegate(Unit a, Unit b) { return a.Seq.CompareTo(b.Seq); });
            var sb = new StringBuilder(all.Count * 300 + 80);
            foreach (Unit u in all) sb.Append(u.ToLine()).Append('\n');
            sb.Append(CommitLine(Commit, Seq)).Append('\n');
            Io.WriteAtomic(_cfg.OutboxFile, sb.ToString());
        }

        public void CompactIfLarge()
        {
            try
            {
                var fi = new FileInfo(_cfg.OutboxFile);
                if (fi.Exists && fi.Length > 2 * 1024 * 1024 && (long)Pending * 600 < fi.Length) Compact();
            }
            catch (Exception ex) { Log.Write("Outbox clean-up failed (harmless): " + ex.Message); }
        }
    }

    /// <summary>Builds the IoT Hub message bodies (same envelope as the Schirmer gateway).</summary>
    static class Envelope
    {
        /// <summary>How many of the waiting entries go into the next message: same type, in order, up to max.</summary>
        public static int GroupSize(List<Unit> pending, int max)
        {
            if (pending.Count == 0) return 0;
            int n = 1;
            while (n < pending.Count && n < max && pending[n].Type == pending[0].Type) n++;
            return n;
        }

        public static string Build(string deviceId, List<Unit> pending, int count, DateTime nowUtc)
        {
            var sb = new StringBuilder(120 + count * 110);
            sb.Append("{\"time\":").Append(Json.Str(Times.Iso(nowUtc)));
            sb.Append(",\"inputType\":").Append(Json.Str(pending[0].Type));
            sb.Append(",\"functions\":[");
            for (int i = 0; i < count; i++)
            {
                Unit u = pending[i];
                if (i > 0) sb.Append(',');
                sb.Append("{\"deviceId\":").Append(Json.Str(deviceId));
                sb.Append(",\"name\":").Append(Json.Str(u.Name));
                sb.Append(",\"value\":").Append(Json.Str(u.Value));
                sb.Append(",\"time\":").Append(Json.Str(Times.Iso(u.TimeUtc)));
                sb.Append('}');
            }
            sb.Append("]}");
            return sb.ToString();
        }

        public static string Heartbeat(string deviceId, DateTime nowUtc)
        {
            string t = Json.Str(Times.Iso(nowUtc));
            return "{\"time\":" + t + ",\"inputType\":\"Heartbeat\",\"functions\":[{\"deviceId\":" + Json.Str(deviceId) +
                   ",\"name\":\"\",\"value\":\"0\",\"time\":" + t + "}]}";
        }
    }
}

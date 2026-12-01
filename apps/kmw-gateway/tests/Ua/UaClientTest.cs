using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Text;
using System.Threading;
using OptipeopleKmw;
using OptipeopleKmw.Ua;

// Tests for the read-only OPC UA client. Run against the fake PLC only (tools/fake-plc), never a real PLC.
//
//   UaClientTest.exe selftest
//   UaClientTest.exe full  <endpoint> <csv>                       read all CSV nodes once, compare with value_1
//   UaClientTest.exe soak  <endpoint> <csv> <seconds> [lifetimeMs] read ~300 nodes every second, verify, idle 40 s
//                                                                 in the middle (keep-alive), count renewals
//   UaClientTest.exe timeout <endpoint> <csv>                     a request times out: read fails, session closed politely
//   UaClientTest.exe drop  <endpoint> <csv> <seconds>             read until the server goes away, then reconnect
//                                                                 within <seconds>
// Exit code 0 = pass.
static class UaClientTest
{
    static int _fail;

    static int Main(string[] args)
    {
        Console.OutputEncoding = Encoding.UTF8;
        if (args.Length == 0) { Console.Error.WriteLine("usage: see source"); return 2; }
        try
        {
            switch (args[0])
            {
                case "selftest": SelfTest(); break;
                case "full": Full(args[1], LoadCsv(args[2])); break;
                case "soak": Soak(args[1], LoadCsv(args[2]), int.Parse(args[3]), args.Length > 4 ? uint.Parse(args[4]) : 3600000u); break;
                case "drop": Drop(args[1], LoadCsv(args[2]), int.Parse(args[3])); break;
                case "timeout": Timeout(args[1], LoadCsv(args[2])); break;
                default: Console.Error.WriteLine("unknown mode " + args[0]); return 2;
            }
        }
        catch (Exception e)
        {
            Console.WriteLine("FAIL (exception): " + e);
            return 1;
        }
        Console.WriteLine(_fail == 0 ? "PASS " + args[0] : "FAIL " + args[0] + ": " + _fail + " check(s) failed");
        return _fail == 0 ? 0 : 1;
    }

    static void Check(bool ok, string what)
    {
        if (!ok)
        {
            _fail++;
            Console.WriteLine("  check failed: " + what);
        }
    }

    // ---------------- CSV ----------------

    sealed class CsvNode
    {
        public string Path, NodeId, Type, Value1;
    }

    static List<CsvNode> LoadCsv(string path)
    {
        List<CsvNode> r = new List<CsvNode>();
        string[] lines = File.ReadAllLines(path, Encoding.UTF8);
        for (int i = 1; i < lines.Length; i++)
        {
            List<string> f = SplitCsv(lines[i]);
            if (f.Count < 4 || !f[1].StartsWith("ns=3;s=", StringComparison.Ordinal)) continue;
            CsvNode n = new CsvNode();
            n.Path = f[0]; n.NodeId = f[1]; n.Type = f[2]; n.Value1 = f[3];
            r.Add(n);
        }
        return r;
    }

    static List<string> SplitCsv(string line)
    {
        List<string> r = new List<string>();
        StringBuilder cur = new StringBuilder();
        bool q = false;
        for (int i = 0; i < line.Length; i++)
        {
            char c = line[i];
            if (q)
            {
                if (c == '"')
                {
                    if (i + 1 < line.Length && line[i + 1] == '"') { cur.Append('"'); i++; }
                    else q = false;
                }
                else cur.Append(c);
            }
            else if (c == '"') q = true;
            else if (c == ';') { r.Add(cur.ToString()); cur.Length = 0; }
            else cur.Append(c);
        }
        r.Add(cur.ToString());
        return r;
    }

    // The value the client should return for a CSV row (as the S7-1500 maps Siemens types to OPC UA built-ins).
    static object Expected(CsvNode n)
    {
        string v = n.Value1;
        CultureInfo ci = CultureInfo.InvariantCulture;
        switch (n.Type)
        {
            case "Boolean": return v == "True";
            case "SByte": return sbyte.Parse(v, ci);
            case "Byte": case "BYTE": return byte.Parse(v, ci);
            case "Int16": return short.Parse(v, ci);
            case "UInt16": case "WORD": case "DATE": return ushort.Parse(v, ci);
            case "UInt32": case "DWORD": case "TOD": return uint.Parse(v, ci);
            case "TIME": return int.Parse(v, ci);
            case "Double": return double.Parse(v, ci);
            case "STRING": return v.Length >= 2 && v[0] == '\'' && v[v.Length - 1] == '\'' ? v.Substring(1, v.Length - 2) : v;
            case "DT":
                {
                    string[] p = v.Trim('[', ']').Split(',');
                    byte[] b = new byte[p.Length];
                    for (int i = 0; i < p.Length; i++) b[i] = byte.Parse(p[i].Trim(), ci);
                    return b;
                }
            default: return null;
        }
    }

    static bool Same(object expected, object actual)
    {
        if (expected == null || actual == null) return expected == actual;
        if (expected.GetType() != actual.GetType()) return false;
        byte[] eb = expected as byte[];
        if (eb != null)
        {
            byte[] ab = (byte[])actual;
            if (eb.Length != ab.Length) return false;
            for (int i = 0; i < eb.Length; i++) if (eb[i] != ab[i]) return false;
            return true;
        }
        return expected.Equals(actual);
    }

    static string Show(object v)
    {
        if (v == null) return "null";
        byte[] b = v as byte[];
        if (b != null) return "byte[" + b.Length + "]";
        return v.GetType().Name + " " + Convert.ToString(v, CultureInfo.InvariantCulture);
    }

    static int Verify(List<CsvNode> nodes, object[] values, bool print)
    {
        int bad = 0;
        for (int i = 0; i < nodes.Count; i++)
        {
            object e = Expected(nodes[i]);
            if (Same(e, values[i])) continue;
            bad++;
            if (print && bad <= 10) Console.WriteLine("  mismatch " + nodes[i].Path + " (" + nodes[i].Type + "): expected " + Show(e) + ", got " + Show(values[i]));
        }
        return bad;
    }

    static List<string> Ids(List<CsvNode> nodes)
    {
        List<string> r = new List<string>(nodes.Count);
        foreach (CsvNode n in nodes) r.Add(n.NodeId);
        return r;
    }

    // ~300 nodes like the collector's poll: every Scan_ID slot, station records, counters, fill, state.
    static List<CsvNode> PollSet(List<CsvNode> all)
    {
        List<CsvNode> r = new List<CsvNode>();
        foreach (CsvNode n in all)
        {
            string p = n.Path;
            bool take =
                (p.StartsWith("DB_Puffer_Daten.Puffer_1.Fach.", StringComparison.Ordinal) && p.EndsWith(".Scan_ID", StringComparison.Ordinal)) ||
                (p.StartsWith("DB_Daten_Transport.Station.", StringComparison.Ordinal) && (p.EndsWith(".Scan_ID", StringComparison.Ordinal) || p.EndsWith(".Element_ID", StringComparison.Ordinal))) ||
                p.StartsWith("DB_Daten_Transport.Station.Austransport.0.Position.0.", StringComparison.Ordinal) ||
                p.StartsWith("DB_Daten_Transport.Station.Eckenputzer.", StringComparison.Ordinal) ||
                p.StartsWith("DB_HMI.Produktionsdaten.", StringComparison.Ordinal) ||
                p.StartsWith("DB_Logik_HMI.Logik.Puffer_Fuellstand.", StringComparison.Ordinal) ||
                p.StartsWith("DB_Status.", StringComparison.Ordinal) ||
                p.StartsWith("DB_Allgemein.Betriebszeit.", StringComparison.Ordinal);
            if (take) r.Add(n);
        }
        return r;
    }

    static UaClient Open(string endpoint, uint lifetimeMs)
    {
        UaClient c = new UaClient();
        c.RequestedChannelLifetimeMs = lifetimeMs;
        c.RequestTimeoutMs = 5000;
        c.Connect(endpoint, 5000);
        Console.WriteLine("  connected: session " + c.RevisedSessionTimeoutMs + " ms, channel lifetime " + c.RevisedChannelLifetimeMs +
            " ms, chunks " + c.SendChunkSize + "/" + c.ReceiveChunkSize + ", policy '" + c.AnonymousPolicyId + "'");
        return c;
    }

    // ---------------- modes ----------------

    static void Full(string endpoint, List<CsvNode> nodes)
    {
        using (UaClient c = Open(endpoint, 3600000))
        {
            Stopwatch sw = Stopwatch.StartNew();
            object[] values = c.Read(Ids(nodes));
            Console.WriteLine("  read " + nodes.Count + " nodes in " + sw.ElapsedMilliseconds + " ms");
            int bad = Verify(nodes, values, true);
            Check(bad == 0, bad + " of " + nodes.Count + " values differ from the CSV");
            // the same with a small batch size (many requests) and a big one (multi-chunk requests and responses)
        }
        using (UaClient c = new UaClient())
        {
            c.MaxNodesPerRead = 1000;
            c.Connect(endpoint, 5000);
            List<CsvNode> part = nodes.GetRange(0, 1000);
            int bad = Verify(part, c.Read(Ids(part)), true);
            Check(bad == 0, "1000-node request: " + bad + " values differ");
        }
    }

    static void Soak(string endpoint, List<CsvNode> all, int seconds, uint lifetimeMs)
    {
        List<CsvNode> poll = PollSet(all);
        List<string> ids = Ids(poll);
        Console.WriteLine("  poll set: " + poll.Count + " nodes");
        using (UaClient c = Open(endpoint, lifetimeMs))
        {
            Stopwatch sw = Stopwatch.StartNew();
            int reads = 0, mismatches = 0;
            bool idled = false;
            while (sw.Elapsed.TotalSeconds < seconds)
            {
                object[] v = c.Read(ids);
                reads++;
                // DB_Allgemein.Betriebszeit values are static in the fake (the PLC clock would tick)
                int bad = Verify(poll, v, mismatches == 0);
                mismatches += bad;
                if (!idled && sw.Elapsed.TotalSeconds > seconds / 3)
                {
                    idled = true;
                    Console.WriteLine("  idle 40 s (longer than the session timeout) ...");
                    Thread.Sleep(40000);
                    Check(c.KeepAliveReads > 0, "no keep-alive read during idle");
                    continue;
                }
                Thread.Sleep(1000);
            }
            Console.WriteLine("  " + reads + " reads of " + poll.Count + " nodes in " + (int)sw.Elapsed.TotalSeconds + " s, mismatches " + mismatches +
                ", channel renewals " + c.ChannelRenewals + ", keep-alive reads " + c.KeepAliveReads);
            Check(mismatches == 0, mismatches + " mismatches against the CSV");
            if (lifetimeMs < (uint)seconds * 1000) Check(c.ChannelRenewals > 0, "no secure channel renewal although lifetime < test time");
            Check(c.IsConnected, "client not connected at the end");
        }
    }

    // A request that times out (socket still in step): the read fails, the session is closed politely within
    // ~2 s instead of being left on the server until its session timeout; a healthy Dispose closes it too.
    static void Timeout(string endpoint, List<CsvNode> all)
    {
        List<string> ids = Ids(all);
        UaClient c = Open(endpoint, 3600000);
        c.Read(Ids(all.GetRange(0, 10)));
        c.RequestTimeoutMs = 1;
        Stopwatch sw = Stopwatch.StartNew();
        UaException lost = null;
        try { c.Read(ids); }
        catch (UaException e) { lost = e; }
        long ms = sw.ElapsedMilliseconds;
        Check(lost != null, "a 1 ms request timeout did not fail the read");
        Console.WriteLine("  timed-out read failed after " + ms + " ms: " + (lost == null ? "-" : lost.Message) + "; session closed: " + c.SessionClosed);
        Check(ms < 3000, "failed read + polite close took " + ms + " ms (close is limited to ~2 s)");
        Check(c.SessionClosed, "session not closed after a request timeout");
        sw = Stopwatch.StartNew();
        c.Dispose();
        Check(sw.ElapsedMilliseconds < 500, "Dispose of a broken client took " + sw.ElapsedMilliseconds + " ms");

        UaClient d = Open(endpoint, 3600000);
        object[] v = d.Read(Ids(all.GetRange(0, 10)));
        Check(v.Length == 10, "read after the timeout test");
        sw = Stopwatch.StartNew();
        d.Dispose();
        Check(d.SessionClosed, "Dispose did not close the session");
        Check(sw.ElapsedMilliseconds < 2500, "Dispose took " + sw.ElapsedMilliseconds + " ms");
    }

    static void Drop(string endpoint, List<CsvNode> all, int seconds)
    {
        List<CsvNode> poll = PollSet(all);
        List<string> ids = Ids(poll);
        UaClient c = Open(endpoint, 3600000);
        Stopwatch sw = Stopwatch.StartNew();
        Exception lost = null;
        int reads = 0;
        while (sw.Elapsed.TotalSeconds < seconds)
        {
            try
            {
                c.Read(ids);
                reads++;
            }
            catch (UaException e)
            {
                lost = e;
                break;
            }
            Thread.Sleep(500);
        }
        Check(lost != null, "the connection never failed (was the server stopped?)");
        if (lost == null) { c.Dispose(); return; }
        Console.WriteLine("  after " + reads + " good reads: " + lost.GetType().Name + ": " + lost.Message);
        // a second Read on the broken client must also throw, quickly
        Stopwatch t = Stopwatch.StartNew();
        try { c.Read(ids); Check(false, "Read on a broken client did not throw"); }
        catch (UaException e) { Console.WriteLine("  broken client again: " + e.Message + " (" + t.ElapsedMilliseconds + " ms)"); }
        c.Dispose();
        int attempts = 0;
        while (sw.Elapsed.TotalSeconds < seconds * 2)
        {
            attempts++;
            UaClient n = new UaClient();
            try
            {
                n.Connect(endpoint, 3000);
                object[] v = n.Read(ids);
                Console.WriteLine("  reconnected after " + attempts + " attempt(s)");
                int bad = 0;
                for (int i = 0; i < v.Length; i++) if (v[i] is NodeError) bad++;
                Check(bad == 0, bad + " node errors after reconnect");
                n.Dispose();
                return;
            }
            catch (UaException e)
            {
                Console.WriteLine("  reconnect attempt " + attempts + ": " + e.Message);
                n.Dispose();
                Thread.Sleep(2000);
            }
        }
        Check(false, "could not reconnect");
    }

    // ---------------- codec self tests (no network) ----------------

    static void SelfTest()
    {
        UaNodeId a = UaNodeId.TryParse("ns=3;s=\"DB_Puffer_Daten\".\"Puffer_1\".\"Fach\"[0].\"Position\"[0].\"Scan_ID\"");
        Check(a != null && a.Namespace == 3 && a.Identifier == "\"DB_Puffer_Daten\".\"Puffer_1\".\"Fach\"[0].\"Position\"[0].\"Scan_ID\"", "parse Siemens string id");
        UaNodeId b = UaNodeId.TryParse("ns=0;i=2258");
        Check(b != null && b.Namespace == 0 && b.Identifier == null && b.Numeric == 2258, "parse ns=0;i=2258");
        Check(UaNodeId.TryParse("i=2258").Numeric == 2258, "parse i=2258");
        Check(UaNodeId.TryParse("ns=3;s=\"DB_HMI\".\"Produktionsdaten\".\"Stueckzahl_Vollstaendiges Element_Gesamt\"").Identifier.Contains(" Element"), "id with space");
        Check(UaNodeId.TryParse("garbage") == null && UaNodeId.TryParse("ns=x;i=1") == null && UaNodeId.TryParse("ns=3;s=") == null, "reject bad ids");

        // NodeId encodings round trip
        foreach (string s in new string[] { "i=13", "i=2258", "ns=3;i=5202", "ns=3;i=70000", "ns=3;s=\"DB\".\"x\"" })
        {
            UaWriter w = new UaWriter();
            w.NodeId(UaNodeId.TryParse(s));
            Check(new UaReader(w.ToArray()).NodeId().ToString() == s, "NodeId round trip " + s);
        }

        // Variant decoding of every supported scalar type
        Check(Variant(1, new byte[] { 1 }).Equals(true), "Boolean");
        Check(Variant(2, new byte[] { 0xFE }).Equals((sbyte)-2), "SByte");
        Check(Variant(3, new byte[] { 200 }).Equals((byte)200), "Byte");
        Check(Variant(4, new byte[] { 0xF0, 0xD8 }).Equals((short)-10000), "Int16");
        Check(Variant(5, new byte[] { 0xE8, 0xFD }).Equals((ushort)65000), "UInt16");
        Check(Variant(6, BitConverter.GetBytes(-123456)).Equals(-123456), "Int32");
        Check(Variant(7, BitConverter.GetBytes(4000000000u)).Equals(4000000000u), "UInt32");
        Check(Variant(8, BitConverter.GetBytes(-5000000000L)).Equals(-5000000000L), "Int64");
        Check(Variant(9, BitConverter.GetBytes(18000000000000000000UL)).Equals(18000000000000000000UL), "UInt64");
        Check(Variant(10, BitConverter.GetBytes(1.5f)).Equals(1.5f), "Float");
        Check(Variant(11, BitConverter.GetBytes(250.0)).Equals(250.0), "Double");
        UaWriter sw = new UaWriter(); sw.String("Störung ü");
        Check(Variant(12, sw.ToArray()).Equals("Störung ü"), "String UTF-8");
        DateTime t = new DateTime(2026, 11, 25, 13, 21, 31, DateTimeKind.Utc);
        object dt = Variant(13, BitConverter.GetBytes(t.ToFileTimeUtc()));
        Check(dt is DateTime && (DateTime)dt == t && ((DateTime)dt).Kind == DateTimeKind.Utc, "DateTime UTC");
        UaWriter bw = new UaWriter(); bw.ByteString(new byte[] { 1, 2, 3 });
        object bs = Variant(15, bw.ToArray());
        Check(bs is byte[] && ((byte[])bs).Length == 3, "ByteString");
        Check(Variant(12, BitConverter.GetBytes(-1)) == null, "null String");
        Check(Variant(0, new byte[0]) == null, "empty Variant");

        // arrays
        byte[] arr = new byte[] { 0x83, 3, 0, 0, 0, 38, 17, 37 }; // Byte[3]
        object av = new UaReader(arr).Variant();
        Check(av is byte[] && ((byte[])av).Length == 3 && ((byte[])av)[1] == 17, "Byte array");
        UaWriter saw = new UaWriter(); saw.Byte(0x80 | 12); saw.Int32(2); saw.String("a"); saw.String(null);
        object sa = new UaReader(saw.ToArray()).Variant();
        Check(sa is string[] && ((string[])sa)[0] == "a" && ((string[])sa)[1] == null, "String array");
        UaWriter mw = new UaWriter(); mw.Byte(0xC0 | 5); mw.Int32(4); for (int i = 0; i < 4; i++) mw.UInt16((ushort)i); mw.Int32(2); mw.Int32(2); mw.Int32(2); mw.Byte(0x55);
        UaReader mr = new UaReader(mw.ToArray());
        object md = mr.Variant();
        Check(md is ushort[] && ((ushort[])md).Length == 4 && mr.Byte() == 0x55, "2-D array flattened, dimensions consumed");

        // unknown types become a NodeError placeholder and the stream stays aligned
        UaWriter uw = new UaWriter();
        uw.Byte(21); uw.Byte(2); uw.String("text");              // LocalizedText
        uw.Byte(14); uw.Raw(new byte[16]);                        // Guid
        uw.Byte(22); uw.NodeId(new UaNodeId(3, 3001u)); uw.Byte(1); uw.Int32(3); uw.Raw(new byte[] { 9, 9, 9 }); // ExtensionObject
        uw.Byte(6); uw.Int32(42);
        UaReader ur = new UaReader(uw.ToArray());
        Check(ur.Variant() is NodeError, "LocalizedText -> NodeError");
        Check(ur.Variant() is NodeError, "Guid -> NodeError");
        object ext = ur.Variant();
        Check(ext is NodeError && ((NodeError)ext).StatusCode == UaReader.BadDataTypeIdUnknown, "ExtensionObject -> NodeError");
        Check(ur.Variant().Equals(42), "stream aligned after unknown types");

        // DataValue: bad status -> NodeError with the code; good -> value; timestamps skipped
        UaWriter dv = new UaWriter();
        dv.Byte(0x02); dv.UInt32(0x80340000);
        dv.Byte(0x01 | 0x04 | 0x08); dv.Byte(6); dv.Int32(7); dv.Int64(1); dv.Int64(2);
        dv.Byte(0x03); dv.Byte(6); dv.Int32(8); dv.UInt32(0x40000000); // Uncertain: value kept
        UaReader dr = new UaReader(dv.ToArray());
        object e1 = dr.DataValue();
        Check(e1 is NodeError && ((NodeError)e1).StatusCode == 0x80340000 && ((NodeError)e1).Message == "BadNodeIdUnknown", "bad DataValue -> NodeError");
        Check(dr.DataValue().Equals(7), "DataValue with timestamps");
        Check(dr.DataValue().Equals(8), "uncertain DataValue keeps value");
        Check(new NodeError(0x80340000, "a").Equals(new NodeError(0x80340000, "b")), "NodeError equality by status");

        // endpoint parsing
        string host; int port;
        UaChannel.ParseEndpoint("opc.tcp://192.168.177.31:4840", out host, out port);
        Check(host == "192.168.177.31" && port == 4840, "endpoint parse");
        UaChannel.ParseEndpoint("opc.tcp://localhost", out host, out port);
        Check(host == "localhost" && port == 4840, "endpoint default port");
        try { UaChannel.ParseEndpoint("http://x", out host, out port); Check(false, "http:// accepted"); } catch (UaException) { }

        // connection failure gives a clear exception (nothing listens on port 1)
        UaClient c = new UaClient();
        try { c.Connect("opc.tcp://127.0.0.1:1", 2000); Check(false, "connect to a closed port did not throw"); }
        catch (UaException ex) { Console.WriteLine("  closed port: " + ex.Message); Check(ex.Message.StartsWith("Cannot connect to opc.tcp://127.0.0.1:1", StringComparison.Ordinal), "clear connect message"); }
        c.Dispose();
    }

    static object Variant(int type, byte[] payload)
    {
        byte[] b = new byte[payload.Length + 1];
        b[0] = (byte)type;
        Buffer.BlockCopy(payload, 0, b, 1, payload.Length);
        UaReader r = new UaReader(b);
        object v = r.Variant();
        if (r.Remaining != 0) { _fail++; Console.WriteLine("  check failed: Variant type " + type + " left " + r.Remaining + " bytes"); }
        return v;
    }
}

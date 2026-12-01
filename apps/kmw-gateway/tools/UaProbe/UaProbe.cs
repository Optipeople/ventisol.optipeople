using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using OptipeopleKmw;
using OptipeopleKmw.Ua;

// READ-ONLY probe: connects anonymously (SecurityPolicy None) and reads node values with UaClient.
// It cannot write: UaClient has no Write/Call service at all.
//
//   UaProbe.exe <endpoint> <nodeId> [<nodeId> ...]
//   UaProbe.exe <endpoint> --file nodes.txt          (one node id per line; '#' comments; CSV lines from the
//                                                    survey are accepted, the node_id column is used)
// Options: --batch N (nodes per Read, default 100), --timeout ms (default 10000),
//          --repeat N --interval ms (read the list N times)
static class UaProbe
{
    static int Main(string[] args)
    {
        Console.OutputEncoding = Encoding.UTF8;
        if (args.Length < 2)
        {
            Console.Error.WriteLine("usage: UaProbe.exe <opc.tcp://host:port> <nodeId>... | --file nodes.txt");
            Console.Error.WriteLine("       [--batch N] [--timeout ms] [--repeat N] [--interval ms]");
            Console.Error.WriteLine("example: UaProbe.exe opc.tcp://localhost:4840 i=2258 \"ns=3;s=\\\"DB_HMI\\\".\\\"Produktionsdaten\\\".\\\"Stueckzahl_Einzelelement_Gesamt\\\"\"");
            return 2;
        }
        string endpoint = args[0];
        List<string> nodes = new List<string>();
        int batch = 100, timeout = 10000, repeat = 1, interval = 1000;
        for (int i = 1; i < args.Length; i++)
        {
            string a = args[i];
            if (a == "--file" && i + 1 < args.Length) nodes.AddRange(ReadNodeFile(args[++i]));
            else if (a == "--batch" && i + 1 < args.Length) batch = int.Parse(args[++i], CultureInfo.InvariantCulture);
            else if (a == "--timeout" && i + 1 < args.Length) timeout = int.Parse(args[++i], CultureInfo.InvariantCulture);
            else if (a == "--repeat" && i + 1 < args.Length) repeat = int.Parse(args[++i], CultureInfo.InvariantCulture);
            else if (a == "--interval" && i + 1 < args.Length) interval = int.Parse(args[++i], CultureInfo.InvariantCulture);
            else nodes.Add(a);
        }
        if (nodes.Count == 0)
        {
            Console.Error.WriteLine("no node ids given");
            return 2;
        }

        using (UaClient c = new UaClient())
        {
            c.MaxNodesPerRead = batch;
            c.RequestTimeoutMs = timeout;
            try
            {
                c.Connect(endpoint, timeout);
            }
            catch (UaException e)
            {
                Console.Error.WriteLine(e.Message);
                return 1;
            }
            Console.Error.WriteLine("connected: session timeout " + c.RevisedSessionTimeoutMs + " ms, channel lifetime " +
                c.RevisedChannelLifetimeMs + " ms, chunk send/recv " + c.SendChunkSize + "/" + c.ReceiveChunkSize +
                ", anonymous policy '" + c.AnonymousPolicyId + "'");
            for (int n = 0; n < repeat; n++)
            {
                if (n > 0) System.Threading.Thread.Sleep(interval);
                object[] values;
                try
                {
                    values = c.Read(nodes);
                }
                catch (UaException e)
                {
                    Console.Error.WriteLine(e.Message);
                    return 1;
                }
                for (int i = 0; i < nodes.Count; i++)
                    Console.WriteLine(nodes[i] + "\t" + TypeName(values[i]) + "\t" + Show(values[i]));
            }
        }
        return 0;
    }

    static List<string> ReadNodeFile(string path)
    {
        List<string> r = new List<string>();
        foreach (string raw in File.ReadAllLines(path, Encoding.UTF8))
        {
            string line = raw.Trim().TrimStart('﻿');
            if (line.Length == 0 || line.StartsWith("#", StringComparison.Ordinal)) continue;
            int q = line.IndexOf(";\"ns=", StringComparison.Ordinal);
            if (q >= 0)
            {
                // survey CSV line: path;"ns=3;s=""DB"".""m""";type;...
                StringBuilder sb = new StringBuilder();
                int i = q + 2;
                while (i < line.Length)
                {
                    if (line[i] == '"')
                    {
                        if (i + 1 < line.Length && line[i + 1] == '"') { sb.Append('"'); i += 2; continue; }
                        break;
                    }
                    sb.Append(line[i]);
                    i++;
                }
                r.Add(sb.ToString());
            }
            else if (line.StartsWith("ns=", StringComparison.Ordinal) || line.StartsWith("i=", StringComparison.Ordinal) || line.StartsWith("s=", StringComparison.Ordinal))
            {
                r.Add(line);
            }
        }
        return r;
    }

    static string TypeName(object v)
    {
        if (v == null) return "null";
        if (v is NodeError) return "Error";
        return v.GetType().Name;
    }

    static string Show(object v)
    {
        if (v == null) return "";
        if (v is string) return "'" + (string)v + "'";
        if (v is DateTime) return ((DateTime)v).ToString("yyyy-MM-dd HH:mm:ss.fff", CultureInfo.InvariantCulture) + "Z";
        if (v is byte[]) return "[" + string.Join(", ", Array.ConvertAll((byte[])v, delegate(byte b) { return b.ToString(CultureInfo.InvariantCulture); })) + "]";
        if (v is Array)
        {
            List<string> parts = new List<string>();
            foreach (object o in (Array)v) parts.Add(Show(o));
            return "[" + string.Join(", ", parts.ToArray()) + "]";
        }
        if (v is IFormattable) return ((IFormattable)v).ToString(null, CultureInfo.InvariantCulture);
        return v.ToString();
    }
}

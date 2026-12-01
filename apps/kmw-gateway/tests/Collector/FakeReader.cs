using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;

namespace OptipeopleKmw.Tests
{
    /// <summary>
    /// An INodeReader over a fixed table of node values (the survey CSV, or values a test sets). Unknown node ids give
    /// BadNodeIdUnknown like the real PLC. Records every id it was asked for and the largest batch.
    /// </summary>
    sealed class FakeReader : INodeReader
    {
        public readonly Dictionary<string, object> Values;
        public readonly HashSet<string> Asked = new HashSet<string>(StringComparer.Ordinal);
        public readonly HashSet<string> Unknown = new HashSet<string>(StringComparer.Ordinal);
        public int MaxBatch, Calls;
        /// <summary>When > 0, the n-th Read call (1-based) throws as if the connection dropped.</summary>
        public int FailOnCall;
        /// <summary>The first Read at or after this time throws once, as if the connection dropped.</summary>
        public DateTime FailAfter = DateTime.MaxValue;
        bool _failedOnce;
        public bool Disposed;

        public FakeReader(Dictionary<string, object> values)
        {
            Values = values;
        }

        public object[] Read(IList<string> nodeIds)
        {
            Calls++;
            if (FailOnCall > 0 && Calls == FailOnCall) throw new IOException("fake: connection reset");
            if (!_failedOnce && DateTime.Now >= FailAfter) { _failedOnce = true; throw new IOException("fake: connection reset"); }
            if (nodeIds.Count > MaxBatch) MaxBatch = nodeIds.Count;
            var r = new object[nodeIds.Count];
            for (int i = 0; i < nodeIds.Count; i++)
            {
                Asked.Add(nodeIds[i]);
                object v;
                if (Values.TryGetValue(nodeIds[i], out v)) r[i] = v;
                else
                {
                    Unknown.Add(nodeIds[i]);
                    r[i] = new NodeError(0x80340000, "BadNodeIdUnknown");
                }
            }
            return r;
        }

        public void Dispose() { Disposed = true; }
    }

    /// <summary>The survey CSV (path;node_id;type;value_1;value_2;changed) as node id -> typed value.</summary>
    static class SurveyCsv
    {
        public static string Find()
        {
            string dir = AppDomain.CurrentDomain.BaseDirectory;
            for (int i = 0; i < 8 && dir != null; i++)
            {
                // The project's own copy (apps\kmw-gateway\context), then the repo's original.
                string p = Path.Combine(dir, @"context\opcua-all-nodes-2026-11-25.csv");
                if (File.Exists(p)) return p;
                p = Path.Combine(dir, @"context\KMW\Ventisol_OPC-UA_alle_data_2026-11-25.csv");
                if (File.Exists(p)) return p;
                DirectoryInfo parent = Directory.GetParent(dir.TrimEnd('\\'));
                dir = parent == null ? null : parent.FullName;
            }
            return null;
        }

        public static Dictionary<string, object> Load(string path)
        {
            var d = new Dictionary<string, object>(StringComparer.Ordinal);
            bool header = true;
            foreach (string line in File.ReadAllLines(path, Encoding.UTF8))
            {
                if (header) { header = false; continue; }
                if (line.Trim().Length == 0) continue;
                List<string> f = Split(line);
                if (f.Count < 4) continue;
                d[f[1]] = Convert(f[2], f[3]);
            }
            return d;
        }

        static List<string> Split(string line)
        {
            var list = new List<string>();
            var sb = new StringBuilder();
            bool q = false;
            for (int i = 0; i < line.Length; i++)
            {
                char c = line[i];
                if (q)
                {
                    if (c == '"' && i + 1 < line.Length && line[i + 1] == '"') { sb.Append('"'); i++; }
                    else if (c == '"') q = false;
                    else sb.Append(c);
                }
                else if (c == '"') q = true;
                else if (c == ';') { list.Add(sb.ToString()); sb.Length = 0; }
                else sb.Append(c);
            }
            list.Add(sb.ToString());
            return list;
        }

        static object Convert(string type, string v)
        {
            CultureInfo ic = CultureInfo.InvariantCulture;
            switch (type)
            {
                case "STRING":
                case "WSTRING":
                    if (v.Length >= 2 && v[0] == '\'' && v[v.Length - 1] == '\'') return v.Substring(1, v.Length - 2);
                    return v;
                case "Boolean": return v == "True";
                case "Byte": case "BYTE": return byte.Parse(v, ic);
                case "SByte": return sbyte.Parse(v, ic);
                case "UInt16": case "WORD": return ushort.Parse(v, ic);
                case "Int16": return short.Parse(v, ic);
                case "UInt32": case "DWORD": return uint.Parse(v, ic);
                case "Int32": case "TIME": case "DINT": return int.Parse(v, ic);
                case "Double": return double.Parse(v, ic);
                case "Float": return float.Parse(v, ic);
                default: return v;
            }
        }
    }
}

using System;
using System.Collections.Generic;

namespace OptipeopleKmw
{
    // Interface between the OPC UA client (src/Ua) and the collector. See apps/kmw-gateway/README.md.
    public interface INodeReader : IDisposable
    {
        // Reads the values of the given node ids (Siemens symbolic, e.g.
        // ns=3;s="DB_Puffer_Daten"."Puffer_1"."Fach"[0]."Position"[0]."Scan_ID", or numeric, e.g. ns=0;i=2258).
        // Result[i] is the value of nodeIds[i]: string, bool, sbyte/byte/short/ushort/int/uint/long/ulong/float/double,
        // DateTime (UTC) for an OPC UA DateTime, byte[] for a ByteString, a typed array (bool[], byte[], ushort[],
        // string[], ...) for an array value, null for an empty value, or a NodeError for that node (bad status code,
        // unparseable node id, or a data type the client does not decode).
        // Siemens DTL timestamps are read as their separate member nodes (YEAR, MONTH, ... as in the CSV).
        // Throws only when the connection itself fails; the caller then disposes the reader and reconnects.
        object[] Read(IList<string> nodeIds);
    }

    // The value of one node that could not be read. StatusCode is the OPC UA status code (e.g. 0x80340000 =
    // BadNodeIdUnknown). Equal by status code, so a collector can compare "same error as last poll".
    public sealed class NodeError
    {
        public readonly uint StatusCode;
        public readonly string Message;

        public NodeError(uint statusCode, string message)
        {
            StatusCode = statusCode;
            Message = message;
        }

        public override bool Equals(object obj)
        {
            NodeError o = obj as NodeError;
            return o != null && o.StatusCode == StatusCode;
        }

        public override int GetHashCode()
        {
            return (int)StatusCode;
        }

        public override string ToString()
        {
            if (string.IsNullOrEmpty(Message)) return "NodeError 0x" + StatusCode.ToString("X8");
            return "NodeError 0x" + StatusCode.ToString("X8") + " " + Message;
        }
    }
}

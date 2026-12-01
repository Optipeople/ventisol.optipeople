using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;

namespace OptipeopleKmw.Ua
{
    // OPC UA binary encoding (OPC 10000-6 section 5.2), only what a read-only client needs.
    // All integers little endian. Strings UTF-8 with an Int32 length (-1 = null).

    public sealed class UaNodeId
    {
        public readonly ushort Namespace;
        public readonly uint Numeric;      // used when Identifier == null
        public readonly string Identifier; // string identifier (s=...), or null for numeric

        public UaNodeId(ushort ns, uint numeric)
        {
            Namespace = ns;
            Numeric = numeric;
        }

        public UaNodeId(ushort ns, string identifier)
        {
            Namespace = ns;
            Identifier = identifier;
        }

        public static readonly UaNodeId Null = new UaNodeId(0, 0u);

        public bool IsNull
        {
            get { return Namespace == 0 && Identifier == null && Numeric == 0; }
        }

        // Parses "ns=3;s=\"DB\".\"member\"[0].\"m\"", "ns=0;i=2258", "i=2258", "s=..." (namespace 0).
        // The string identifier is everything after "s=", taken literally (Siemens ids contain ; . " [ ]).
        // Returns null when the text is not a node id this client understands.
        public static UaNodeId TryParse(string text)
        {
            if (text == null) return null;
            string t = text.Trim();
            ushort ns = 0;
            if (t.StartsWith("ns=", StringComparison.Ordinal))
            {
                int semi = t.IndexOf(';');
                if (semi < 0) return null;
                ushort parsedNs;
                if (!ushort.TryParse(t.Substring(3, semi - 3), NumberStyles.None, CultureInfo.InvariantCulture, out parsedNs)) return null;
                ns = parsedNs;
                t = t.Substring(semi + 1);
            }
            if (t.StartsWith("i=", StringComparison.Ordinal))
            {
                uint id;
                if (!uint.TryParse(t.Substring(2), NumberStyles.None, CultureInfo.InvariantCulture, out id)) return null;
                return new UaNodeId(ns, id);
            }
            if (t.StartsWith("s=", StringComparison.Ordinal))
            {
                string s = t.Substring(2);
                if (s.Length == 0) return null;
                return new UaNodeId(ns, s);
            }
            return null;
        }

        public override string ToString()
        {
            string prefix = Namespace == 0 ? "" : "ns=" + Namespace.ToString(CultureInfo.InvariantCulture) + ";";
            if (Identifier != null) return prefix + "s=" + Identifier;
            return prefix + "i=" + Numeric.ToString(CultureInfo.InvariantCulture);
        }
    }

    public sealed class UaWriter
    {
        private readonly MemoryStream _ms = new MemoryStream(256);

        public int Length
        {
            get { return (int)_ms.Length; }
        }

        public byte[] ToArray()
        {
            return _ms.ToArray();
        }

        public void Byte(byte v)
        {
            _ms.WriteByte(v);
        }

        public void Boolean(bool v)
        {
            _ms.WriteByte(v ? (byte)1 : (byte)0);
        }

        public void UInt16(ushort v)
        {
            _ms.WriteByte((byte)v);
            _ms.WriteByte((byte)(v >> 8));
        }

        public void UInt32(uint v)
        {
            _ms.WriteByte((byte)v);
            _ms.WriteByte((byte)(v >> 8));
            _ms.WriteByte((byte)(v >> 16));
            _ms.WriteByte((byte)(v >> 24));
        }

        public void Int32(int v)
        {
            UInt32((uint)v);
        }

        public void Int64(long v)
        {
            UInt32((uint)v);
            UInt32((uint)(v >> 32));
        }

        public void Double(double v)
        {
            Int64(BitConverter.DoubleToInt64Bits(v));
        }

        public void Raw(byte[] b)
        {
            _ms.Write(b, 0, b.Length);
        }

        public void Ascii3(string s)
        {
            for (int i = 0; i < 3; i++) _ms.WriteByte((byte)s[i]);
        }

        public void String(string s)
        {
            if (s == null)
            {
                Int32(-1);
                return;
            }
            byte[] b = Encoding.UTF8.GetBytes(s);
            Int32(b.Length);
            Raw(b);
        }

        public void ByteString(byte[] b)
        {
            if (b == null)
            {
                Int32(-1);
                return;
            }
            Int32(b.Length);
            Raw(b);
        }

        public void DateTime(DateTime utc)
        {
            if (utc.Ticks == 0)
            {
                Int64(0);
                return;
            }
            Int64(utc.ToUniversalTime().ToFileTimeUtc());
        }

        public void NodeId(UaNodeId id)
        {
            if (id == null) id = UaNodeId.Null;
            if (id.Identifier != null)
            {
                Byte(0x03);
                UInt16(id.Namespace);
                String(id.Identifier);
            }
            else if (id.Namespace == 0 && id.Numeric <= 255)
            {
                Byte(0x00);
                Byte((byte)id.Numeric);
            }
            else if (id.Namespace <= 255 && id.Numeric <= 65535)
            {
                Byte(0x01);
                Byte((byte)id.Namespace);
                UInt16((ushort)id.Numeric);
            }
            else
            {
                Byte(0x02);
                UInt16(id.Namespace);
                UInt32(id.Numeric);
            }
        }

        // An opaque NodeId as received from the server (e.g. the session's AuthenticationToken), written back as is.
        public void RawNodeId(byte[] encoded)
        {
            if (encoded == null) NodeId(UaNodeId.Null);
            else Raw(encoded);
        }

        public void LocalizedText(string text)
        {
            if (text == null)
            {
                Byte(0);
                return;
            }
            Byte(0x02);
            String(text);
        }

        public void EmptyExtensionObject()
        {
            NodeId(UaNodeId.Null);
            Byte(0);
        }
    }

    public sealed class UaDecodeException : Exception
    {
        public UaDecodeException(string message) : base(message) { }
    }

    public sealed class UaReader
    {
        private readonly byte[] _b;
        private int _p;
        private readonly int _end;

        public UaReader(byte[] buffer) : this(buffer, 0, buffer.Length) { }

        public UaReader(byte[] buffer, int offset, int count)
        {
            _b = buffer;
            _p = offset;
            _end = offset + count;
        }

        public int Position
        {
            get { return _p; }
        }

        public int Remaining
        {
            get { return _end - _p; }
        }

        private void Need(int n)
        {
            if (n < 0 || _p + n > _end) throw new UaDecodeException("message ends early (need " + n + " bytes at " + _p + ")");
        }

        public byte Byte()
        {
            Need(1);
            return _b[_p++];
        }

        public bool Boolean()
        {
            return Byte() != 0;
        }

        public sbyte SByte()
        {
            return (sbyte)Byte();
        }

        public ushort UInt16()
        {
            Need(2);
            ushort v = (ushort)(_b[_p] | (_b[_p + 1] << 8));
            _p += 2;
            return v;
        }

        public short Int16()
        {
            return (short)UInt16();
        }

        public uint UInt32()
        {
            Need(4);
            uint v = (uint)(_b[_p] | (_b[_p + 1] << 8) | (_b[_p + 2] << 16) | (_b[_p + 3] << 24));
            _p += 4;
            return v;
        }

        public int Int32()
        {
            return (int)UInt32();
        }

        public ulong UInt64()
        {
            ulong lo = UInt32();
            ulong hi = UInt32();
            return lo | (hi << 32);
        }

        public long Int64()
        {
            return (long)UInt64();
        }

        public float Float()
        {
            Need(4);
            float v = BitConverter.ToSingle(_b, _p);
            _p += 4;
            return v;
        }

        public double Double()
        {
            return BitConverter.Int64BitsToDouble(Int64());
        }

        public byte[] Bytes(int n)
        {
            Need(n);
            byte[] r = new byte[n];
            Buffer.BlockCopy(_b, _p, r, 0, n);
            _p += n;
            return r;
        }

        public void Skip(int n)
        {
            Need(n);
            _p += n;
        }

        public string Ascii3()
        {
            Need(3);
            string s = new string(new char[] { (char)_b[_p], (char)_b[_p + 1], (char)_b[_p + 2] });
            _p += 3;
            return s;
        }

        public string String()
        {
            int n = Int32();
            if (n < 0) return null;
            Need(n);
            string s = Encoding.UTF8.GetString(_b, _p, n);
            _p += n;
            return s;
        }

        public byte[] ByteString()
        {
            int n = Int32();
            if (n < 0) return null;
            return Bytes(n);
        }

        // OPC UA DateTime: 100 ns ticks since 1601-01-01 UTC. 0 and values outside .NET's range are clamped.
        public DateTime DateTime()
        {
            long v = Int64();
            if (v <= 0) return System.DateTime.SpecifyKind(System.DateTime.MinValue, DateTimeKind.Utc);
            if (v >= 2650467743999999999L) return System.DateTime.SpecifyKind(System.DateTime.MaxValue, DateTimeKind.Utc); // 9999-12-31
            return System.DateTime.FromFileTimeUtc(v);
        }

        public Guid Guid()
        {
            return new Guid(Bytes(16));
        }

        public UaNodeId NodeId()
        {
            byte enc = Byte();
            return NodeIdBody(enc);
        }

        private UaNodeId NodeIdBody(byte enc)
        {
            switch (enc & 0x3F)
            {
                case 0x00: return new UaNodeId(0, (uint)Byte());
                case 0x01:
                    {
                        byte ns = Byte();
                        return new UaNodeId(ns, (uint)UInt16());
                    }
                case 0x02:
                    {
                        ushort ns = UInt16();
                        return new UaNodeId(ns, UInt32());
                    }
                case 0x03:
                    {
                        ushort ns = UInt16();
                        return new UaNodeId(ns, String() ?? "");
                    }
                case 0x04:
                    {
                        ushort ns = UInt16();
                        return new UaNodeId(ns, "g=" + Guid().ToString());
                    }
                case 0x05:
                    {
                        ushort ns = UInt16();
                        byte[] b = ByteString();
                        return new UaNodeId(ns, "b=" + (b == null ? "" : Convert.ToBase64String(b)));
                    }
                default:
                    throw new UaDecodeException("unknown NodeId encoding 0x" + enc.ToString("X2"));
            }
        }

        // Reads a NodeId and returns its exact encoded bytes (used for the session AuthenticationToken).
        public byte[] RawNodeId()
        {
            int start = _p;
            NodeId();
            byte[] r = new byte[_p - start];
            Buffer.BlockCopy(_b, start, r, 0, r.Length);
            return r;
        }

        public UaNodeId ExpandedNodeId()
        {
            byte enc = Byte();
            UaNodeId id = NodeIdBody(enc);
            if ((enc & 0x80) != 0) String();
            if ((enc & 0x40) != 0) UInt32();
            return id;
        }

        public string QualifiedName()
        {
            ushort ns = UInt16();
            string name = String();
            return ns == 0 ? name : ns.ToString(CultureInfo.InvariantCulture) + ":" + name;
        }

        public string LocalizedText()
        {
            byte mask = Byte();
            string text = null;
            if ((mask & 0x01) != 0) String();
            if ((mask & 0x02) != 0) text = String();
            return text;
        }

        public void SkipDiagnosticInfo()
        {
            byte mask = Byte();
            if ((mask & 0x01) != 0) Int32();
            if ((mask & 0x02) != 0) Int32();
            if ((mask & 0x04) != 0) Int32();
            if ((mask & 0x08) != 0) Int32();
            if ((mask & 0x10) != 0) String();
            if ((mask & 0x20) != 0) UInt32();
            if ((mask & 0x40) != 0) SkipDiagnosticInfo();
        }

        // Skips an ExtensionObject (type id + encoding + optional length-prefixed body). Returns the type id.
        public UaNodeId SkipExtensionObject()
        {
            UaNodeId type = NodeId();
            byte enc = Byte();
            if (enc == 1 || enc == 2)
            {
                int n = Int32();
                if (n > 0) Skip(n);
            }
            else if (enc != 0)
            {
                throw new UaDecodeException("unknown ExtensionObject encoding " + enc);
            }
            return type;
        }

        public string[] StringArray()
        {
            int n = Int32();
            if (n < 0) return null;
            if (n > Remaining) throw new UaDecodeException("array length " + n + " too large");
            string[] r = new string[n];
            for (int i = 0; i < n; i++) r[i] = String();
            return r;
        }

        public void SkipDiagnosticInfoArray()
        {
            int n = Int32();
            for (int i = 0; i < n; i++) SkipDiagnosticInfo();
        }

        // ---- Variant / DataValue ----

        public static readonly string[] BuiltInTypeNames = new string[]
        {
            "Null", "Boolean", "SByte", "Byte", "Int16", "UInt16", "Int32", "UInt32", "Int64", "UInt64", "Float",
            "Double", "String", "DateTime", "Guid", "ByteString", "XmlElement", "NodeId", "ExpandedNodeId",
            "StatusCode", "QualifiedName", "LocalizedText", "ExtensionObject", "DataValue", "Variant", "DiagnosticInfo"
        };

        public const uint BadDataTypeIdUnknown = 0x80110000;

        // Decodes a Variant. Supported scalar types come back as their .NET type; arrays of them as typed arrays
        // (multi-dimensional arrays are flattened). Other built-in types are consumed and returned as a NodeError
        // (BadDataTypeIdUnknown) so the rest of the message stays readable.
        public object Variant()
        {
            byte enc = Byte();
            int type = enc & 0x3F;
            if (type > 25) throw new UaDecodeException("unknown Variant type " + type);
            object result;
            if ((enc & 0x80) == 0)
            {
                result = Scalar(type);
            }
            else
            {
                int n = Int32();
                if (n < 0)
                {
                    result = null;
                }
                else
                {
                    if (n > Remaining) throw new UaDecodeException("array length " + n + " too large");
                    result = Array(type, n);
                }
                if ((enc & 0x40) != 0)
                {
                    int dims = Int32();
                    for (int i = 0; i < dims; i++) Int32();
                }
            }
            return result;
        }

        private static NodeError Unsupported(int type, bool array)
        {
            return new NodeError(BadDataTypeIdUnknown, "unsupported " + (array ? "array of " : "") + BuiltInTypeNames[type]);
        }

        private object Scalar(int type)
        {
            switch (type)
            {
                case 0: return null;
                case 1: return Boolean();
                case 2: return SByte();
                case 3: return Byte();
                case 4: return Int16();
                case 5: return UInt16();
                case 6: return Int32();
                case 7: return UInt32();
                case 8: return Int64();
                case 9: return UInt64();
                case 10: return Float();
                case 11: return Double();
                case 12: return String();
                case 13: return DateTime();
                case 15: return ByteString();
                default:
                    SkipScalar(type);
                    return Unsupported(type, false);
            }
        }

        private void SkipScalar(int type)
        {
            switch (type)
            {
                case 14: Skip(16); break;
                case 16: ByteString(); break;
                case 17: NodeId(); break;
                case 18: ExpandedNodeId(); break;
                case 19: UInt32(); break;
                case 20: QualifiedName(); break;
                case 21: LocalizedText(); break;
                case 22: SkipExtensionObject(); break;
                case 23: DataValue(); break;
                case 24: Variant(); break;
                case 25: SkipDiagnosticInfo(); break;
                default: Scalar(type); break;
            }
        }

        private object Array(int type, int n)
        {
            int i;
            switch (type)
            {
                case 1: { bool[] a = new bool[n]; for (i = 0; i < n; i++) a[i] = Boolean(); return a; }
                case 2: { sbyte[] a = new sbyte[n]; for (i = 0; i < n; i++) a[i] = SByte(); return a; }
                case 3: { byte[] a = new byte[n]; for (i = 0; i < n; i++) a[i] = Byte(); return a; }
                case 4: { short[] a = new short[n]; for (i = 0; i < n; i++) a[i] = Int16(); return a; }
                case 5: { ushort[] a = new ushort[n]; for (i = 0; i < n; i++) a[i] = UInt16(); return a; }
                case 6: { int[] a = new int[n]; for (i = 0; i < n; i++) a[i] = Int32(); return a; }
                case 7: { uint[] a = new uint[n]; for (i = 0; i < n; i++) a[i] = UInt32(); return a; }
                case 8: { long[] a = new long[n]; for (i = 0; i < n; i++) a[i] = Int64(); return a; }
                case 9: { ulong[] a = new ulong[n]; for (i = 0; i < n; i++) a[i] = UInt64(); return a; }
                case 10: { float[] a = new float[n]; for (i = 0; i < n; i++) a[i] = Float(); return a; }
                case 11: { double[] a = new double[n]; for (i = 0; i < n; i++) a[i] = Double(); return a; }
                case 12: { string[] a = new string[n]; for (i = 0; i < n; i++) a[i] = String(); return a; }
                case 13: { DateTime[] a = new DateTime[n]; for (i = 0; i < n; i++) a[i] = DateTime(); return a; }
                case 15: { byte[][] a = new byte[n][]; for (i = 0; i < n; i++) a[i] = ByteString(); return a; }
                case 24: { object[] a = new object[n]; for (i = 0; i < n; i++) a[i] = Variant(); return a; }
                default:
                    for (i = 0; i < n; i++) SkipScalar(type);
                    return Unsupported(type, true);
            }
        }

        // Decodes a DataValue into the value the INodeReader contract promises: the value, or a NodeError when
        // the status is Bad. Uncertain values are returned as values. Timestamps are skipped.
        public object DataValue()
        {
            byte mask = Byte();
            object value = null;
            uint status = 0;
            if ((mask & 0x01) != 0) value = Variant();
            if ((mask & 0x02) != 0) status = UInt32();
            if ((mask & 0x04) != 0) Int64();
            if ((mask & 0x10) != 0) UInt16();
            if ((mask & 0x08) != 0) Int64();
            if ((mask & 0x20) != 0) UInt16();
            if ((status & 0x80000000u) != 0) return new NodeError(status, UaStatus.Name(status));
            return value;
        }
    }

    public static class UaStatus
    {
        private static readonly Dictionary<uint, string> Names = new Dictionary<uint, string>();

        static UaStatus()
        {
            Add(0x00000000, "Good");
            Add(0x80010000, "BadUnexpectedError");
            Add(0x80020000, "BadInternalError");
            Add(0x80030000, "BadOutOfMemory");
            Add(0x80040000, "BadResourceUnavailable");
            Add(0x80050000, "BadCommunicationError");
            Add(0x80060000, "BadEncodingError");
            Add(0x80070000, "BadDecodingError");
            Add(0x80080000, "BadEncodingLimitsExceeded");
            Add(0x800A0000, "BadTimeout");
            Add(0x800B0000, "BadServiceUnsupported");
            Add(0x800C0000, "BadShutdown");
            Add(0x800D0000, "BadServerNotConnected");
            Add(0x800E0000, "BadServerHalted");
            Add(0x800F0000, "BadNothingToDo");
            Add(0x80100000, "BadTooManyOperations");
            Add(0x80110000, "BadDataTypeIdUnknown");
            Add(0x801F0000, "BadUserAccessDenied");
            Add(0x80200000, "BadIdentityTokenInvalid");
            Add(0x80210000, "BadIdentityTokenRejected");
            Add(0x80220000, "BadSecureChannelIdInvalid");
            Add(0x80250000, "BadSessionIdInvalid");
            Add(0x80260000, "BadSessionClosed");
            Add(0x80270000, "BadSessionNotActivated");
            Add(0x80310000, "BadNoCommunication");
            Add(0x80320000, "BadWaitingForInitialData");
            Add(0x80330000, "BadNodeIdInvalid");
            Add(0x80340000, "BadNodeIdUnknown");
            Add(0x80350000, "BadAttributeIdInvalid");
            Add(0x80360000, "BadIndexRangeInvalid");
            Add(0x803A0000, "BadNotReadable");
            Add(0x80560000, "BadTooManySessions");
            Add(0x807F0000, "BadTcpSecureChannelUnknown");
            Add(0x80800000, "BadTcpMessageTooLarge");
            Add(0x80860000, "BadSecureChannelClosed");
            Add(0x80870000, "BadSecureChannelTokenUnknown");
            Add(0x80B80000, "BadRequestTooLarge");
            Add(0x80B90000, "BadResponseTooLarge");
        }

        private static void Add(uint code, string name)
        {
            Names[code] = name;
        }

        public static bool IsBad(uint code)
        {
            return (code & 0x80000000u) != 0;
        }

        // "BadNodeIdUnknown" or "0x80AB0000" for codes not in the table. The low 16 bits (info bits) are ignored.
        public static string Name(uint code)
        {
            string n;
            if (Names.TryGetValue(code & 0xFFFF0000u, out n)) return n;
            return "0x" + code.ToString("X8");
        }
    }
}

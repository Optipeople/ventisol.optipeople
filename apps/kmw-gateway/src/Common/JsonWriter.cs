using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

namespace OptipeopleKmw
{
    /// <summary>Minimal pretty-printing JSON writer (keeps the programs free of external libraries).</summary>
    sealed class JsonWriter
    {
        readonly StringBuilder _sb = new StringBuilder(4096);
        readonly Stack<bool> _first = new Stack<bool>();
        bool _afterName;

        void NewLine()
        {
            _sb.Append('\n');
            _sb.Append(' ', _first.Count * 2);
        }

        void BeforeValue()
        {
            if (_afterName) { _afterName = false; return; }
            if (_first.Count > 0)
            {
                if (_first.Peek()) { _first.Pop(); _first.Push(false); }
                else _sb.Append(',');
                NewLine();
            }
        }

        public JsonWriter Obj() { BeforeValue(); _sb.Append('{'); _first.Push(true); return this; }
        public JsonWriter Arr() { BeforeValue(); _sb.Append('['); _first.Push(true); return this; }
        public JsonWriter EndObj() { return End('}'); }
        public JsonWriter EndArr() { return End(']'); }

        JsonWriter End(char c)
        {
            bool empty = _first.Pop();
            if (!empty) NewLine();
            _sb.Append(c);
            return this;
        }

        public JsonWriter Name(string n)
        {
            BeforeValue();
            _sb.Append(Json.Str(n)).Append(": ");
            _afterName = true;
            return this;
        }

        public JsonWriter Val(string s) { BeforeValue(); _sb.Append(Json.Str(s)); return this; }
        public JsonWriter Val(long v) { BeforeValue(); _sb.Append(v.ToString(CultureInfo.InvariantCulture)); return this; }
        public JsonWriter Val(bool v) { BeforeValue(); _sb.Append(v ? "true" : "false"); return this; }
        public JsonWriter Val(double v) { BeforeValue(); _sb.Append(v.ToString("R", CultureInfo.InvariantCulture)); return this; }
        public JsonWriter Null() { BeforeValue(); _sb.Append("null"); return this; }

        public JsonWriter Prop(string n, string v) { return Name(n).Val(v); }
        public JsonWriter Prop(string n, long v) { return Name(n).Val(v); }
        public JsonWriter Prop(string n, bool v) { return Name(n).Val(v); }
        public JsonWriter Prop(string n, double v) { return Name(n).Val(v); }

        /// <summary>Writes a timestamp, or null when the value is unset.</summary>
        public JsonWriter PropTime(string n, DateTime t)
        {
            Name(n);
            if (t == DateTime.MinValue || t == DateTime.MaxValue) return Null();
            return Val(Json.Time(t));
        }

        /// <summary>Writes a count, or null when it is unknown (negative).</summary>
        public JsonWriter PropCount(string n, int v)
        {
            Name(n);
            if (v < 0) return Null();
            return Val(v);
        }

        public override string ToString() { return _sb.ToString(); }
    }
}

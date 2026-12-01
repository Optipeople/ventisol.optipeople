using System;
using System.Collections.Generic;
using System.Globalization;

namespace OptipeopleKmw
{
    /// <summary>One place a part can be: its location string and the node id prefix of its element record.</summary>
    sealed class SlotDef
    {
        public string Loc;
        public string Prefix;   // e.g. ns=3;s="DB_Daten_Transport"."Station"."Fahrwagen"[0]
        public string ScanNode { get { return Prefix + ".\"Scan_ID\""; } }
    }

    /// <summary>A named single value (state bit, counter, fill value, alarm word).</summary>
    sealed class ValueDef
    {
        public string Name;
        public string Node;
        public ValueDef(string name, string node) { Name = name; Node = node; }
    }

    /// <summary>
    /// Every node the collector reads, generated in code. Node ids are the Siemens symbolic ids exactly as in the
    /// survey CSV (context/KMW/Ventisol_OPC-UA_alle_data_2026-11-25.csv). Arrays in the PLC are 0-based; the
    /// location strings are 1-based.
    /// </summary>
    static class NodeMap
    {
        public const string Ns = "ns=3;s=";
        public const int Faecher = 47, FachPositions = 5, Stations = 4, StationPositions = 5, CarriageSlots = 5;
        public const int CompleteEntries = 30, CompleteFachs = 11;

        /// <summary>Members of the element record (section 7 of the findings), in reading order.</summary>
        public static readonly string[] RecordMembers =
        {
            "Scan_ID", "Auftrag", "Auftrag_Position", "Element_ID", "Anzahl_Fluegel", "Funktionsnummer", "Hoehe", "Breite", "Aufliegende_Seite"
        };

        /// <summary>Members of a Siemens DTL, read as separate (unquoted) nodes.</summary>
        public static readonly string[] DtlMembers = { "YEAR", "MONTH", "DAY", "HOUR", "MINUTE", "SECOND", "NANOSECOND" };

        public static readonly List<SlotDef> Slots = BuildSlots();
        public static readonly Dictionary<string, SlotDef> SlotByLoc = Index(Slots);
        /// <summary>Infeed, carriage, buffer carriage, stations (31): read every PollMs.</summary>
        public static readonly List<SlotDef> TransportSlots = Filter(false);
        /// <summary>The 235 buffer positions: read every BufferPollMs (README live check, point 8).</summary>
        public static readonly List<SlotDef> BufferSlots = Filter(true);
        /// <summary>PLC clock (UTC, runs ~204 s ahead at the live check), read with the lists.</summary>
        public static readonly string ClockDtl = Q("DB_Allgemein", "Betriebszeit", "Datum_Uhrzeit_DTL");
        public static readonly List<ValueDef> States = BuildStates();
        public static readonly List<ValueDef> Counters = BuildCounters();
        public static readonly ValueDef FillPercent = new ValueDef("Prozent_Belegt", Q("DB_Logik_HMI", "Logik", "Puffer_Fuellstand", "Prozent_Belegt"));
        public static readonly ValueDef FillFree = new ValueDef("Anzahl_freie_Faecher", Q("DB_Logik_HMI", "Logik", "Puffer_Fuellstand", "Anzahl_freie_Faecher"));
        public static readonly List<ValueDef> Alarms = BuildAlarms();

        /// <summary>ns=3;s="A"."B"."C"</summary>
        public static string Q(params string[] parts)
        {
            return Ns + "\"" + string.Join("\".\"", parts) + "\"";
        }

        static string I(int i) { return i.ToString(CultureInfo.InvariantCulture); }

        public static string Member(string prefix, string member) { return prefix + ".\"" + member + "\""; }

        /// <summary>DTL members are not quoted in the Siemens node id: ...."Zeitstempel".YEAR</summary>
        public static string DtlMember(string dtlNode, string member) { return dtlNode + "." + member; }

        static List<SlotDef> BuildSlots()
        {
            var list = new List<SlotDef>();
            string station = Q("DB_Daten_Transport", "Station");
            list.Add(new SlotDef { Loc = Loc.Infeed, Prefix = station + ".\"Eckenputzer\"" });
            for (int i = 0; i < CarriageSlots; i++)
                list.Add(new SlotDef { Loc = Loc.Carriage(i + 1), Prefix = station + ".\"Fahrwagen\"[" + I(i) + "]" });
            for (int i = 0; i < CarriageSlots; i++)
                list.Add(new SlotDef { Loc = Loc.BufferCarriage(i + 1), Prefix = station + ".\"Puffer_Fahrwagen\"[" + I(i) + "]" });
            for (int f = 0; f < Faecher; f++)
                for (int p = 0; p < FachPositions; p++)
                    list.Add(new SlotDef
                    {
                        Loc = Loc.Buffer(f + 1, p + 1),
                        Prefix = Q("DB_Puffer_Daten", "Puffer_1", "Fach") + "[" + I(f) + "].\"Position\"[" + I(p) + "]"
                    });
            for (int s = 0; s < Stations; s++)
                for (int p = 0; p < StationPositions; p++)
                    list.Add(new SlotDef
                    {
                        Loc = Loc.Station(s + 1, p + 1),
                        Prefix = station + ".\"Austransport\"[" + I(s) + "].\"Position\"[" + I(p) + "]"
                    });
            return list;
        }

        static List<SlotDef> Filter(bool buffer)
        {
            var l = new List<SlotDef>();
            foreach (SlotDef d in Slots) if (Loc.IsBuffer(d.Loc) == buffer) l.Add(d);
            return l;
        }

        static Dictionary<string, SlotDef> Index(List<SlotDef> slots)
        {
            var d = new Dictionary<string, SlotDef>(StringComparer.Ordinal);
            foreach (SlotDef s in slots) d[s.Loc] = s;
            return d;
        }

        /// <summary>
        /// The state set: operating mode, per-area fault, e-stop. DB_Status.*.Bereit is not used: it was False all the
        /// time at the live check, even while the line moved parts. Name = the node's path as in the CSV
        /// "path" column (DB name included).
        /// </summary>
        static List<ValueDef> BuildStates()
        {
            var list = new List<ValueDef>();
            foreach (string mode in new string[] { "Automatik", "Automatik_Notbetrieb", "Einrichten" })
                list.Add(new ValueDef("DB_Allgemein.Betriebsart_Anlage." + mode + ".Status.Aktiv",
                    Q("DB_Allgemein", "Betriebsart_Anlage", mode, "Status", "Aktiv")));
            foreach (string area in new string[] { "Gesamt", "Uebergabe", "Fahrwagen", "Puffer", "Ausgabe" })
                list.Add(new ValueDef("DB_Status." + area + ".Stoerung", Q("DB_Status", area, "Stoerung")));
            list.Add(new ValueDef("DB_HMI.Not_Halt.Allgemein", Q("DB_HMI", "Not_Halt", "Allgemein")));
            return list;
        }

        static List<ValueDef> BuildCounters()
        {
            var list = new List<ValueDef>();
            foreach (string m in new string[] { "Stueckzahl_Einzelelement_Gesamt", "Stueckzahl_Vollstaendiges Element_Gesamt" })
                list.Add(new ValueDef("DB_HMI.Produktionsdaten." + m, Q("DB_HMI", "Produktionsdaten", m)));
            return list;
        }

        /// <summary>Fault words Stör[0..40] (named Stoer[i] in our data) and warning words Warnung[0..15].</summary>
        static List<ValueDef> BuildAlarms()
        {
            var list = new List<ValueDef>();
            string baseNode = Q("DB_HMI_Meldungen", "Meldungen");
            for (int i = 0; i <= 40; i++)
                list.Add(new ValueDef("Stoer[" + I(i) + "]", baseNode + ".\"Stör\"[" + I(i) + "]"));
            for (int i = 0; i <= 15; i++)
                list.Add(new ValueDef("Warnung[" + I(i) + "]", baseNode + ".\"Warnung\"[" + I(i) + "]"));
            return list;
        }

        // ---- read every ListSeconds (the carriage job list is not read: its jobs live ~1 min, README live check 6) ----

        public static string CompleteEntry(int i) { return Q("DB_Puffer_Vollstaendige_Elemente", "Element") + "[" + I(i) + "]"; }

    }

    /// <summary>Location strings (README "Events the collector writes"). All indexes 1-based.</summary>
    static class Loc
    {
        public const string Infeed = "infeed";
        public const string Gone = "gone";

        static string I(int i) { return i.ToString(CultureInfo.InvariantCulture); }
        public static string Carriage(int n) { return "carriage:" + I(n); }
        public static string BufferCarriage(int n) { return "bcarriage:" + I(n); }
        public static string Buffer(int fach, int pos) { return "buffer:" + I(fach) + "." + I(pos); }
        public static string Station(int s, int pos) { return "station:" + I(s) + "." + I(pos); }

        public static bool IsBuffer(string loc) { return loc != null && loc.StartsWith("buffer:", StringComparison.Ordinal); }
        public static bool IsStation(string loc) { return loc != null && loc.StartsWith("station:", StringComparison.Ordinal); }

        /// <summary>Compartment number (1..47) of a buffer location, or -1.</summary>
        public static int Fach(string loc)
        {
            if (!IsBuffer(loc)) return -1;
            int dot = loc.IndexOf('.');
            int f;
            if (dot < 0 || !int.TryParse(loc.Substring(7, dot - 7), NumberStyles.Integer, CultureInfo.InvariantCulture, out f)) return -1;
            return f;
        }

        /// <summary>
        /// How far along the line a location is, used only to break a tie when one Scan_ID shows in several slots
        /// that all appeared at the same poll: station > buffer carriage > carriage > buffer > infeed.
        /// (Output route seen live: buffer:F.1 -> bcarriage:1 -> carriage:1 -> bcarriage:1 -> station:S.1, with the
        /// part in its buffer slot and in bcarriage:1 at the same time for ~10 s.)
        /// </summary>
        public static int Rank(string loc)
        {
            if (loc == null) return 0;
            if (loc.StartsWith("station:", StringComparison.Ordinal)) return 5;
            if (loc.StartsWith("bcarriage:", StringComparison.Ordinal)) return 4;
            if (loc.StartsWith("carriage:", StringComparison.Ordinal)) return 3;
            if (loc.StartsWith("buffer:", StringComparison.Ordinal)) return 2;
            if (loc == Infeed) return 1;
            return 0;
        }
    }
}

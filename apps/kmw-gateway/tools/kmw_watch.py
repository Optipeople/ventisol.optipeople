"""KMW live watch - READ ONLY.

Polls the KMW PLC once per second while the line is producing and logs every change of the part
slots (infeed, carriage, buffer carriage, 47x5 buffer, 4x5 output stations), line state, counters
and fill level. Also compares the PLC clock with the PC clock once a minute.

It only reads (OPC UA Read service). There is no write call anywhere in this file.

Run on the HMI PC with the portable Python + asyncua from the 2026-11-25 survey:
    & "$s\\runtime\\tools\\python.exe" -I kmw_watch.py --minutes 20 --out C:\\Users\\AS3000\\Documents
Output: kmw_watch_<time>.csv (changes), kmw_watch_<time>_clock.csv, kmw_watch_<time>_summary.txt
"""
import argparse
import asyncio
import datetime as dt
import os
import sys

from asyncua import Client, ua

URL = "opc.tcp://192.168.177.31:4840"


def nid(*parts):
    """Siemens symbolic node id from path parts; ints become [i]."""
    s = ""
    for p in parts:
        if isinstance(p, int):
            s += "[%d]" % p
        else:
            s += ("." if s else "") + '"%s"' % p
    return "ns=3;s=" + s


def slots():
    """(slot name, node id of its Scan_ID). Names use 1-based numbers."""
    out = [("infeed", nid("DB_Daten_Transport", "Station", "Eckenputzer", "Scan_ID"))]
    for i in range(5):
        out.append(("carriage:%d" % (i + 1), nid("DB_Daten_Transport", "Station", "Fahrwagen", i, "Scan_ID")))
    for i in range(5):
        out.append(("bcarriage:%d" % (i + 1), nid("DB_Daten_Transport", "Station", "Puffer_Fahrwagen", i, "Scan_ID")))
    for f in range(47):
        for p in range(5):
            out.append(("buffer:%d.%d" % (f + 1, p + 1),
                        nid("DB_Puffer_Daten", "Puffer_1", "Fach", f, "Position", p, "Scan_ID")))
    for s in range(4):
        for p in range(5):
            out.append(("station:%d.%d" % (s + 1, p + 1),
                        nid("DB_Daten_Transport", "Station", "Austransport", s, "Position", p, "Scan_ID")))
    return out


def others():
    out = []
    for area in ("Gesamt", "Uebergabe", "Fahrwagen", "Puffer", "Ausgabe"):
        for bit in ("Bereit", "Stoerung"):
            out.append(("state:%s.%s" % (area, bit), nid("DB_Status", area, bit)))
    out.append(("counter:parts_total", nid("DB_HMI", "Produktionsdaten", "Stueckzahl_Einzelelement_Gesamt")))
    out.append(("counter:elements_total", nid("DB_HMI", "Produktionsdaten", "Stueckzahl_Vollstaendiges Element_Gesamt")))
    out.append(("fill:percent", nid("DB_Logik_HMI", "Logik", "Puffer_Fuellstand", "Prozent_Belegt")))
    out.append(("fill:free", nid("DB_Logik_HMI", "Logik", "Puffer_Fuellstand", "Anzahl_freie_Faecher")))
    return out


CLOCK = [("YEAR", "YEAR"), ("MONTH", "MONTH"), ("DAY", "DAY"), ("HOUR", "HOUR"), ("MINUTE", "MINUTE"),
         ("SECOND", "SECOND")]


def clock_nodes():
    base = 'ns=3;s="DB_Allgemein"."Betriebszeit"."Datum_Uhrzeit_DTL".'
    return [base + m for _, m in CLOCK]


def empty(v):
    return v is None or str(v).strip() in ("", "0")


async def read_all(client, ids):
    """Read values in batches of 100. Bad status -> None."""
    vals = []
    for i in range(0, len(ids), 100):
        nodes = [ua.NodeId.from_string(x) for x in ids[i:i + 100]]
        params = ua.ReadParameters()
        for n in nodes:
            rv = ua.ReadValueId()
            rv.NodeId = n
            rv.AttributeId = ua.AttributeIds.Value
            params.NodesToRead.append(rv)
        results = await client.uaclient.read(params)
        for r in results:
            vals.append(r.Value.Value if r.StatusCode.is_good() and r.Value is not None else None)
    return vals


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--minutes", type=float, default=20)
    ap.add_argument("--interval", type=float, default=1.0)
    ap.add_argument("--out", default=os.path.expanduser("~\\Documents"))
    ap.add_argument("--url", default=URL)
    a = ap.parse_args()

    stamp = dt.datetime.now().strftime("%Y-%m-%d_%H%M%S")
    base = os.path.join(a.out, "kmw_watch_" + stamp)
    sl = slots()
    ot = others()
    names = [n for n, _ in sl] + [n for n, _ in ot]
    ids = [x for _, x in sl] + [x for _, x in ot]

    last = {}
    since = {}          # slot -> time its current Scan_ID arrived
    dwell = []          # (slot, scan, seconds) for parts that left a slot while we watched
    dup_polls = 0
    changes = 0
    polls = 0
    slow = 0
    end = dt.datetime.now() + dt.timedelta(minutes=a.minutes)

    with open(base + ".csv", "w", encoding="utf-8") as fc, open(base + "_clock.csv", "w", encoding="utf-8") as fk:
        fc.write("pc_time;name;old;new\n")
        fk.write("pc_local;pc_utc;plc_clock\n")
        async with Client(url=a.url, timeout=10) as client:
            next_clock = dt.datetime.now()
            while dt.datetime.now() < end:
                t0 = dt.datetime.now()
                vals = await read_all(client, ids)
                polls += 1
                now = dt.datetime.now()
                seen = {}
                for name, v in zip(names, vals):
                    v = "" if v is None else str(v).strip()
                    if name.split(":")[0] in ("infeed", "carriage", "bcarriage", "buffer", "station") and not empty(v):
                        seen.setdefault(v, []).append(name)
                    old = last.get(name)
                    if old is not None and old != v:
                        fc.write("%s;%s;%s;%s\n" % (now.isoformat(timespec="milliseconds"), name, old, v))
                        changes += 1
                        if name in since and not empty(old):
                            dwell.append((name, old, (now - since[name]).total_seconds()))
                    if old != v:
                        since[name] = now
                    last[name] = v
                if any(len(x) > 1 for x in seen.values()):
                    dup_polls += 1
                    for scan, where in seen.items():
                        if len(where) > 1:
                            fc.write("%s;DUPLICATE %s;%s;\n" % (now.isoformat(timespec="milliseconds"), scan, "+".join(where)))
                if now >= next_clock:
                    c = await read_all(client, clock_nodes())
                    plc = "%04d-%02d-%02d %02d:%02d:%02d" % tuple(int(x or 0) for x in c)
                    fk.write("%s;%s;%s\n" % (now.isoformat(timespec="seconds"),
                                             dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d %H:%M:%S"), plc))
                    fk.flush()
                    next_clock = now + dt.timedelta(minutes=1)
                fc.flush()
                took = (dt.datetime.now() - t0).total_seconds()
                if took > a.interval:
                    slow += 1
                await asyncio.sleep(max(0.0, a.interval - took))

    occupied = sum(1 for n, _ in sl if not empty(last.get(n)))
    with open(base + "_summary.txt", "w", encoding="utf-8") as fs:
        def w(s):
            print(s)
            fs.write(s + "\n")
        w("KMW watch %s, %d polls, %.0f min, %d changes" % (stamp, polls, a.minutes, changes))
        w("Polls slower than the interval: %d" % slow)
        w("Occupied slots at the end: %d" % occupied)
        w("Polls where one Scan_ID was in two slots at once: %d" % dup_polls)
        for area in ("infeed", "carriage", "bcarriage", "buffer", "station"):
            d = [x[2] for x in dwell if x[0].startswith(area + ":") or x[0] == area]
            if d:
                d.sort()
                w("%-10s parts left the slot: %4d  shortest %.1f s  median %.1f s  longest %.1f s"
                  % (area, len(d), d[0], d[len(d) // 2], d[-1]))
            else:
                w("%-10s no part left a slot while watching" % area)
        cleared = sum(1 for x in dwell if x[0].startswith("station:") and empty(last.get(x[0])))
        w("Station slots that are empty at the end after a part left: %d" % cleared)
        for n, _ in ot:
            w("%s = %s" % (n, last.get(n)))


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(1)

// DEV ONLY. Fake KMW S7-1500: an OPC UA server that serves every node of the 2026-11-25 survey CSV under
// ns=3 (http://www.siemens.com/simatic-s7-opcua) with the same string node ids, types and value_1.
// Security None, anonymous. Never install this on the production PC.
//
//   node fake-plc.js [--port 4840] [--csv <path>] [--simulate] [--tick 3000] [--dwell 20]
//                    [--token-lifetime 600000] [--buffer 8192]
//
// --simulate moves parts: Eckenputzer -> free Fach[i].Position[0] -> Austransport[s].Position[0] -> cleared,
// increments the DB_HMI.Produktionsdaten counters and updates DB_Logik_HMI.Logik.Puffer_Fuellstand.
"use strict";
const fs = require("fs");
const path = require("path");
const {
    OPCUAServer, Variant, DataType, NodeId, NodeIdType, MessageSecurityMode, SecurityPolicy, VariantArrayType
} = require("node-opcua");

// ---- options ----
const args = process.argv.slice(2);
function opt(name, def) {
    const i = args.indexOf(name);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
}
const port = parseInt(opt("--port", "4840"), 10);
const csvPath = opt("--csv", path.join(__dirname, "..", "..", "..", "..", "context", "KMW", "Ventisol_OPC-UA_alle_data_2026-11-25.csv"));
const simulate = args.includes("--simulate");
const tickMs = parseInt(opt("--tick", "3000"), 10);
const dwellMs = parseInt(opt("--dwell", "20"), 10) * 1000;
const tokenLifetime = parseInt(opt("--token-lifetime", "600000"), 10);
const bufferSize = parseInt(opt("--buffer", "8192"), 10);

// ---- CSV ----
// path;node_id;type;value_1;value_2;changed  (node_id quoted with doubled quotes, strings in single quotes)
function splitCsvLine(line) {
    const out = [];
    let cur = "", q = false;
    for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (q) {
            if (c === '"') {
                if (line[i + 1] === '"') { cur += '"'; i++; } else q = false;
            } else cur += c;
        } else if (c === '"') q = true;
        else if (c === ";") { out.push(cur); cur = ""; }
        else cur += c;
    }
    out.push(cur);
    return out;
}

// Survey type -> OPC UA built-in type (Siemens elementary types are subtypes of these on the real PLC).
const TYPES = {
    Boolean: DataType.Boolean, SByte: DataType.SByte, Byte: DataType.Byte, BYTE: DataType.Byte,
    Int16: DataType.Int16, UInt16: DataType.UInt16, WORD: DataType.UInt16, DATE: DataType.UInt16,
    UInt32: DataType.UInt32, DWORD: DataType.UInt32, TOD: DataType.UInt32, TIME: DataType.Int32,
    Double: DataType.Double, STRING: DataType.String, DT: DataType.Byte /* array of 8 */
};

function parseValue(type, text) {
    switch (type) {
        case "Boolean": return text === "True";
        case "STRING": return text.startsWith("'") && text.endsWith("'") && text.length >= 2 ? text.slice(1, -1) : text;
        case "Double": return parseFloat(text);
        case "DT": return Buffer.from(JSON.parse(text)); // "[38, 17, ...]"
        default: return parseInt(text, 10);
    }
}

const nodes = new Map(); // node id string (without ns=3;s=) -> { type, dataType, value, path }
const lines = fs.readFileSync(csvPath, "utf8").replace(/^﻿/, "").split(/\r?\n/);
let skipped = 0;
for (let n = 1; n < lines.length; n++) {
    if (!lines[n]) continue;
    const f = splitCsvLine(lines[n]);
    if (f.length < 4 || !f[1].startsWith("ns=3;s=") || !TYPES[f[2]]) { skipped++; continue; }
    nodes.set(f[1].substring(7), { type: f[2], dataType: TYPES[f[2]], value: parseValue(f[2], f[3]), path: f[0] });
}

function variantOf(e) {
    if (e.type === "DT") return new Variant({ dataType: DataType.Byte, arrayType: VariantArrayType.Array, value: e.value });
    return new Variant({ dataType: e.dataType, value: e.value });
}

// ---- simulation helpers ----
const MEMBERS = ["Anzahl_Fluegel", "Aufliegende_Seite", "Auftrag", "Auftrag_Position", "Breite", "Element_ID",
    "Funktionsnummer", "Hoehe", "Scan_ID"];
const ECK = '"DB_Daten_Transport"."Station"."Eckenputzer"';
const fach = (i, p) => `"DB_Puffer_Daten"."Puffer_1"."Fach"[${i}]."Position"[${p}]`;
const station = (s, p) => `"DB_Daten_Transport"."Station"."Austransport"[${s}]."Position"[${p}]`;
const HMI = '"DB_HMI"."Produktionsdaten".';
const FILL = '"DB_Logik_HMI"."Logik"."Puffer_Fuellstand".';

function get(id) { return nodes.get(id).value; }
function set(id, v) { nodes.get(id).value = v; }
function readRecord(slot) { const r = {}; for (const m of MEMBERS) r[m] = get(`${slot}."${m}"`); return r; }
function writeRecord(slot, r) { for (const m of MEMBERS) set(`${slot}."${m}"`, r[m]); }
function clearRecord(slot) {
    for (const m of MEMBERS) {
        const e = nodes.get(`${slot}."${m}"`);
        e.value = m === "Element_ID" ? "0" : e.dataType === DataType.String ? "" : 0;
    }
}
function occupied(slot) { const s = get(`${slot}."Scan_ID"`); return s !== "" && s !== "0"; }
function move(from, to) { writeRecord(to, readRecord(from)); clearRecord(from); }
function bump(id, by) { set(id, (get(id) + by) >>> 0); }

const since = new Map(); // slot -> time it was filled (initial parts count as filled at start)
let nextOrder = 70000, partInElement = 0;

function newPartAtInfeed() {
    if (partInElement === 0) nextOrder++;
    const frame = partInElement === 0;
    const h = 900 + Math.floor(Math.random() * 1400), w = 500 + Math.floor(Math.random() * 1000);
    writeRecord(ECK, {
        Anzahl_Fluegel: 1, Aufliegende_Seite: frame ? h : h - 60, Auftrag: String(nextOrder), Auftrag_Position: "1",
        Breite: frame ? w : w - 60, Element_ID: `${nextOrder}_1_001`, Funktionsnummer: frame ? 100 : 200,
        Hoehe: frame ? h : h - 60, Scan_ID: `0${nextOrder}010101${frame ? "02" : "12"}`
    });
    since.set(ECK, Date.now());
    partInElement = 1 - partInElement;
}

function updateFill() {
    let used = 0;
    for (let i = 0; i < 47; i++) {
        for (let p = 0; p < 5; p++) if (occupied(fach(i, p))) { used++; break; }
    }
    set(FILL + '"Anzahl_freie_Faecher"', 47 - used);
    set(FILL + '"Prozent_Belegt"', Math.round(used * 100 / 47));
}

function age(slot, now) { return now - (since.has(slot) ? since.get(slot) : startTime); }

function tick() {
    const now = Date.now();
    const log = [];
    // 1. station parts that have waited long enough leave the line
    for (let s = 0; s < 4; s++) {
        const slot = station(s, 0);
        if (occupied(slot) && age(slot, now) >= dwellMs) {
            log.push(`station ${s + 1} cleared (${get(slot + '."Scan_ID"')})`);
            clearRecord(slot);
            since.delete(slot);
        }
    }
    // 2. the oldest buffer part (Position[0]) that has waited long enough goes to a free station
    let oldest = -1;
    for (let i = 0; i < 47; i++) {
        const slot = fach(i, 0);
        if (occupied(slot) && age(slot, now) >= dwellMs && (oldest < 0 || age(slot, now) > age(fach(oldest, 0), now))) oldest = i;
    }
    // Rates alternate every 2 minutes (filling / draining) so the fill level moves.
    const filling = Math.floor(now / 120000) % 2 === 0;
    if (oldest >= 0 && Math.random() < (filling ? 0.4 : 0.9)) {
        const first = Math.floor(Math.random() * 4);
        for (let k = 0; k < 4; k++) {
            const s = (first + k) % 4;
            if (occupied(station(s, 0))) continue;
            const from = fach(oldest, 0), rec = readRecord(from);
            move(from, station(s, 0));
            since.delete(from);
            since.set(station(s, 0), now);
            if (rec.Funktionsnummer === 200 || rec.Funktionsnummer === 802) {
                bump(HMI + '"Stueckzahl_Vollstaendiges Element_Gesamt"', 1);
                bump(HMI + '"Stueckzahl_Vollstaendiges Element_Tag"', 1);
            }
            log.push(`Fach[${oldest}] -> station ${s + 1} (${rec.Scan_ID})`);
            break;
        }
    }
    // 3. the part at the corner cleaner goes into a free compartment, and a new part arrives
    if (occupied(ECK) && Math.random() < (filling ? 0.9 : 0.4)) {
        for (let i = 0; i < 47; i++) {
            if (occupied(fach(i, 0))) continue;
            const id = get(ECK + '."Scan_ID"');
            move(ECK, fach(i, 0));
            since.set(fach(i, 0), now);
            bump(HMI + '"Stueckzahl_Einzelelement_Gesamt"', 1);
            bump(HMI + '"Stueckzahl_Einzelelement_Tag"', 1);
            log.push(`Eckenputzer -> Fach[${i}] (${id})`);
            break;
        }
    }
    if (!occupied(ECK)) { newPartAtInfeed(); log.push(`new part ${get(ECK + '."Scan_ID"')} at Eckenputzer`); }
    updateFill();
    console.log(new Date().toISOString() + " " + log.join("; ") + ` | fill ${get(FILL + '"Prozent_Belegt"')}%`);
}

// ---- server ----
const startTime = Date.now();

async function main() {
    const server = new OPCUAServer({
        port,
        resourcePath: "",
        securityModes: [MessageSecurityMode.None],
        securityPolicies: [SecurityPolicy.None],
        allowAnonymous: true,
        defaultSecureTokenLifetime: tokenLifetime,
        transportSettings: {
            adjustTransportLimits: (hello) => ({
                receiveBufferSize: Math.min(hello.receiveBufferSize, bufferSize),
                sendBufferSize: Math.min(hello.sendBufferSize, bufferSize),
                maxMessageSize: hello.maxMessageSize,
                maxChunkCount: hello.maxChunkCount
            })
        },
        serverInfo: {
            applicationUri: "urn:SIMATIC.S7-1500.OPC-UA.Application:fake-plc",
            productUri: "kmw-fake-plc",
            applicationName: { text: "fake KMW S7-1500 (dev only)" }
        },
        buildInfo: { productName: "kmw-fake-plc", buildNumber: "1" },
        serverCapabilities: { maxSessions: 10, operationLimits: { maxNodesPerRead: 1000 } }
    });
    await server.initialize();
    const addressSpace = server.engine.addressSpace;
    // Same namespace indexes as the PLC: 2 = DI (placeholder here), 3 = Siemens.
    if (addressSpace.getNamespaceArray().length < 3) addressSpace.registerNamespace("http://opcfoundation.org/UA/DI/");
    const ns = addressSpace.registerNamespace("http://www.siemens.com/simatic-s7-opcua");
    if (ns.index !== 3) throw new Error("Siemens namespace got index " + ns.index + ", expected 3");

    const root = ns.addFolder(addressSpace.rootFolder.objects, {
        nodeId: new NodeId(NodeIdType.STRING, "DataBlocksGlobal", 3), browseName: "DataBlocksGlobal"
    });
    const dbFolders = new Map();
    for (const [id, e] of nodes) {
        const db = e.path.split(".")[0];
        let folder = dbFolders.get(db);
        if (!folder) {
            folder = ns.addFolder(root, { nodeId: new NodeId(NodeIdType.STRING, `"${db}"`, 3), browseName: db });
            dbFolders.set(db, folder);
        }
        ns.addVariable({
            componentOf: folder,
            nodeId: new NodeId(NodeIdType.STRING, id, 3),
            browseName: e.path.substring(db.length + 1) || e.path,
            dataType: e.dataType,
            valueRank: e.type === "DT" ? 1 : -1,
            minimumSamplingInterval: 100,
            accessLevel: "CurrentRead",
            userAccessLevel: "CurrentRead",
            value: { get: () => variantOf(e) }
        });
    }
    await server.start();
    console.log(`fake PLC: ${nodes.size} nodes (${skipped} CSV rows skipped), ${server.getEndpointUrl()}` +
        (simulate ? `, simulating (tick ${tickMs} ms, dwell ${dwellMs / 1000} s)` : ", static values") +
        `, token lifetime max ${tokenLifetime} ms, buffer ${bufferSize}`);
    let timer = null;
    if (simulate) timer = setInterval(tick, tickMs);
    const stop = async () => {
        if (timer) clearInterval(timer);
        console.log("fake PLC: stopping");
        await server.shutdown(0);
        process.exit(0);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
}

main().catch((e) => { console.error(e); process.exit(1); });

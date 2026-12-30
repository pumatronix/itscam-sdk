#!/usr/bin/env node
/*
 *  server.js -- a stand-in for the camera's web API, for the smoke tests.
 *
 *  Copyright (c) 2026 Pumatronix
 *
 *  Serves the few endpoints tests/smoke uses, with fixed answers the tests
 *  check exactly (see FIXTURES).  No dependencies: Node.js 16 or newer.
 *
 *    PORT=18080 node tests/standin/server.js
 *
 *  REST endpoints need the token POST /api/auth returns, as on the camera;
 *  CGI endpoints don't (configCgi.blockAPI defaults to false).  GET /health
 *  answers when the server is ready.  Every request is logged to stdout.
 *
 *  /api/statusws?format=telemetry is a WebSocket pushing the system telemetry
 *  document every PUSH_MS (default 200 ms; the camera pushes every 5 s).
 *
 *  The same API is served over TLS on TLS_PORT (default 18443), with the
 *  self-signed certificate in tls/: for 127.0.0.1 and localhost, valid for a
 *  century, and trusted by nobody.  A client must refuse it until it is told
 *  to trust tls/cert.pem.  The key is public: never use it for anything else.
 *
 *  BINARY_PORT (default 18060) speaks enough of the binary protocol to connect
 *  and to read and write some settings of the active profile and the snapshot
 *  crop, which start over with each connection.  As on the camera, a value of another type than the
 *  setting's (1 for true) is ignored, without an error.  Reading the path
 *  standin.lastWrite returns the data of the last write, as it was sent.
 */

"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const https = require("https");
const net = require("net");
const path = require("path");

// What the smoke tests expect, in every language
const FIXTURES = {
    username: "admin",
    password: "1234",
    token: "smoke-token",
    // A non-ASCII name catches a wrapper that doesn't decode UTF-8, and a
    // typed field after an optional one catches a struct layout mismatch
    profiles: [{ id: 3, name: "Câmera São João", active: true }],
    plate: "ABC1D23",
    // GET /api/system/telemetry, and every document the stream pushes
    telemetry: () => ({
        version: 1,
        timestamp: new Date().toISOString(),
        device: { model: "ITSCAM 450 LM", family: "itscam450", firmwareVersion: "v1.7.11" },
        health: {
            status: "warning",
            issues: [{ id: "storageFull", severity: "warning", message: "Disk almost full" }],
        },
        camera: { reachable: true, pipelineReady: true, profile: { id: 3, name: "Câmera São João" } },
        services: {},
        processing: null,
        flashTest: null,
    }),
};
const PUSH_MS = Number(process.env.PUSH_MS || 200);

// The smallest JPEG the SDK's comment parser accepts: SOI, COM, EOI
function snapshotJpeg() {
    const comment = Buffer.from(
        `Placa=${FIXTURES.plate};CoordPlaca=10x20,100x30;CorPlaca=0;OCRCountryCode=76`,
        "latin1");
    const length = Buffer.alloc(2);
    length.writeUInt16BE(comment.length + 2);
    return Buffer.concat([
        Buffer.from([0xff, 0xd8, 0xff, 0xfe]), length, comment,
        Buffer.from([0xff, 0xd9]),
    ]);
}

function sendJson(res, status, body) {
    const data = Buffer.from(JSON.stringify(body), "utf8");
    res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": data.length,
    });
    res.end(data);
}

function readBody(req) {
    return new Promise((resolve) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });
}

function authorized(req) {
    return req.headers.authorization === `Bearer ${FIXTURES.token}`;
}

async function handle(req, res) {
    const url = new URL(req.url, "http://standin");
    const route = `${req.method} ${url.pathname}`;

    if (route === "GET /health") return sendJson(res, 200, { ok: true });

    if (route === "POST /api/auth") {
        let body = {};
        try { body = JSON.parse(await readBody(req)); } catch (e) { /* 401 */ }
        const creds = body.params || body;
        if (creds.username === FIXTURES.username &&
            creds.password === FIXTURES.password) {
            return sendJson(res, 200, { token: FIXTURES.token });
        }
        return sendJson(res, 401, { message: "invalid credentials" });
    }

    if (route === "GET /api/snapshot.cgi") {
        const jpeg = snapshotJpeg();
        res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": jpeg.length });
        return res.end(jpeg);
    }

    if (url.pathname.startsWith("/api/")) {
        if (!authorized(req)) return sendJson(res, 401, { message: "Unauthorized" });
        if (route === "GET /api/image/profiles") {
            return sendJson(res, 200, FIXTURES.profiles);
        }
        if (route === "GET /api/system/telemetry") {
            return sendJson(res, 200, FIXTURES.telemetry());
        }
    }
    return sendJson(res, 404, { message: `no route for ${route}` });
}

function onRequest(req, res) {
    const started = Date.now();
    res.on("finish", () => {
        console.log(`${req.method} ${req.url} -> ${res.statusCode} (${Date.now() - started} ms)`);
    });
    handle(req, res).catch((e) => {
        console.error(e);
        if (!res.headersSent) sendJson(res, 500, { message: String(e) });
    });
}

const server = http.createServer(onRequest);
const tlsServer = https.createServer({
    key: fs.readFileSync(path.join(__dirname, "tls", "key.pem")),
    cert: fs.readFileSync(path.join(__dirname, "tls", "cert.pem")),
}, onRequest);

// --- WebSocket (RFC 6455, the parts the SDK uses) ---------------------------

function wsFrame(opcode, payload) {
    const len = payload.length;
    const header = len < 126 ? Buffer.from([0x80 | opcode, len])
        : len < 65536 ? Buffer.from([0x80 | opcode, 126, len >> 8, len & 0xff])
            : Buffer.concat([Buffer.from([0x80 | opcode, 127]),
                (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(len)); return b; })()]);
    return Buffer.concat([header, payload]);
}

// Client frames are masked; answers pings and closes, ignores the rest
function wsOnData(socket, state, chunk) {
    state.buf = Buffer.concat([state.buf, chunk]);
    for (;;) {
        const b = state.buf;
        if (b.length < 2) return;
        const opcode = b[0] & 0x0f;
        let len = b[1] & 0x7f, off = 2;
        if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
        const masked = (b[1] & 0x80) !== 0;
        if (b.length < off + (masked ? 4 : 0) + len) return;
        const mask = masked ? b.subarray(off, off + 4) : null;
        off += masked ? 4 : 0;
        const payload = Buffer.from(b.subarray(off, off + len));
        if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
        state.buf = b.subarray(off + len);
        if (opcode === 0x9) socket.write(wsFrame(0xa, payload));
        else if (opcode === 0x8) { socket.end(wsFrame(0x8, payload.subarray(0, 2))); return; }
    }
}

function upgrade(req, socket) {
    const url = new URL(req.url, "http://standin");
    const key = req.headers["sec-websocket-key"];
    const reject = (status, text) => {
        console.log(`GET ${req.url} (websocket) -> ${status}`);
        socket.end(`HTTP/1.1 ${status} ${text}\r\nContent-Length: 0\r\n\r\n`);
    };
    if (url.pathname !== "/api/statusws" || url.searchParams.get("format") !== "telemetry" || !key) {
        return reject(404, "Not Found");
    }
    if (!authorized(req)) return reject(401, "Unauthorized");
    const accept = crypto.createHash("sha1")
        .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n" +
        `Connection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    console.log(`GET ${req.url} (websocket) -> 101`);
    const state = { buf: Buffer.alloc(0) };
    const push = () => socket.write(wsFrame(0x1, Buffer.from(JSON.stringify(FIXTURES.telemetry()), "utf8")));
    push();
    const timer = setInterval(push, PUSH_MS);
    socket.on("data", (chunk) => wsOnData(socket, state, chunk));
    socket.on("close", () => clearInterval(timer));
    socket.on("error", () => clearInterval(timer));
}

server.on("upgrade", upgrade);
tlsServer.on("upgrade", upgrade);
// A client that refuses the certificate drops the handshake: not an error
tlsServer.on("tlsClientError", () => {});

// --- Binary protocol (the parts the smoke tests use) ------------------------

const OP_NACK = 1, OP_SET_EQUIP_CFGS = 520;

function crc16(data) {   // XMODEM
    let crc = 0;
    for (const byte of data) {
        crc ^= byte << 8;
        for (let i = 0; i < 8; i++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
    }
    return crc;
}

function withCrc(data) {
    const crc = Buffer.alloc(2);
    crc.writeUInt16BE(crc16(data));
    return Buffer.concat([data, crc]);
}

function binaryMessage(op, id, body) {
    const header = Buffer.alloc(11);
    header[0] = 0x66;
    header.writeUInt32BE(body.length, 1);
    header.writeUInt16BE(op, 5);
    header.writeUInt32BE(id, 7);
    return Buffer.concat([withCrc(header), body.length ? withCrc(body) : body]);
}

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

// The camera's rule (camera-hal, Value::fromJson): a setting keeps its type,
// and a value of another one, or an unknown setting, is dropped silently
function writeSettings(settings, data) {
    for (const [name, value] of Object.entries(data)) {
        if (isObject(settings[name]) && isObject(value)) writeSettings(settings[name], value);
        else if (!isObject(settings[name]) && typeof value === typeof settings[name]) settings[name] = value;
    }
}

// SET_EQUIP_CFGS: writes `data`, if any, and answers with what is at `path`
function equipConfigs(state, request) {
    const { path: target = "", data } = request;
    if (target === "standin.lastWrite") return state.lastWrite;
    let node = state.settings;
    for (const name of target.split(".")) node = isObject(node) ? node[name] : undefined;
    if (node === undefined) return {};
    if (isObject(data)) {
        state.lastWrite = data;
        if (isObject(node)) writeSettings(node, data);
    }
    return node;
}

const binaryServer = net.createServer((socket) => {
    const state = {
        lastWrite: null,
        settings: { equip: {
            currProfile: {
                trigger: { enabled: true, event: "motion", port: 1, minimumInterval: 200, threshold: 10.5 },
                exposure: {
                    level: { targetValue: 40.5 },
                    shutter: { automatic: true, fixedValue: 5000, minValue: 5, maxValue: 6000 },
                    gain: { automatic: true, fixedValue: 1, minValue: 2, maxValue: 3000 },
                    iris: { automatic: true, fixedValue: 1000 },
                },
            },
            misc: { snapshotCrop: { enable: false, mode: "static", x0: 0, y0: 0, x1: 0, y1: 0 } },
        } },
    };
    let buf = Buffer.alloc(0);
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 13) {
            const size = buf.readUInt32BE(1), op = buf.readUInt16BE(5), id = buf.readUInt32BE(7);
            const total = 13 + (size ? size + 2 : 0);
            if (buf.length < total) return;
            const body = buf.subarray(13, 13 + size);
            buf = buf.subarray(total);
            console.log(`binary op ${op} ${body}`);
            // Every other request succeeds, answered with what it asked for
            let answer = op === OP_NACK ? Buffer.alloc(0) : body;
            if (op === OP_SET_EQUIP_CFGS) {
                answer = Buffer.from(JSON.stringify(equipConfigs(state, JSON.parse(body.toString("utf8")))), "utf8");
            }
            socket.write(binaryMessage(op, id, answer));
        }
    });
});

const port = Number(process.env.PORT || 18080);
const tlsPort = Number(process.env.TLS_PORT || 18443);
const binaryPort = Number(process.env.BINARY_PORT || 18060);
const host = process.env.HOST || "0.0.0.0";
binaryServer.listen(binaryPort, host, () => {
    tlsServer.listen(tlsPort, host, () => {
        server.listen(port, host, () => {
            console.log(`stand-in listening on ${port} (TLS on ${tlsPort}, binary on ${binaryPort})`);
        });
    });
});

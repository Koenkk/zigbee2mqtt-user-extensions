import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import WebSocket from "ws";

import { IKEA, STRIP, WHITE, startExtension } from "./fake-z2m.mjs";

const FRAME_REQUEST = 0;
const FRAME_RESPONSE = 1;
const FRAME_NOTIFICATION = 3;
const CMD_SEND_UNICAST = 0x30;
const NTF_HELLO = 0x00;
const NTF_RECEIVED_APS = 0x10;
const NTF_SEND_CONFIRM = 0x11;
const NTF_APS_ACK_CONFIRM = 0x12;
const NTF_DEVICE_JOINED = 0x20;
const STATUS_OK = 0x00;
const STATUS_MALFORMED = 0x01;
const STATUS_UNKNOWN_COMMAND = 0x02;
const STATUS_INVALID_REQUEST = 0x03;
const SEND_FAILED = 0xe9;

/** Encode a SendUnicast request as hue-entertainment's Ziggurat client does. */
function sendUnicast(rid, { nwk, cluster = 0x0006, asdu = Buffer.from([0x00, 0x01, 0x00]), dstEp = 11, profile = 0x0104, apsAck = false, length } = {}) {
    const body = Buffer.alloc(23);
    body.writeUInt8(apsAck ? 0x02 : 0, 0);
    body.writeUInt16LE(nwk, 1);
    body.writeUInt16LE(profile, 11);
    body.writeUInt16LE(cluster, 13);
    body.writeUInt8(1, 15);
    body.writeUInt8(dstEp, 16);
    body.writeUInt8(30, 18);
    body.writeInt8(-2, 19);
    body.writeUInt16LE(length ?? asdu.length, 21);
    return Buffer.concat([frame(CMD_SEND_UNICAST, FRAME_REQUEST, rid), body, asdu]);
}

function frame(command, frameType, rid) {
    const header = Buffer.alloc(3);
    header.writeUInt8(command, 0);
    header.writeUInt16LE((rid << 2) | frameType, 1);
    return header;
}

function parse(data) {
    const word = data.readUInt16LE(1);
    return { command: data[0], frameType: word & 0x03, rid: word >> 2, body: data.subarray(3) };
}

/** A websocket client that queues every frame it receives. */
async function connect(url) {
    const ws = new WebSocket(url);
    const frames = [];
    const waiters = [];
    ws.on("message", (data) => {
        frames.push(parse(Buffer.from(data)));
        for (const waiter of waiters.splice(0)) waiter();
    });
    ws.on("error", () => {});
    await new Promise((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("close", () => reject(new Error("closed")));
    });
    const next = async (predicate, timeoutMs = 2000) => {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            const index = frames.findIndex(predicate);
            if (index >= 0) return frames.splice(index, 1)[0];
            if (Date.now() > deadline) throw new Error("no matching frame");
            await new Promise((resolve) => {
                waiters.push(resolve);
                setTimeout(resolve, 50);
            });
        }
    };
    return { ws, frames, next };
}

const closed = (ws) => new Promise((resolve) => (ws.readyState === WebSocket.CLOSED ? resolve(ws.closeCode) : ws.once("close", (code) => resolve(code))));

let running = [];
afterEach(async () => {
    for (const { extension } of running) await extension.stop();
    running = [];
});

async function start(mode, options) {
    const z2m = await startExtension(mode, options);
    running.push(z2m);
    return z2m;
}

for (const mode of ["zstack", "generic"]) {
    describe(`${mode} adapter`, () => {
        test("sends a Hello on connect", async () => {
            const z2m = await start(mode);
            const client = await connect(z2m.url);
            const hello = await client.next((f) => f.command === NTF_HELLO);
            assert.equal(hello.frameType, FRAME_NOTIFICATION);
            assert.deepEqual([...hello.body], [2, 1]);
            client.ws.close();
        });

        test("lists the Hue lights over HTTP", async () => {
            const z2m = await start(mode);
            const lights = await (await fetch(`http://127.0.0.1:${z2m.port}/devices`)).json();
            assert.deepEqual(lights, [
                { ieee: STRIP.ieee, nwk: STRIP.nwk, name: "Strip", model: "LST002", entertainment: true },
                { ieee: WHITE.ieee, nwk: WHITE.nwk, name: "White", model: "LWB010", entertainment: false },
            ]);
            assert.equal((await fetch(`http://127.0.0.1:${z2m.port}/other`)).status, 404);
        });

        test("sends a unicast to a Hue light and confirms it", async () => {
            const z2m = await start(mode);
            const client = await connect(z2m.url);
            const asdu = Buffer.from([0x00, 0x07, 0x00, 0x00, 0x00]);
            client.ws.send(sendUnicast(5, { nwk: STRIP.nwk, asdu, apsAck: true }));
            const response = await client.next((f) => f.command === CMD_SEND_UNICAST);
            assert.equal(response.frameType, FRAME_RESPONSE);
            assert.equal(response.rid, 5);
            assert.equal(response.body[0], STATUS_OK);
            assert.equal((await client.next((f) => f.command === NTF_SEND_CONFIRM && f.rid === 5)).body[0], 0);
            assert.equal((await client.next((f) => f.command === NTF_APS_ACK_CONFIRM && f.rid === 5)).body[0], 0);
            assert.equal(z2m.adapter.sent.length, 1);
            const sent = z2m.adapter.sent[0];
            assert.deepEqual([sent.nwk, sent.endpoint, sent.cluster], [STRIP.nwk, 11, 0x0006]);
            assert.deepEqual(sent.data, asdu);
            if (mode === "zstack") assert.equal(sent.transid, z2m.adapter.transaction, "takes herdsman's transaction id");
            client.ws.close();
        });

        test("reports a send the adapter could not deliver", async () => {
            const z2m = await start(mode);
            z2m.adapter.failSends = true;
            const client = await connect(z2m.url);
            client.ws.send(sendUnicast(6, { nwk: STRIP.nwk }));
            assert.equal((await client.next((f) => f.command === CMD_SEND_UNICAST)).body[0], STATUS_OK);
            assert.equal((await client.next((f) => f.command === NTF_SEND_CONFIRM)).body[0], SEND_FAILED);
            client.ws.close();
        });

        test("refuses anything but endpoint 11 of a Hue device", async () => {
            const z2m = await start(mode);
            const client = await connect(z2m.url);
            const cases = [
                { nwk: IKEA.nwk },
                { nwk: 0x7777 },
                { nwk: STRIP.nwk, dstEp: 1 },
                { nwk: STRIP.nwk, dstEp: 0 },
                { nwk: STRIP.nwk, profile: 0x0000 },
            ];
            for (const [rid, request] of cases.entries()) {
                client.ws.send(sendUnicast(rid + 1, request));
                const response = await client.next((f) => f.command === CMD_SEND_UNICAST && f.rid === rid + 1);
                assert.equal(response.body[0], STATUS_INVALID_REQUEST, JSON.stringify(request));
            }
            assert.deepEqual(z2m.adapter.sent, []);
            client.ws.close();
        });

        test("rejects malformed and unknown requests", async () => {
            const z2m = await start(mode);
            const client = await connect(z2m.url);
            client.ws.send(Buffer.concat([frame(CMD_SEND_UNICAST, FRAME_REQUEST, 1), Buffer.alloc(5)]));
            assert.equal((await client.next((f) => f.rid === 1)).body[0], STATUS_MALFORMED);
            client.ws.send(sendUnicast(2, { nwk: STRIP.nwk, length: 50 }));
            assert.equal((await client.next((f) => f.rid === 2)).body[0], STATUS_MALFORMED);
            client.ws.send(frame(0x01, FRAME_REQUEST, 4));
            assert.equal((await client.next((f) => f.rid === 4)).body[0], STATUS_UNKNOWN_COMMAND);
            assert.deepEqual(z2m.adapter.sent, []);
            client.ws.close();
        });

        test("forwards frames and announces from Hue lights only", async () => {
            const z2m = await start(mode);
            const client = await connect(z2m.url);
            await client.next((f) => f.command === NTF_HELLO);
            const payload = (nwk) => ({ address: nwk, clusterID: 0x0006, endpoint: 11, destinationEndpoint: 1, linkquality: 200, data: Buffer.from([0x18, 0x07, 0x01]), wasBroadcast: false });
            z2m.controller.adapter.emit("zclPayload", payload(IKEA.nwk));
            z2m.controller.adapter.emit("zclPayload", payload(STRIP.nwk));
            const received = await client.next((f) => f.command === NTF_RECEIVED_APS);
            assert.equal(received.body.readUInt16LE(0), STRIP.nwk);
            assert.equal(received.body.readUInt16LE(9), 0x0006);
            assert.equal(received.body[13], 200);
            assert.deepEqual(received.body.subarray(17), Buffer.from([0x18, 0x07, 0x01]));
            z2m.controller.emit("deviceAnnounce", { device: z2m.controller.getDeviceByIeeeAddr(IKEA.ieee) });
            z2m.controller.emit("deviceAnnounce", { device: z2m.controller.getDeviceByIeeeAddr(STRIP.ieee) });
            const joined = await client.next((f) => f.command === NTF_DEVICE_JOINED);
            assert.equal(joined.body.readUInt16LE(0), STRIP.nwk);
            assert.equal(Buffer.from(joined.body.subarray(2, 10)).reverse().toString("hex"), STRIP.ieee.slice(2));
            assert.equal(client.frames.filter((f) => f.command === NTF_RECEIVED_APS || f.command === NTF_DEVICE_JOINED).length, 0);
            client.ws.close();
        });
    });
}

describe("limits and safety", () => {
    test("disconnects hosts outside ALLOWED_CLIENTS", async () => {
        const z2m = await start("zstack", { allowedClients: ["10.0.0.0/8"] });
        await assert.rejects(connect(z2m.url));
        await assert.rejects(fetch(`http://127.0.0.1:${z2m.port}/devices`));
    });

    test("lets allowed hosts in", async () => {
        const z2m = await start("zstack", { allowedClients: ["127.0.0.1"] });
        const client = await connect(z2m.url);
        await client.next((f) => f.command === NTF_HELLO);
        assert.equal((await fetch(`http://127.0.0.1:${z2m.port}/devices`)).status, 200);
        client.ws.close();
    });

    test("refuses a third client", async () => {
        const z2m = await start("zstack");
        const first = await connect(z2m.url);
        const second = await connect(z2m.url);
        const third = await connect(z2m.url);
        assert.equal(await closed(third.ws), 1013);
        first.ws.close();
        second.ws.close();
    });

    // A payload over 100 bytes makes the frame bigger than maxPayload: the connection is closed.
    test("survives an oversized frame and keeps serving", async () => {
        const z2m = await start("zstack");
        const client = await connect(z2m.url);
        client.ws.send(Buffer.alloc(4096));
        await closed(client.ws);
        const again = await connect(z2m.url);
        again.ws.send(sendUnicast(1, { nwk: STRIP.nwk }));
        assert.equal((await again.next((f) => f.command === CMD_SEND_UNICAST)).body[0], STATUS_OK);
        again.ws.close();
    });

    test("fails start() cleanly when the port is taken", async () => {
        const z2m = await start("zstack");
        await assert.rejects(startExtension("zstack", { port: z2m.port }), /cannot listen/);
    });

    test("stops cleanly and closes its clients", async () => {
        const z2m = await startExtension("zstack");
        const client = await connect(z2m.url);
        await z2m.extension.stop();
        await closed(client.ws);
        await assert.rejects(fetch(`http://127.0.0.1:${z2m.port}/devices`));
    });
});

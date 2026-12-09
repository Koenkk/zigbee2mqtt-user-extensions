/**
 * A fake Zigbee2MQTT for the tests: a controller with a few devices and an adapter that
 * records what it is asked to send. Also loads the extension listening on 127.0.0.1.
 */

import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const EXTENSION = fileURLToPath(new URL("../hue_entertainment_bridge.mjs", import.meta.url));
export const STRIP = { ieee: "0x0017880108d2375c", nwk: 0x1234 };
export const WHITE = { ieee: "0x0017880100aabbcc", nwk: 0x2345 };
export const IKEA = { ieee: "0x84fd27fffe000001", nwk: 0x3456 };

function device(ieeeAddr, networkAddress, type, manufacturerName, modelID, name, eps) {
    return { ieeeAddr, networkAddress, type, manufacturerName, modelID, name, getEndpoint: (id) => (eps[id] ? { inputClusters: eps[id] } : undefined) };
}

const DEVICES = [
    device("0x00124b0000000000", 0x0000, "Coordinator", "", "", "", {}),
    device(STRIP.ieee, STRIP.nwk, "Router", "Signify Netherlands B.V.", "LST002", "Strip", { 11: [0x0006, 0xfc01] }),
    device(WHITE.ieee, WHITE.nwk, "Router", "Philips", "LWB010", "White", { 11: [0x0006] }),
    device(IKEA.ieee, IKEA.nwk, "Router", "IKEA of Sweden", "LED1836G9", "Ikea", { 1: [0x0006] }),
];

class FakeController extends EventEmitter {
    getDevicesIterator() {
        return DEVICES[Symbol.iterator]();
    }
    getDeviceByNetworkAddress(nwk) {
        return DEVICES.find((d) => d.networkAddress === nwk);
    }
    getDeviceByIeeeAddr(ieee) {
        return DEVICES.find((d) => d.ieeeAddr === ieee);
    }
}

class FakeZnp {
    constructor(adapter) {
        this.adapter = adapter;
        this.waiters = [];
        this.nextId = 1;
    }
    waitFor(type, subsystem, command, target, transid) {
        let resolve;
        const promise = new Promise((r) => (resolve = r));
        const waiter = { ID: this.nextId++, transid, resolve, cancel: () => {}, start: () => ({ promise }) };
        this.waiters.push(waiter);
        return waiter;
    }
    async request(subsystem, command, payload, waiterId) {
        this.adapter.sent.push({ path: "zstack", nwk: payload.dstaddr, endpoint: payload.destendpoint, cluster: payload.clusterid, transid: payload.transid, ack: payload.options === 0x10, data: Buffer.from(payload.data) });
        const waiter = this.waiters.find((w) => w.ID === waiterId);
        setImmediate(() => waiter.resolve({ payload: { status: this.adapter.failSends ? 0xe9 : 0, transid: waiter.transid } }));
    }
}

class FakeAdapter extends EventEmitter {
    constructor(zstack) {
        super();
        this.sent = [];
        this.failSends = false;
        if (zstack) {
            this.znp = new FakeZnp(this);
            this.transaction = 0;
            this.nextTransactionID = () => (this.transaction = (this.transaction % 255) + 1);
        }
    }
    async sendZclFrameToEndpoint(ieee, nwk, endpoint, frame) {
        this.sent.push({ path: "generic", nwk, endpoint, cluster: frame.cluster.ID, data: Buffer.from(frame.toBuffer()) });
        if (this.failSends) throw new Error("no ack");
    }
}

/** Return a free TCP port on 127.0.0.1. */
export function freePort() {
    return new Promise((resolve) => {
        const probe = net.createServer().listen(0, "127.0.0.1", () => {
            const { port } = probe.address();
            probe.close(() => resolve(port));
        });
    });
}

/**
 * Start the extension on a fake Zigbee2MQTT.
 *
 * @param {"zstack"|"generic"} mode Adapter path to exercise.
 * @param {{allowedClients?: string[], port?: number}} options Overrides of the file's settings.
 */
export async function startExtension(mode, { allowedClients = [], port } = {}) {
    const listenPort = port ?? (await freePort());
    const source = readFileSync(EXTENSION, "utf8")
        .replace(/^const PORT = \d+;/m, `const PORT = ${listenPort};`)
        .replace(/^const HOST = "[^"]*";/m, 'const HOST = "127.0.0.1";')
        .replace(/^const ALLOWED_CLIENTS = \[\];/m, `const ALLOWED_CLIENTS = ${JSON.stringify(allowedClients)};`);
    const copy = path.join(mkdtempSync(path.join(tmpdir(), "hue-z2m-")), "extension.mjs");
    writeFileSync(copy, source);
    // The copy lives outside the repo: the extension then resolves "ws" from the working directory.
    const { default: Extension } = await import(pathToFileURL(copy).href);
    const controller = new FakeController();
    controller.adapter = new FakeAdapter(mode === "zstack");
    const zigbee = {
        zhController: controller,
        resolveEntity: (ieee) => {
            const found = DEVICES.find((d) => d.ieeeAddr === ieee);
            return found?.name ? { name: found.name } : undefined;
        },
    };
    const logs = [];
    const logger = Object.fromEntries(["debug", "info", "warning", "error"].map((level) => [level, (msg) => logs.push(`${level}: ${msg}`)]));
    const extension = new Extension(zigbee, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, logger);
    await extension.start();
    return { extension, controller, adapter: controller.adapter, logs, port: listenPort, url: `ws://127.0.0.1:${listenPort}` };
}

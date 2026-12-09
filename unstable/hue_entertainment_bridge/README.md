# hue_entertainment_bridge

Streams Hue Entertainment frames to Philips Hue lights paired with Zigbee2MQTT, without a Hue bridge. It is the Zigbee2MQTT side of [`hue-entertainment`](https://github.com/music-assistant/hue-entertainment), the Python library behind Music Assistant's **Hue Lights Sync** plugin, which syncs Hue lights to music.

## What this extension does

- opens a websocket on port 9999 that speaks the small part of [Ziggurat](https://github.com/zigpy/ziggurat)'s protocol `hue-entertainment` uses with ZHA (Hello, SendUnicast, ReceivedAps, DeviceJoined), so the library streams to Zigbee2MQTT exactly as it does to ZHA
- sends the library's frames to the Hue lights as unicasts, and passes their answers and announces back
- serves `GET /devices` on the same port: the Hue lights with their current network address, and `"entertainment": true` for those that support streaming (cluster `0xFC01` on endpoint 11)

## What it does not do

- it sends nothing to a device that is not a Philips/Signify light, and nothing outside endpoint 11 of those lights: no ZDO, no broadcast, no group, nothing that changes the coordinator or the network
- it does not publish anything on MQTT and does not change how Zigbee2MQTT handles the lights; when a stream stops, the library puts the lights back in the state it found them in
- it does not authenticate or encrypt the websocket: restrict it with `ALLOWED_CLIENTS` and do not expose port 9999 outside your network

## Configuration

Edit the constants at the top of `hue_entertainment_bridge.mjs`:

```js
const PORT = 9999;           // websocket and GET /devices
const HOST = "0.0.0.0";      // address to listen on
const ALLOWED_CLIENTS = [];  // e.g. ["192.168.1.49"] or ["192.168.1.0/24"]
```

Set `ALLOWED_CLIENTS` to the address of the machine that streams (the Music Assistant server). Hosts outside the list are disconnected before anything they send is read, and `/devices` refuses them. While the list is empty, any host may connect and the extension logs a warning.

## Installation

1. Make sure `advanced.enable_external_js: true` is set (see the Zigbee2MQTT docs on external extensions).
2. In the Zigbee2MQTT web UI go to **Settings → Dev console → External extensions**.
3. Create a new extension named `hue_entertainment_bridge.mjs`, paste the contents of the file (after setting `ALLOWED_CLIENTS`), save. You can also copy the file to `data/external_extensions/`.
4. The log shows `[hue-entertainment] listening on ws://0.0.0.0:9999, adapter path: Z-Stack (native)`.
5. From the streaming machine, `curl http://<zigbee2mqtt host>:9999/devices` lists your Hue lights.

In Docker, publish the port (`-p 9999:9999`). Then, in Music Assistant, add **Hue Lights Sync**, choose **Zigbee2MQTT** and enter the address of the machine that runs Zigbee2MQTT.

## Limits and safety

- 2 clients at a time, 16 sends in flight and 100 sends per second (burst 100) per connection, well above what the library uses; extra sends are confirmed as failed without going on air
- frames over 126 bytes close the connection
- every emitter has an `error` listener: a bad client never takes Zigbee2MQTT down, and a busy port makes the extension fail to start while Zigbee2MQTT runs on

## Adapters

- **Z-Stack** (e.g. Sonoff ZBDongle-P): frames go out as raw `AF.dataRequest`s, without herdsman's queue or retries, as a real-time stream needs, with transaction ids taken from herdsman's own counter. Tested on Zigbee2MQTT 2.14: 11 Hue lights listed, a Lightstrip Plus synced to music over long evenings with no effect on the rest of the network.
- **Other adapters** (EmberZNet, deCONZ, …): a generic path through herdsman (`sendZclFrameToEndpoint`). Not tested on hardware yet; reports welcome.

## Trade-offs and risks

The Z-Stack path calls the adapter's `znp` object directly, which is not a public API. If a future Zigbee2MQTT or herdsman release changes it, streaming on Z-Stack may stop working until the extension is updated; the rest of Zigbee2MQTT is not affected.

## Tests

```bash
npm install
npm test
```

The tests run the extension against a fake Zigbee2MQTT, on both adapter paths.

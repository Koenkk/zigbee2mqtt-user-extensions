const test = require('node:test');
const assert = require('node:assert/strict');
const ControlsExposer = require('../controls-exposer');

for (const api of ['legacy', 'current']) {
    for (const baseTopic of ['zigbee2mqtt', 'home/zigbee']) {
        test(`discovery uses ${baseTopic} with the ${api} MQTT API`, () => {
            const published = [];
            let onDeviceMessage;
            const mqtt = {
                publish(topic, payload, options = {}, legacyBaseTopic = baseTopic) {
                    const base = api === 'legacy' ? legacyBaseTopic : (options.baseTopic ?? baseTopic);
                    published.push({topic: `${base}/${topic}`, payload});
                },
            };
            const device = {
                zh: {_ieeeAddr: '0x1234'},
                definition: {vendor: 'MiBoxer', model: 'FUT089Z'},
            };
            const eventBus = {
                onDeviceAnnounce() {},
                onDeviceMessage(owner, callback) { onDeviceMessage = callback; },
            };
            const zigbee = {devicesIterator: () => [device]};
            const settings = {get: () => ({mqtt: {base_topic: baseTopic}})};
            const extension = new ControlsExposer(
                zigbee, mqtt, null, null, eventBus, null, null, null, settings, {info() {}},
            );

            extension.start();
            assert.equal(published.length, 19);
            const sensorTopics = new Set();
            for (const message of published) {
                assert.ok(message.topic.startsWith('homeassistant/'));
                const config = JSON.parse(message.payload);
                if (config.topic) {
                    assert.equal(config.topic, `${baseTopic}/0x1234/action`);
                } else {
                    sensorTopics.add(config.state_topic);
                }
            }
            assert.deepEqual(sensorTopics, new Set(['brightness', 'color_temp', 'rgb'].map(
                name => `${baseTopic}/0x1234/${name}`,
            )));

            onDeviceMessage({device, type: 'commandOn', groupID: 101, cluster: 'genOnOff'});
            const action = published.at(-1);
            assert.deepEqual(action, {topic: `${baseTopic}/0x1234/action`, payload: 'button_group_1_on'});
            onDeviceMessage({device, type: 'commandMoveToLevel', groupID: 101, cluster: 'genLevelCtrl', data: {level: 100}});
            assert.equal(published.at(-1).topic, `${baseTopic}/0x1234/brightness`);
            onDeviceMessage({device, type: 'commandMoveToColorTemp', groupID: 101, cluster: 'lightingColorCtrl', data: {colortemp: 300}});
            assert.equal(published.at(-1).topic, `${baseTopic}/0x1234/color_temp`);
        });
    }
}

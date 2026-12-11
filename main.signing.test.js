'use strict';

const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { mock } = require('node:test');
const { setImmediate: flush } = require('node:timers/promises');
const proxyquire = require('proxyquire').noCallThru();

const createAdapter = proxyquire('./main.js', {
    '@iobroker/adapter-core': { Adapter: EventEmitter },
    ip: { address: () => '127.0.0.1' },
});
const defaults = require('./io-package.json').native;
const home1 = '192.0.2.1';
const home2 = '192.0.2.2';
const legacy = '192.0.2.3';
const port = 38899;
// Public test vector from pywizlight PR #216. Neither fixture key is a real home key.
const key1 = '00112233445566778899aabbccddeeff';
const key2 = 'ABCDEF0123456789ABCDEF0123456789';
const timestamp = 1790441723;

function fixture(config = {}) {
    const adapter = createAdapter({});
    const logs = [];
    const warnings = [];
    const sends = [];
    const timers = [];
    const readbacks = [];
    const delays = [];
    const updates = [];
    const log = value => logs.push(value);
    adapter.log = {
        warn: value => {
            warnings.push(value);
            log(value);
        },
        debug: log,
        error: log,
        info: log,
    };
    adapter.config = {
        ...defaults,
        udpSigningKey: key1,
        udpSigningKey2: key2,
        devices: [
            { active: true, ip: home1, name: 'Home 1', signingHome: 'home1' },
            { active: true, ip: home2, name: 'Home 2', signingHome: 'home2' },
            { active: true, ip: legacy, name: 'Legacy', signingHome: 'unsigned' },
        ],
        ...config,
    };
    for (const device of adapter.config.devices) {
        adapter.MESSAGEQUEUE[device.ip] = {};
    }
    adapter.getIP = async address => address;
    adapter.SOCKETS[port] = {
        close() {},
        send(buffer, offset, length, targetPort, address, callback) {
            assert.equal(targetPort, port);
            sends.push({ address, wire: buffer.subarray(offset, offset + length).toString() });
            callback(null);
        },
    };
    adapter.setTimeout = (callback, delay) => {
        if (delay === 200) {
            readbacks.push(callback);
        } else {
            timers.push(callback);
            delays.push(delay);
        }
        return timers.length + readbacks.length;
    };
    adapter.clearTimeout = () => {};
    const updateStates = adapter.WIZ__UPDATE_STATES.bind(adapter);
    adapter.WIZ__UPDATE_STATES = (address, values) => updates.push({ address, ...values });
    const receive = (reply, address = home1, sourcePort = port) => {
        adapter.WIZ__RECEIVE_MESSAGE(Buffer.from(JSON.stringify(reply)), { address, port: sourcePort });
    };
    return { adapter, logs, warnings, sends, timers, readbacks, delays, updates, receive, updateStates };
}

function signedWire(params, key = key1, sigTs = timestamp) {
    const signedParams = { ...params, sigTs };
    const hmac = createHmac('sha256', Buffer.from(key, 'hex')).update(JSON.stringify(signedParams)).digest('base64');
    return JSON.stringify({ method: 'setPilot', env: 'pro', params: signedParams, hmac });
}

/** @param {Record<string, unknown>} [payload] */
function signedReply(kind = 'result', payload = { success: true }, sigTs = timestamp, key = key1) {
    const body = { ...payload, sigTs };
    const hmac = createHmac('sha256', Buffer.from(key, 'hex')).update(JSON.stringify(body)).digest('base64');
    return { method: 'setPilot', env: 'pro', [kind]: body, hmac };
}

describe('WiZ signed UDP writes', () => {
    let now;

    beforeEach(() => {
        now = timestamp * 1000 + 999;
        mock.method(Date, 'now', () => now);
        mock.method(performance, 'now', () => now - timestamp * 1000);
    });

    afterEach(() => mock.restoreAll());

    it('sends scene 201 in a signed write and publishes it from the readback', async () => {
        const f = fixture();
        const sceneState = '192_0_2_1.led.sceneId';
        const states = new Map();
        f.adapter.WIZ__UPDATE_STATES = f.updateStates;
        f.adapter.setState = (id, state) => states.set(id, state);

        f.adapter.onStateChange(`signifylights.0.${sceneState}`, { val: 201, ack: false });
        await flush();
        assert.equal(f.sends[0].wire, signedWire({ sceneid: 201 }));
        f.receive(signedReply());
        assert.equal(states.has(sceneState), false);

        now += 200;
        f.readbacks[0]();
        await flush();
        assert.equal(JSON.parse(f.sends.at(-1).wire).method, 'getPilot');
        f.receive({ method: 'getPilot', result: { sceneId: 201 } });
        assert.deepEqual(states.get(sceneState), { val: 201, ack: true });
    });

    it('switches from a white-only report with one RGB channel and preserves the new companions', async () => {
        const f = fixture();
        f.adapter.WIZ__GETPILOT(home1);
        await flush();
        const white = { sceneId: 0, temp: 2700, w: 80, c: 30, state: false, dimming: 55 };
        f.receive({ method: 'getPilot', result: white });

        f.adapter.onStateChange('signifylights.0.192_0_2_1.led.g', { val: 40, ack: false });
        f.adapter.onStateChange('signifylights.0.192_0_2_1.led.r', { val: 100, ack: false });
        await flush();
        assert.deepEqual(f.sends.slice(1).map(({ wire }) => wire), [signedWire({ r: 0, g: 40, b: 0 })]);
        assert.deepEqual(f.updates, [{ address: home1, ...white }]);

        f.receive(signedReply());
        await flush();
        assert.equal(f.sends.at(-1).wire, signedWire({ r: 100, g: 40, b: 0 }));
        assert.deepEqual(f.updates.at(-1), { address: home1, online: true });
    });

    it('restores remembered RGB after white transitions without remembering a rejected write', async () => {
        const f = fixture();
        f.adapter.WIZ__GETPILOT(home1);
        await flush();
        f.receive({ method: 'getPilot', result: { sceneId: 0, r: 100, g: 40, b: 1 } });

        f.adapter.WIZ__SET_COLORTEMP(home1, 3200);
        f.adapter.WIZ__SET_COLOR(home1, 'b', 200);
        await flush();
        assert.equal(f.sends.at(-1).wire, signedWire({ temp: 3200 }));
        f.receive(signedReply());
        await flush();
        assert.equal(f.sends.at(-1).wire, signedWire({ r: 100, g: 40, b: 200 }));
        f.receive(signedReply());

        f.adapter.WIZ__SET_COLOR_RGB(home1, [1, 2, 3]);
        await flush();
        f.receive(signedReply('error', { code: -32602 }));
        f.adapter.WIZ__GETPILOT(home1);
        await flush();
        f.receive({ method: 'getPilot', result: { sceneId: 0, w: 90, c: 10 } });
        assert.equal(f.updates.at(-1).rgb, undefined);
        f.adapter.WIZ__SET_COLOR(home1, 'g', 25);
        await flush();
        assert.equal(f.sends.at(-1).wire, signedWire({ r: 100, g: 25, b: 200 }));
    });

    it('switches from Ocean with a single RGB channel and no remembered color', async () => {
        const f = fixture({ polling_intervall: 0, register_devices: false });
        const sceneState = 'signifylights.0.192_0_2_1.led.sceneId';
        f.adapter.onStateChange(sceneState, { val: 1, ack: false });
        f.adapter.onStateChange('signifylights.0.192_0_2_1.led.r', { val: 100, ack: false });
        await flush();
        assert.deepEqual(f.sends.map(({ wire }) => wire), [signedWire({ sceneid: 1 })]);
        f.receive(signedReply());
        await flush();
        assert.equal(f.sends.at(-1).wire, signedWire({ r: 100, g: 0, b: 0 }));
        assert.equal(f.sends.length, 2);
        assert.ok(f.updates.every(update => update.online === true));
        f.receive(signedReply());
        assert.ok(f.updates.every(update => update.online === true));
        now += 200;
        f.readbacks[0]();
        f.receive({ method: 'getPilot', result: { sceneId: 0, r: 100, g: 0, b: 0 } });
        assert.equal(f.updates.at(-1).sceneId, 0);
        assert.deepEqual(f.updates.at(-1).rgb, [100, 0, 0]);
    });

    it('switches from Ocean with a cold white channel and no remembered white pair', async () => {
        const f = fixture({ polling_intervall: 0, register_devices: false });
        f.adapter.onStateChange('signifylights.0.192_0_2_1.led.sceneId', { val: 1, ack: false });
        f.adapter.onStateChange('signifylights.0.192_0_2_1.led.c', { val: 100, ack: false });
        f.adapter.onStateChange('signifylights.0.192_0_2_1.led.w', { val: 25, ack: false });
        await flush();
        assert.deepEqual(f.sends.map(({ wire }) => wire), [signedWire({ sceneid: 1 })]);
        f.receive(signedReply());
        await flush();
        assert.equal(f.sends.at(-1).wire, signedWire({ w: 0, c: 100 }));
        f.receive(signedReply());
        await flush();
        assert.equal(f.sends.at(-1).wire, signedWire({ w: 25, c: 100 }));
        f.receive(signedReply());
        assert.ok(f.updates.every(update => update.online === true));
        now += 200;
        f.readbacks[0]();
        f.receive({ method: 'getPilot', result: { sceneId: 0, w: 25, c: 100 } });
        assert.deepEqual(f.updates.at(-1), { address: home1, sceneId: 0, w: 25, c: 100 });
    });

    it('keeps the active scene and reads back channel states when an individual zero would send all zeros', async () => {
        for (const [channel, reportedValue] of [
            ['r', 80],
            ['c', 0],
        ]) {
            const f = fixture({ polling_intervall: 0, register_devices: false });
            const states = new Map();
            f.adapter.WIZ__UPDATE_STATES = f.updateStates;
            f.adapter.setState = (id, value) => states.set(id, value);
            if (channel === 'c') {
                f.adapter.WIZ__GETPILOT(home1);
                await flush();
                f.receive({ method: 'getPilot', result: { sceneId: 0, r: 90, g: 25, b: 0 } });
            }
            f.adapter.WIZ__GETPILOT(home1);
            await flush();
            f.receive({ method: 'getPilot', result: { sceneId: 1, [channel]: 42 } });

            const state = `192_0_2_1.led.${channel}`;
            const requested = { val: 0, ack: false };
            const sentBeforeEdit = f.sends.length;
            states.set(state, requested);
            f.adapter.onStateChange(`signifylights.0.${state}`, requested);
            await flush();
            assert.equal(f.sends.length, sentBeforeEdit);
            assert.deepEqual(states.get(state), requested);
            assert.equal(f.readbacks.length, 1);

            now += 200;
            f.readbacks[0]();
            f.receive({ method: 'getPilot', result: { sceneId: 1, [channel]: reportedValue } });
            assert.deepEqual(f.sends.slice(sentBeforeEdit).map(({ wire }) => JSON.parse(wire).method), ['getPilot']);
            assert.deepEqual(states.get(state), { val: reportedValue, ack: true });
            assert.deepEqual(states.get('192_0_2_1.led.sceneId'), { val: 1, ack: true });
            assert.deepEqual(states.get('192_0_2_1.led.g'), channel === 'c' ? { val: 25, ack: true } : undefined);
        }
    });

    it('sends zero channel values with a nonzero scene companion or while already static', async () => {
        for (const { channel, previous, expected, fromScene } of [
            { channel: 'r', previous: { r: 120, g: 25, b: 0 }, expected: { r: 0, g: 25, b: 0 }, fromScene: true },
            { channel: 'c', previous: { w: 60, c: 25 }, expected: { w: 60, c: 0 }, fromScene: true },
            { channel: 'r', previous: { r: 120, g: 0, b: 0 }, expected: { r: 0, g: 0, b: 0 }, fromScene: false },
            { channel: 'c', previous: { w: 0, c: 25 }, expected: { w: 0, c: 0 }, fromScene: false },
        ]) {
            const f = fixture();
            f.adapter.WIZ__GETPILOT(home1);
            await flush();
            f.receive({ method: 'getPilot', result: { sceneId: 0, ...previous } });
            if (fromScene) {
                f.adapter.WIZ__GETPILOT(home1);
                await flush();
                f.receive({ method: 'getPilot', result: { sceneId: 1 } });
            }
            f.adapter.onStateChange(`signifylights.0.192_0_2_1.led.${channel}`, { val: 0, ack: false });
            await flush();
            assert.equal(f.sends.at(-1).wire, signedWire(expected));
            f.receive(signedReply());
            assert.equal(f.readbacks.length, 1);
        }
    });

    it('reads back an authenticated color rejection without applying it or running a dependent edit', async () => {
        const f = fixture({ polling_intervall: 0, register_devices: false });
        const states = new Map();
        f.adapter.WIZ__UPDATE_STATES = f.updateStates;
        f.adapter.setState = (id, value) => states.set(id, value);
        f.adapter.WIZ__GETPILOT(home1);
        await flush();
        f.receive({ method: 'getPilot', result: { sceneId: 1, r: 60 } });

        const state = '192_0_2_1.led.r';
        const requested = { val: 100, ack: false };
        states.set(state, requested);
        f.adapter.onStateChange(`signifylights.0.${state}`, requested);
        f.adapter.onStateChange('signifylights.0.192_0_2_1.led.g', { val: 100, ack: false });
        await flush();
        assert.equal(f.sends.at(-1).wire, signedWire({ r: 100, g: 0, b: 0 }));
        f.adapter.WIZ__GETPILOT(home1);
        await flush();
        f.receive(signedReply('error', { code: -32600 }, timestamp, key2));
        assert.equal(f.readbacks.length, 0);

        f.receive(signedReply('error', { code: -32600 }));
        await flush();
        assert.equal(f.sends.length, 3);
        assert.match(f.logs.join(), /prerequisite did not succeed/);
        f.receive({ method: 'getPilot', result: { sceneId: 0, r: 100 } });
        assert.deepEqual(states.get(state), requested);

        now += 200;
        f.readbacks[0]();
        f.receive({ method: 'getPilot', result: { sceneId: 1, r: 0 } });
        assert.deepEqual(states.get(state), { val: 0, ack: true });
        assert.deepEqual(states.get('192_0_2_1.led.sceneId'), { val: 1, ack: true });
    });

    it('retains the last static RGB and white companion when a white edit leaves a scene', async () => {
        const f = fixture();
        const rgb = { r: 90, g: 20, b: 0 };
        const animation = { r: 0, g: 240, b: 99, w: 10, c: 200 };
        f.adapter.WIZ__GETPILOT(home1);
        await flush();
        f.receive({ method: 'getPilot', result: { sceneId: 0, ...rgb, w: 80, c: 30 } });
        f.adapter.WIZ__GETPILOT(home1);
        await flush();
        f.receive({ method: 'getPilot', result: { speed: 80, ...animation } });
        f.adapter.WIZ__SET_SCENE(home1, 1);
        await flush();
        f.receive(signedReply());
        now += 200;
        f.readbacks[0]();
        f.receive({ method: 'getPilot', result: animation });

        f.adapter.onStateChange('signifylights.0.192_0_2_1.led.c', { val: 100, ack: false });
        await flush();
        const mixed = { ...rgb, w: 80, c: 100 };
        assert.equal(f.sends.at(-1).wire, signedWire(mixed, key1, timestamp + 1));
        f.receive(signedReply('result', { success: true }, timestamp + 1));
        now += 200;
        f.readbacks[1]();
        f.receive({ method: 'getPilot', result: { sceneId: 0, ...mixed } });
        assert.equal(f.updates.at(-1).sceneId, 0);
        assert.deepEqual(f.updates.at(-1).rgb, [90, 20, 0]);
    });

    it('uses the last static white pair for a warm white edit during a scene', async () => {
        const f = fixture();
        f.adapter.WIZ__GETPILOT(home1);
        await flush();
        f.receive({ method: 'getPilot', result: { sceneId: 0, temp: 3400, w: 80, c: 30 } });
        f.adapter.WIZ__SET_SCENE(home1, 1);
        await flush();
        f.receive(signedReply());
        now += 200;
        f.readbacks[0]();
        // Animation reports can include all the color channels without repeating the scene.
        f.receive({ method: 'getPilot', result: { r: 0, g: 240, b: 99, w: 10, c: 200 } });
        f.adapter.onStateChange('signifylights.0.192_0_2_1.led.w', { val: 100, ack: false });
        await flush();
        assert.equal(f.sends.at(-1).wire, signedWire({ w: 100, c: 30 }, key1, timestamp + 1));
    });

    it('uses the last static RGB for scene channel edits even when animation reports omit the scene', async () => {
        const f = fixture();
        f.adapter.WIZ__GETPILOT(home1);
        await flush();
        f.receive({ method: 'getPilot', result: { sceneId: 0, r: 255, g: 11, b: 20 } });
        f.adapter.WIZ__SET_SCENE(home1, 1);
        await flush();
        f.receive(signedReply());
        now += 200;
        f.readbacks[0]();
        f.receive({ method: 'getPilot', result: { r: 0, g: 240, b: 99 } });
        now += 800;
        f.receive({ method: 'syncPilot', params: { r: 0, g: 241, b: 99 } });
        assert.equal(f.updates.at(-1).sceneId, undefined);
        f.adapter.onStateChange('signifylights.0.192_0_2_1.led.b', { val: 100, ack: false });
        await flush();
        assert.equal(f.sends.at(-1).wire, signedWire({ r: 255, g: 11, b: 100 }, key1, timestamp + 1));
    });

    it('uses static saturation and value for hue from a scene and skips when only scene RGB is known', async () => {
        for (const remembered of [true, false]) {
            const f = fixture();
            if (remembered) {
                f.adapter.WIZ__GETPILOT(home1);
                await flush();
                f.receive({ method: 'getPilot', result: { sceneId: 0, r: 204, g: 102, b: 51 } });
            }
            const ocean = { sceneId: 1, r: 0, g: 255, b: 0 };
            f.adapter.WIZ__GETPILOT(home1);
            await flush();
            f.receive({ method: 'getPilot', result: ocean });
            f.adapter.WIZ__SET_COLOR_HUE(home1, 240);
            await flush();
            if (remembered) {
                assert.equal(f.sends.at(-1).wire, signedWire({ r: 51, g: 51, b: 204 }));
            } else {
                assert.equal(JSON.parse(f.sends.at(-1).wire).method, 'getPilot');
                f.receive({ method: 'getPilot', result: ocean });
                await flush();
                assert.ok(f.sends.every(({ wire }) => JSON.parse(wire).method === 'getPilot'));
                assert.match(f.logs.join(), /current RGB color is missing/);
            }
        }
    });

    it('selects the most recent static color for signed scene zero and uses a non-black fallback', async () => {
        const rgb = { r: 100, g: 40, b: 1 };
        for (const [status, expected] of [
            [rgb, rgb],
            [{ temp: 4200, w: 17, c: 95 }, { temp: 4200 }],
            [{ temp: 2700, r: 0, g: 0, b: 0 }, { temp: 2700 }],
            [{ r: 0, g: 0, b: 0 }, { r: 255, g: 255, b: 255 }],
            [{ sceneId: 1, temp: 2700, ...rgb }, { r: 255, g: 255, b: 255 }],
            [{ sceneId: 1 }, { temp: 3000 }],
        ]) {
            const f = fixture();
            f.adapter.WIZ__GETPILOT(home1);
            await flush();
            f.receive({ method: 'getPilot', result: { sceneId: 0, ...status } });
            f.adapter.onStateChange('signifylights.0.192_0_2_1.led.sceneId', { val: 1, ack: false });
            f.adapter.onStateChange('signifylights.0.192_0_2_1.led.sceneId', { val: 0, ack: false });
            await flush();
            assert.equal(f.sends.at(-1).wire, signedWire({ sceneid: 1 }));
            f.receive(signedReply());
            await flush();
            assert.equal(f.sends.at(-1).wire, signedWire(expected));
            const before = f.updates.length;
            f.receive(signedReply('result', { success: true }, timestamp, key2));
            assert.equal(f.updates.length, before);
            f.receive(signedReply());
            assert.deepEqual(f.updates.slice(before), [{ address: home1, online: true }]);
            f.receive({ method: 'syncPilot', params: { sceneId: 1, r: 0, g: 240, b: 99 } });
            assert.deepEqual(f.updates.at(-1), { address: home1 });
        }
    });

    it('keeps a rejected scene-zero command from supplying state to a queued channel edit', async () => {
        const f = fixture();
        f.adapter.WIZ__SET_COLORTEMP(home1, 4200);
        f.adapter.WIZ__SET_SCENE(home1, 1);
        f.adapter.WIZ__SET_SCENE(home1, 0);
        f.adapter.WIZ__SET_COLOR(home1, 'r', 100);
        await flush();
        for (const params of [{ temp: 4200 }, { sceneid: 1 }]) {
            assert.equal(f.sends.at(-1).wire, signedWire(params));
            f.receive(signedReply());
            await flush();
        }
        assert.equal(f.sends.at(-1).wire, signedWire({ temp: 4200 }));
        f.receive(signedReply('error', { code: -32602 }));
        await flush();
        assert.equal(f.sends.length, 3);
        assert.match(f.logs.join(), /prerequisite did not succeed/);
        assert.ok(f.updates.every(update => update.online === true));
    });

    it('retains the legacy scene-zero payload for unsigned devices', async () => {
        const f = fixture();
        f.adapter.WIZ__SET_SCENE(legacy, 0);
        await flush();
        const command = JSON.parse(f.sends.at(-1).wire);
        assert.equal(command.method, 'setPilot');
        assert.deepEqual(command.params, { sceneid: 0 });
        assert.equal(command.hmac, undefined);
    });

    it('reads back unknown or partial RGB without borrowing remembered companions', async () => {
        for (const status of [{ sceneId: 0, state: true }, { sceneId: 0, w: 80 }, { sceneId: 0, r: 23, w: 80, c: 10 }]) {
            const f = fixture();
            f.adapter.WIZ__GETPILOT(home1);
            await flush();
            f.receive({ method: 'getPilot', result: { sceneId: 0, r: 100, g: 40, b: 1 } });
            f.adapter.WIZ__GETPILOT(home1);
            await flush();
            f.receive({ method: 'getPilot', result: { sceneId: 7 } });
            f.adapter.WIZ__GETPILOT(home1);
            await flush();
            f.receive({ method: 'getPilot', result: status });

            f.adapter.WIZ__SET_COLOR(home1, 'g', 42);
            await flush();
            assert.equal(JSON.parse(f.sends.at(-1).wire).method, 'getPilot');
            f.receive({ method: 'getPilot', result: status });
            await flush();
            assert.ok(f.sends.every(({ wire }) => JSON.parse(wire).method === 'getPilot'));
            assert.match(f.logs.join(), /companion channels are unknown/);
        }
    });

    it('sends the pywizlight known-answer payload and reads state after an ID-less success without polling', async () => {
        const f = fixture({ polling_intervall: 0, register_devices: false });
        f.adapter.WIZ__SET_STATE(home1, true);
        await flush();
        assert.deepEqual(f.sends, [
            {
                address: home1,
                wire: '{"method":"setPilot","env":"pro","params":{"state":true,"sigTs":1790441723},"hmac":"vARMv4JpVsxYabcBovABd25ISBzYT8+71v0CUtpU1sg="}',
            },
        ]);
        f.receive(signedReply('result', { success: true }, timestamp - 2));
        f.timers[0]();
        await flush();
        assert.equal(f.sends.length, 1);
        assert.deepEqual(f.updates, [{ address: home1, online: true }]);
        assert.ok(!f.logs.join().includes('vARMv4JpVsxYabcBovABd25ISBzYT8+71v0CUtpU1sg='));

        f.adapter.WIZ__SET_DIMMING(home1, 25);
        await flush();
        f.receive(signedReply());
        assert.equal(f.readbacks.length, 1);
        f.readbacks[0]();
        assert.deepEqual(f.sends.at(-1), { address: home1, wire: '{"method":"getPilot","id":0,"params":{}}' });

        f.adapter.WIZ__SET_STATE(home1, false);
        await flush();
        f.receive(signedReply());
        assert.equal(f.readbacks.length, 1);
        assert.ok(f.updates.every(update => update.online === true));
        f.receive({ method: 'getPilot', result: { state: true, dimming: 25 } });
        assert.equal(f.readbacks.length, 2);
        f.readbacks[1]();
        f.receive({ method: 'getPilot', result: { state: false, dimming: 25 } });
        assert.deepEqual(f.updates.at(-1), { address: home1, state: false, dimming: 25 });

        const external = fixture({ polling_intervall: 0, register_devices: true });
        external.adapter.WIZ__SET_COLOR_RGB(home1, [255, 0, 0]);
        await flush();
        external.receive(signedReply());
        now += 200;
        external.readbacks[0]();
        external.receive({ method: 'getPilot', result: { r: 255, g: 0, b: 0 } });
        assert.deepEqual(external.updates.at(-1).rgb, [255, 0, 0]);

        now += 300;
        external.receive({ method: 'syncPilot', params: { r: 0, g: 200, b: 100, dimming: 75 } });
        external.receive({ method: 'syncPilot', params: { g: 200 } });
        assert.deepEqual(external.updates.at(-2), { address: home1, dimming: 75 });
        assert.equal(external.delays.filter(delay => delay === 500).length, 1);
        const reconcile = external.timers[external.delays.indexOf(500)];
        external.adapter.WIZ__GETPILOT(home1);
        await flush();
        now += 500;
        reconcile();
        external.receive({ method: 'getPilot', result: { r: 255, g: 0, b: 0 } });
        assert.equal(external.updates.at(-1).rgb, undefined);
        external.receive({ method: 'getPilot', result: { r: 0, g: 200, b: 100 } });
        assert.deepEqual(external.updates.at(-1).rgb, [0, 200, 100]);

        external.adapter.WIZ__SET_COLOR(home1, 'r', 5);
        await flush();
        assert.equal(external.sends.at(-1).wire, signedWire({ r: 5, g: 200, b: 100 }, key1, timestamp + 1));
    });

    it('signs the payloads from every setPilot command handler', async () => {
        const f = fixture();
        const rgb = { r: 255, g: 0, b: 0 };
        /** @type {[() => unknown, Record<string, number | boolean>[]][]} */
        const commands = [
            [() => f.adapter.WIZ__SET_STATE(home1, false), [{ state: false }]],
            [() => f.adapter.WIZ__SET_DIMMING(home1, 42), [{ dimming: 42 }]],
            [() => f.adapter.WIZ__SET_COLORTEMP(home1, 2700), [{ temp: 2700 }]],
            [() => f.adapter.WIZ__SET_SCENE(home1, 7), [{ sceneid: 7 }]],
            [() => f.adapter.WIZ__SET_SPEED(home1, 100), [{ speed: 100 }]],
            [() => f.adapter.WIZ__SET_COLOR_RGB(home1, [255, 0, 0]), [rgb]],
            [
                () => f.adapter.onStateChange('signifylights.0.192_0_2_1.led.r', { val: 254, ack: false }),
                [{ ...rgb, r: 254 }],
            ],
            [() => f.adapter.WIZ__SET_COLOR_HEX(home1, '#ff0000'), [rgb]],
            [() => f.adapter.WIZ__SET_COLOR_HSL(home1, [0, 100, 50]), [rgb]],
            [() => f.adapter.WIZ__SET_COLOR_HSV(home1, [0, 100, 100]), [rgb]],
            [() => f.adapter.WIZ__SET_COLOR_HUE(home1, 0), [rgb]],
        ];
        for (const [command, payloads] of commands) {
            const count = f.updates.length;
            await command();
            for (const params of payloads) {
                await flush();
                assert.deepEqual(f.sends.splice(0), [{ address: home1, wire: signedWire(params) }]);
                assert.equal(f.updates.length, count);
                f.receive(signedReply());
            }
        }

        f.adapter.WIZ__GETPILOT(home1);
        await flush();
        f.sends.length = 0;
        f.adapter.WIZ__SET_COLOR_RGB(home1, [204, 102, 51]);
        f.adapter.WIZ__SET_COLOR_HUE(home1, 240);
        f.adapter.onStateChange('signifylights.0.192_0_2_1.led.g', { val: 100, ack: false });
        f.adapter.onStateChange('signifylights.0.192_0_2_1.led.b', { val: 220, ack: false });
        await flush();
        assert.deepEqual(f.sends.map(({ wire }) => wire), [signedWire({ r: 204, g: 102, b: 51 })]);
        f.receive(signedReply());
        f.receive({ method: 'getPilot', result: { ...rgb, sceneId: 7 } });
        f.receive({ method: 'syncPilot', params: { ...rgb, sceneId: 7 } });
        await flush();
        const hue = { r: 51, g: 51, b: 204 };
        assert.equal(f.sends.at(-1).wire, signedWire(hue));
        const retryHue = f.timers.at(-1);
        f.adapter.WIZ__GETPILOT(home1);
        await flush();
        f.receive({ method: 'getPilot', result: rgb });
        retryHue();
        await flush();
        assert.equal(f.sends.at(-1).wire, signedWire(hue));
        f.receive(signedReply());
        f.timers.at(-1)();
        await flush();
        assert.equal(f.sends.at(-1).wire, signedWire({ ...hue, g: 100 }));
        f.receive(signedReply());
        await flush();
        assert.equal(f.sends.at(-1).wire, signedWire({ ...hue, g: 100, b: 220 }));
        f.receive(signedReply());

        f.adapter.WIZ__SET_COLORTEMP(home1, 2700);
        f.adapter.WIZ__SET_COLOR_HUE(home1, 1);
        await flush();
        const colorTempCount = f.sends.length;
        f.receive(signedReply());
        await flush();
        assert.equal(f.sends.length, colorTempCount + 1);
        assert.equal(JSON.parse(f.sends.at(-1).wire).method, 'getPilot');
        f.receive({ method: 'getPilot', result: { temp: 2700, r: 30 } });
        await flush();
        assert.equal(f.sends.length, colorTempCount + 1);
        assert.match(f.logs.join(), /current RGB color is missing/);

        f.adapter.WIZ__SET_COLOR_RGB(home1, [255, 0, 0]);
        f.adapter.WIZ__SET_COLOR(home1, 'w', 100);
        await flush();
        f.receive(signedReply());
        await flush();
        assert.equal(JSON.parse(f.sends.at(-1).wire).method, 'getPilot');
        f.receive({ method: 'getPilot', result: { ...rgb, c: 60 } });
        await flush();
        assert.equal(f.sends.at(-1).wire, signedWire({ ...rgb, w: 100, c: 60 }));
        f.receive(signedReply());

        const statesWritten = new Map();
        f.adapter.WIZ__UPDATE_STATES = f.updateStates;
        f.adapter.setState = (id, value) => statesWritten.set(id, value);
        f.adapter.WIZ__GETPILOT(home1);
        await flush();
        f.receive({ method: 'getPilot', result: { ...rgb, sceneId: 7 } });
        assert.deepEqual(statesWritten.get('192_0_2_1.colors.rgb'), { val: '[255,0,0]', ack: true });
        statesWritten.delete('192_0_2_1.colors.rgb');
        f.adapter.WIZ__GETPILOT(home1);
        await flush();
        f.receive({ method: 'getPilot', result: { g: 200, sceneid: 8 } });
        assert.deepEqual(statesWritten.get('192_0_2_1.led.sceneId'), { val: 8, ack: true });
        assert.equal(statesWritten.get('192_0_2_1.colors.rgb'), undefined);
        f.adapter.WIZ__GETPILOT(home1);
        await flush();
        f.receive({ method: 'getPilot', result: { r: 21, b: 30, sceneId: 8 } });
        assert.deepEqual(statesWritten.get('192_0_2_1.colors.rgb'), { val: '[21,200,30]', ack: true });
        statesWritten.delete('192_0_2_1.colors.rgb');
        f.adapter.WIZ__GETPILOT(home1);
        await flush();
        f.receive({ method: 'getPilot', result: { r: 10, temp: 2700 } });
        assert.equal(statesWritten.get('192_0_2_1.colors.rgb'), undefined);
        f.adapter.WIZ__GETPILOT(home1);
        await flush();
        f.receive({ method: 'getPilot', result: { g: 20, b: 30, temp: 2700 } });
        assert.deepEqual(statesWritten.get('192_0_2_1.colors.rgb'), { val: '[10,20,30]', ack: true });

        const uncertain = fixture({ polling_intervall: 0, register_devices: false });
        uncertain.adapter.maxAttempt = 1;
        uncertain.adapter.WIZ__SET_COLOR_RGB(home1, [255, 0, 0]);
        uncertain.adapter.WIZ__SET_COLOR_HUE(home1, 120);
        await flush();
        uncertain.timers[0]();
        assert.equal(uncertain.readbacks.length, 1);
        uncertain.readbacks[0]();
        assert.equal(JSON.parse(uncertain.sends.at(-1).wire).method, 'getPilot');
        uncertain.receive({ method: 'getPilot', result: { r: 204, g: 102, b: 51 } });
        uncertain.timers[1]();
        await flush();
        assert.equal(uncertain.sends.length, 2);
        assert.match(uncertain.logs.join(), /prerequisite did not succeed/);
        uncertain.adapter.WIZ__SET_COLOR_HUE(home1, 240);
        await flush();
        assert.equal(uncertain.sends.at(-1).wire, signedWire(hue));
    });

    for (const code of [-32602, -32605]) {
        it(`stops signed retries on an ID-less ${code} without logging device text or falling back`, async () => {
            const f = fixture();
            f.adapter.WIZ__SET_STATE(home1, true);
            await flush();
            const { hmac: requestHmac } = JSON.parse(f.sends[0].wire);
            const rejected = signedReply('error', { code, message: key1 });
            f.receive({ ...rejected, hmac: undefined });
            f.receive({ ...rejected, hmac: rejected.hmac + '\n' });
            f.receive(signedReply('error', { code, message: key1 }, timestamp, key2));
            f.receive({ ...rejected, error: { code: -32600, message: key1, sigTs: timestamp } });
            assert.match(f.logs.join(), /could not authenticate reply.*WiZ home key/);
            assert.doesNotMatch(f.logs.join(), /retries stopped/);

            f.timers[0]();
            await flush();
            assert.equal(f.sends.length, 2);
            assert.deepEqual(f.updates, []);
            f.receive(rejected);
            f.timers[1]();
            await flush();

            assert.equal(f.sends.length, 2);
            assert.deepEqual(f.updates, [{ address: home1, online: true }]);
            const output = f.logs.join();
            assert.ok(output.includes(`rejected code=${code}`));
            assert.match(output, /WiZ home key, host clock.*retries stopped/);
            for (const secret of [key1, requestHmac, rejected.hmac, f.sends[0].wire]) {
                assert.ok(!output.includes(secret));
            }
            f.timers.at(-1)();
            f.adapter.maxAttempt = 1;
            f.adapter.WIZ__SET_STATE(home1, false);
            await flush();
            f.receive({ ...rejected, hmac: undefined });
            f.timers.at(-1)();
            assert.deepEqual(f.updates, [{ address: home1, online: true }]);
        });
    }

    it('accepts authenticated replies more than five and up to 60 seconds behind with a legacy config', async () => {
        for (const secondsBehind of [6, 60]) {
            const f = fixture();
            delete f.adapter.config.signedReplyClockSkewSeconds;
            f.adapter.WIZ__SET_STATE(home1, true);
            await flush();

            f.receive(signedReply('result', { success: true }, timestamp - secondsBehind));
            assert.deepEqual(f.updates, [{ address: home1, online: true }]);
            assert.deepEqual(f.warnings, []);
        }
    });

    it('warns for each reply above the configured tolerance, measured from the first send across retries', async () => {
        const f = fixture({ signedReplyClockSkewSeconds: 10 });
        f.adapter.WIZ__SET_STATE(home1, true);
        await flush();
        now += 2000;
        f.timers[0]();
        await flush();
        assert.equal(f.sends.length, 2);

        const result = signedReply('result', { success: true }, timestamp - 11);
        const deviceMessage = 'private device message';
        const error = signedReply('error', { code: -32602, message: deviceMessage }, timestamp - 12);
        f.receive(result);
        f.receive(error);
        assert.deepEqual(f.updates, []);
        assert.equal(f.warnings.length, 2);
        for (const [index, secondsBehind] of [11, 12].entries()) {
            assert.match(f.warnings[index], /discarded signed reply due to clock skew/);
            assert.ok(f.warnings[index].includes(`${secondsBehind} s behind the first send (configured tolerance 10 s)`));
            assert.match(f.warnings[index], /time synchronization.*adapter instance settings/);
        }
        for (const secret of [key1, result.hmac, error.hmac, deviceMessage]) {
            assert.ok(!f.warnings.join().includes(secret));
        }
        assert.equal(f.logs.filter(line => line.includes('stale signed reply ignored')).length, 2);

        f.receive(signedReply('result', { success: true }, timestamp - 10));
        assert.deepEqual(f.updates, [{ address: home1, online: true }]);
    });

    it('enforces explicit zero and continues to accept same-second and future timestamps', async () => {
        for (const sigTs of [timestamp, timestamp + 120]) {
            const f = fixture({ signedReplyClockSkewSeconds: 0 });
            f.adapter.WIZ__SET_STATE(home1, true);
            await flush();

            f.receive(signedReply('result', { success: true }, timestamp - 1));
            assert.deepEqual(f.updates, []);
            assert.match(f.warnings[0], /configured tolerance 0 s/);
            f.receive(signedReply('result', { success: true }, sigTs));
            assert.deepEqual(f.updates, [{ address: home1, online: true }]);
            assert.equal(f.warnings.length, 1);
        }
    });

    it('uses the 60-second default for invalid saved tolerances', async () => {
        for (const value of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '120', '', null, false, {}]) {
            const f = fixture({ signedReplyClockSkewSeconds: value });
            f.adapter.WIZ__SET_STATE(home1, true);
            await flush();

            f.receive(signedReply('result', { success: true }, timestamp - 61));
            assert.deepEqual(f.updates, []);
            assert.match(f.warnings[0], /configured tolerance 60 s/);
            f.receive(signedReply('result', { success: true }, timestamp - 60));
            assert.deepEqual(f.updates, [{ address: home1, online: true }]);
            assert.equal(f.warnings.length, 1);
        }
    });

    it('regenerates signatures, drains late replies and sends queued writes in order', async () => {
        const f = fixture({ signedReplyClockSkewSeconds: 5 });
        f.adapter.WIZ__SET_STATE(home1, true);
        f.adapter.WIZ__SET_DIMMING(home1, 42);
        f.adapter.WIZ__SET_STATE(home1, false);
        await flush();
        assert.deepEqual(f.sends.map(({ wire }) => wire), [signedWire({ state: true })]);

        now += 2000;
        f.timers[0]();
        await flush();
        assert.equal(f.sends[1].wire, signedWire({ state: true }, key1, timestamp + 2));
        const delayed = signedReply();
        f.receive(delayed, home1, 53377);
        assert.deepEqual(f.updates, []);
        f.receive(delayed);
        f.receive(delayed);
        await flush();
        assert.equal(f.sends.length, 2);
        assert.equal(f.updates.length, 1);
        assert.equal(f.delays[2], 1000);
        now += 6000;
        f.timers[2]();
        await flush();
        assert.equal(f.sends[2].wire, signedWire({ dimming: 42 }, key1, timestamp + 8));

        f.receive(delayed);
        await flush();
        assert.equal(f.sends.length, 3);
        assert.match(f.logs.join(), /stale signed reply ignored/);
        const success = signedReply('result', { success: true }, timestamp + 7);
        f.receive(success);
        await flush();
        assert.equal(f.sends[3].wire, signedWire({ state: false }, key1, timestamp + 8));
        f.timers[1]();
        f.timers[3]();
        await flush();
        assert.equal(f.sends.length, 4);

        f.receive(success);
        const lateLookup = Promise.withResolvers();
        f.adapter.getIP = () => lateLookup.promise;
        f.adapter.WIZ__SET_STATE(home1, true);
        f.adapter.getIP = async () => home1;
        f.timers.at(-1)();
        await flush();
        assert.equal(f.sends.length, 5);
        lateLookup.resolve(home1);
        await flush();
        assert.equal(f.sends.length, 5);
        f.receive(success);
        f.timers.at(-1)();

        const dns = Promise.withResolvers();
        f.adapter.getIP = () => dns.promise;
        f.adapter.WIZ__SET_STATE(home1, true);
        f.adapter.onUnload(() => {});
        dns.resolve(home1);
        await flush();
        assert.equal(f.sends.length, 5);
    });

    it('coalesces slider bursts across retries while preserving scene and power ordering', async () => {
        const f = fixture();
        const send = f.adapter.SOCKETS[port].send;
        f.adapter.SOCKETS[port].send = () => {
            f.adapter.SOCKETS[port].send = send;
            throw new Error('test socket failure');
        };
        f.adapter.maxAttempt = 2;
        f.adapter.WIZ__SET_STATE(home1, true);
        for (let dimming = 20; dimming <= 36; dimming++) {
            f.adapter.WIZ__SET_DIMMING(home1, dimming);
        }
        f.adapter.WIZ__SET_SCENE(home1, 7);
        for (let dimming = 40; dimming <= 56; dimming++) {
            f.adapter.WIZ__SET_DIMMING(home1, dimming);
        }
        f.adapter.WIZ__SET_STATE(home1, false);
        await flush();
        assert.equal(f.sends.length, 0);
        assert.match(f.logs.join(), /signed send failed/);
        assert.doesNotMatch(f.logs.join(), /test socket failure|queue full/);
        f.timers[0]();
        await flush();
        assert.equal(f.sends[0].wire, signedWire({ state: true }));
        f.timers[1]();
        assert.match(f.logs.join(), /retries exhausted/);
        f.receive(signedReply());
        assert.deepEqual(f.updates, [{ address: home1, online: false }]);
        f.timers[2]();
        const expected = [{ dimming: 36 }, { sceneid: 7 }, { dimming: 56 }, { state: false }];
        for (const params of expected) {
            await flush();
            assert.equal(f.sends.at(-1).wire, signedWire(params));
            f.receive(signedReply());
        }
        assert.equal(f.sends.length, 5);

        f.adapter.WIZ__SET_STATE(home1, true);
        for (let scene = 1; scene <= 14; scene++) {
            f.adapter.WIZ__SET_SCENE(home1, scene);
        }
        f.adapter.WIZ__SET_DIMMING(home1, 50);
        f.adapter.WIZ__SET_DIMMING(home1, 55);
        assert.doesNotMatch(f.logs.join(), /queue full/);
        now += 9000;
        f.adapter.WIZ__SET_STATE(home1, false);
        assert.match(f.logs.join(), /queue full; replaced the last pending command with power off/);
        await flush();
        assert.equal(f.sends.length, 6);
        // The active command is old, but the power-off request is still fresh.
        now += 1000;
        f.receive(signedReply('result', { success: true }, timestamp + 10));
        await flush();
        assert.equal(f.sends.length, 7);
        assert.equal(f.sends.at(-1).wire, signedWire({ state: false }, key1, timestamp + 10));
        assert.match(f.logs.join(), /expired signed commands/);
        f.receive(signedReply('result', { success: true }, timestamp + 10));

        f.adapter.WIZ__SET_STATE(home1, true);
        f.adapter.WIZ__SET_SCENE(home1, 7);
        f.adapter.WIZ__SET_DIMMING(home1, 30);
        await flush();
        now += 9500;
        f.adapter.WIZ__SET_DIMMING(home1, 35);
        f.adapter.WIZ__SET_SPEED(home1, 100);
        f.adapter.WIZ__SET_STATE(home1, false);
        now += 500;
        f.receive(signedReply('result', { success: true }, timestamp + 20));
        await flush();
        assert.equal(f.sends.length, 9);
        assert.equal(f.sends.at(-1).wire, signedWire({ dimming: 35 }, key1, timestamp + 20));
        f.receive(signedReply('result', { success: true }, timestamp + 20));
        await flush();
        assert.equal(f.sends.length, 10);
        assert.equal(f.sends.at(-1).wire, signedWire({ state: false }, key1, timestamp + 20));
        assert.match(f.logs.join(), /prerequisite did not succeed/);

        f.receive(signedReply('result', { success: true }, timestamp + 20));
        f.adapter.WIZ__SET_SCENE(home1, 7);
        f.adapter.WIZ__SET_SPEED(home1, 100);
        await flush();
        f.receive(signedReply('error', { code: -32602 }, timestamp + 20));
        await flush();
        assert.equal(f.sends.length, 11);

        f.adapter.maxAttempt = 1;
        f.adapter.WIZ__SET_STATE(home1, true);
        await flush();
        const timeOutWrite = f.timers.at(-1);
        f.adapter.WIZ__GETPILOT(home1);
        await flush();
        const timeOutPoll = f.timers.at(-1);
        f.receive({ method: 'syncPilot', params: { state: true } }, home1, 38900);
        timeOutWrite();
        timeOutPoll();
        await flush();
        assert.deepEqual(f.updates.at(-1), { address: home1, state: true });

        const waiting = fixture();
        const start = Math.floor(now / 1000);
        waiting.adapter.WIZ__SET_SCENE(home1, 7);
        waiting.adapter.WIZ__SET_COLOR_HUE(home1, 120);
        await flush();
        now += 9500;
        waiting.adapter.WIZ__SET_STATE(home1, false);
        waiting.receive(signedReply('result', { success: true }, start + 9));
        await flush();
        assert.equal(JSON.parse(waiting.sends.at(-1).wire).method, 'getPilot');
        assert.equal(waiting.delays[1], 500);
        now += 500;
        waiting.timers[1]();
        await flush();
        assert.equal(waiting.sends.at(-1).wire, signedWire({ state: false }, key1, start + 10));
        assert.equal(waiting.sends.length, 3);

        const closing = fixture();
        closing.adapter.WIZ__SET_COLOR_HUE(home1, 120);
        await flush();
        assert.equal(JSON.parse(closing.sends.at(-1).wire).method, 'getPilot');
        closing.adapter.onUnload(() => {});
        closing.receive({ method: 'getPilot', result: { r: 255, g: 0, b: 0 } });
        for (const timer of closing.timers) {
            timer();
        }
        await flush();
        assert.equal(closing.sends.length, 1);
    });

    it('blocks only writes assigned to a missing or invalid key', async () => {
        const invalid = 'malformed-key-SECRET';
        const f = fixture({ udpSigningKey: invalid, udpSigningKey2: '' });
        f.adapter.WIZ__SET_STATE(home1, true);
        f.adapter.WIZ__SET_STATE(home2, true);
        f.adapter.WIZ__GETPILOT(home1);
        f.adapter.WIZ__SET_STATE(legacy, true);
        await flush();
        assert.deepEqual(f.sends, [
            { address: home1, wire: '{"method":"getPilot","id":0,"params":{}}' },
            { address: legacy, wire: '{"method":"setPilot","id":1000,"params":{"state":true}}' },
        ]);
        assert.match(f.logs.join(), /32-character hexadecimal UDP signing key for WiZ home 1/);
        assert.match(f.logs.join(), /32-character hexadecimal UDP signing key for WiZ home 2/);
        assert.ok(!f.logs.join().includes(invalid));
    });

    it('selects separate home keys and preserves legacy writes, reads and registration', async () => {
        const f = fixture();
        f.adapter.MAC = 'ABCDEFABCDEF';
        f.adapter.WIZ__SET_STATE(home1, true);
        f.adapter.WIZ__SET_STATE(home2, true);
        await flush();
        f.adapter.WIZ__SET_STATE(legacy, true);
        f.adapter.WIZ__GETPILOT(home1);
        f.adapter.WIZ__GETSYSTEMCONFIG(home1);
        f.adapter.WIZ__REGISTER(home1);
        await flush();

        assert.deepEqual(f.sends, [
            { address: home1, wire: signedWire({ state: true }) },
            { address: home2, wire: signedWire({ state: true }, key2) },
            { address: legacy, wire: '{"method":"setPilot","id":1000,"params":{"state":true}}' },
            { address: home1, wire: '{"method":"getPilot","id":0,"params":{}}' },
            { address: home1, wire: '{"method":"getSystemConfig","id":1001,"params":{}}' },
            {
                address: home1,
                wire: '{"method":"registration","id":1002,"params":{"phoneMac":"ABCDEFABCDEF","phoneIp":"127.0.0.1","register":true}}',
            },
        ]);
        f.receive({ method: 'getPilot', result: { state: true } });
        assert.ok(f.updates.some(update => update.state === true));
    });

    it('preserves the original wire format for a pre-upgrade configuration without keys', async () => {
        const f = fixture({ devices: [{ active: true, ip: legacy, name: 'Legacy' }] });
        delete f.adapter.config.udpSigningKey;
        delete f.adapter.config.udpSigningKey2;
        f.adapter.WIZ__SET_DIMMING(legacy, 42);
        await flush();
        assert.deepEqual(f.sends, [
            { address: legacy, wire: '{"method":"setPilot","id":1000,"params":{"dimming":42}}' },
        ]);
    });
});

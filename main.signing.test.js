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
    const sends = [];
    const timers = [];
    const updates = [];
    const log = value => logs.push(value);
    adapter.log = { warn: log, debug: log, error: log, info: log };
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
        send(buffer, offset, length, targetPort, address, callback) {
            assert.equal(targetPort, port);
            sends.push({ address, wire: buffer.subarray(offset, offset + length).toString() });
            callback(null);
        },
    };
    adapter.setTimeout = callback => {
        timers.push(callback);
        return timers.length;
    };
    adapter.WIZ__UPDATE_STATES = (address, values) => updates.push({ address, ...values });
    const receive = (reply, address = home1) => {
        adapter.WIZ__RECEIVE_MESSAGE(Buffer.from(JSON.stringify(reply)), { address, port });
    };
    return { adapter, logs, sends, timers, updates, receive };
}

function signedWire(params, key = key1, sigTs = timestamp) {
    const signedParams = { ...params, sigTs };
    const hmac = createHmac('sha256', Buffer.from(key, 'hex')).update(JSON.stringify(signedParams)).digest('base64');
    return JSON.stringify({ method: 'setPilot', env: 'pro', params: signedParams, hmac });
}

describe('WiZ signed UDP writes', () => {
    let now;

    beforeEach(() => {
        now = timestamp * 1000 + 999;
        mock.method(Date, 'now', () => now);
    });

    afterEach(() => mock.restoreAll());

    it('sends the pywizlight known-answer payload and accepts an ID-less success', async () => {
        const f = fixture();
        f.adapter.WIZ__SET_STATE(home1, true);
        await flush();
        assert.deepEqual(f.sends, [
            {
                address: home1,
                wire: '{"method":"setPilot","env":"pro","params":{"state":true,"sigTs":1790441723},"hmac":"vARMv4JpVsxYabcBovABd25ISBzYT8+71v0CUtpU1sg="}',
            },
        ]);
        f.receive({ method: 'setPilot', env: 'pro', result: { success: true, sigTs: timestamp } });
        f.timers[0]();
        await flush();
        assert.equal(f.sends.length, 1);
        assert.deepEqual(f.updates, [{ address: home1, online: true }]);
        assert.ok(!f.logs.join().includes('vARMv4JpVsxYabcBovABd25ISBzYT8+71v0CUtpU1sg='));
    });

    it('signs the payloads from every setPilot command handler', async () => {
        const f = fixture();
        const rgb = { r: 255, g: 0, b: 0 };
        const states = { 'led.r': 255, 'led.g': 0, 'led.b': 0, 'led.w': 7, 'led.c': 9 };
        f.adapter.WIZ__GET_IOB_STATE = async (_address, id) => ({ val: states[id] });
        /** @type {[() => unknown, Record<string, number | boolean>[]][]} */
        const commands = [
            [() => f.adapter.WIZ__SET_STATE(home1, false), [{ state: false }]],
            [() => f.adapter.WIZ__SET_DIMMING(home1, 42), [{ dimming: 42 }]],
            [() => f.adapter.WIZ__SET_COLORTEMP(home1, 2700), [{ temp: 2700 }]],
            [() => f.adapter.WIZ__SET_SCENE(home1, 7), [{ sceneid: 7 }]],
            [() => f.adapter.WIZ__SET_SPEED(home1, 100), [{ speed: 100 }]],
            [() => f.adapter.WIZ__SET_COLOR(home1), [rgb, { ...rgb, w: 7, c: 9 }]],
            [() => f.adapter.WIZ__SET_COLOR_RGB(home1, [255, 0, 0]), [rgb]],
            [() => f.adapter.WIZ__SET_COLOR_HEX(home1, '#ff0000'), [rgb]],
            [() => f.adapter.WIZ__SET_COLOR_HSL(home1, [0, 100, 50]), [rgb]],
            [() => f.adapter.WIZ__SET_COLOR_HSV(home1, [0, 100, 100]), [rgb]],
            [() => f.adapter.WIZ__SET_COLOR_HUE(home1, 0), [rgb]],
        ];
        for (const [command, payloads] of commands) {
            await command();
            for (const params of payloads) {
                await flush();
                assert.deepEqual(f.sends.splice(0), [{ address: home1, wire: signedWire(params) }]);
                f.receive({ method: 'setPilot', result: { success: true } });
            }
        }
    });

    for (const code of [-32602, -32605]) {
        it(`stops signed retries on an ID-less ${code} without logging device text or falling back`, async () => {
            const f = fixture();
            f.adapter.WIZ__SET_STATE(home1, true);
            await flush();
            const { hmac } = JSON.parse(f.sends[0].wire);
            f.receive({ method: 'setPilot', env: 'pro', error: { code, message: key1 }, hmac });
            f.timers[0]();
            await flush();

            assert.equal(f.sends.length, 1);
            assert.deepEqual(f.updates, [{ address: home1, online: true }]);
            const output = f.logs.join();
            assert.ok(output.includes(`rejected code=${code}`));
            assert.match(output, /WiZ home key and host clock.*retries stopped/);
            for (const secret of [key1, hmac, f.sends[0].wire]) {
                assert.ok(!output.includes(secret));
            }
        });
    }

    it('regenerates the signature at each attempt and sends queued writes in order', async () => {
        const f = fixture();
        f.adapter.WIZ__SET_STATE(home1, true);
        f.adapter.WIZ__SET_DIMMING(home1, 42);
        f.adapter.WIZ__SET_STATE(home1, false);
        await flush();
        assert.deepEqual(f.sends.map(({ wire }) => wire), [signedWire({ state: true })]);

        now += 2000;
        f.timers[0]();
        await flush();
        assert.equal(f.sends[1].wire, signedWire({ state: true }, key1, timestamp + 2));
        f.receive({ method: 'setPilot', result: { success: true } });
        now += 3000;
        await flush();
        assert.equal(f.sends[2].wire, signedWire({ dimming: 42 }, key1, timestamp + 5));

        f.receive({ method: 'setPilot', result: { success: true } });
        await flush();
        assert.equal(f.sends[3].wire, signedWire({ state: false }, key1, timestamp + 5));
        f.timers[1]();
        f.timers[2]();
        await flush();
        assert.equal(f.sends.length, 4);
    });

    it('advances the bounded queue after retry exhaustion without superseding accepted commands', async () => {
        const f = fixture();
        f.adapter.maxAttempt = 1;
        for (let dimming = 20; dimming <= 36; dimming++) {
            f.adapter.WIZ__SET_DIMMING(home1, dimming);
        }
        await flush();
        assert.equal(f.sends.length, 1);
        assert.match(f.logs.join(), /signed write queue full/);
        f.timers[0]();
        await flush();
        assert.match(f.logs.join(), /retries exhausted/);
        for (let dimming = 21; dimming < 36; dimming++) {
            assert.equal(f.sends.at(-1).wire, signedWire({ dimming }));
            f.receive({ method: 'setPilot', result: { success: true } });
            await flush();
        }
        assert.equal(f.sends.length, 16);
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

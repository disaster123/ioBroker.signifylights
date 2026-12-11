'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setImmediate: flush } = require('node:timers/promises');
const proxyquire = require('proxyquire').noCallThru();
const { native } = require('./io-package.json');
const { defaults } = require('./lib/AllDeviceAttributes');
const createAdapter = proxyquire('./main.js', {
    '@iobroker/adapter-core': { Adapter: EventEmitter },
    ip: { address: () => '127.0.0.1' },
});

function deviceAdapter(moduleValue, { poll = false } = {}) {
    const adapter = createAdapter({});
    adapter.config = { ...native, register_devices: false, polling_intervall: 0 };
    const errors = [];
    adapter.log = { debug: () => {}, error: error => errors.push(error) };
    adapter.getStateAsync = async id => id.endsWith('moduleName') ? { val: moduleValue } : null;
    adapter.extendObjectAsync = async () => {};
    adapter.setTimeout = () => 1;
    adapter.WIZ__GETSYSTEMCONFIG = () => {};
    if (!poll) {
        adapter.WIZ__GETPILOT = () => {};
    }
    return { adapter, errors };
}

describe('Device scene IDs', () => {
    const host = '192.0.2.1';
    const sceneId = '192_0_2_1.led.sceneId';
    const dimmingId = '192_0_2_1.led.dimming';
    const port = 38899;

    function sceneDevice(options) {
        const { adapter, errors } = deviceAdapter('ESP24_SHRGB_01', options);
        const objects = new Map();
        const states = new Map();
        const replacements = [];
        adapter.getObjectAsync = async id => structuredClone(objects.get(id) ?? null);
        adapter.getStateAsync = async id =>
            id.endsWith('moduleName') ? { val: 'ESP24_SHRGB_01' } : structuredClone(states.get(id) ?? null);
        // Model the object merge and replacement APIs separately from the state store.
        adapter.extendObjectAsync = async (id, object) => {
            const previous = objects.get(id);
            const common = { ...previous?.common, ...object.common };
            if (previous?.common?.states && object.common.states) {
                common.states = { ...previous.common.states, ...object.common.states };
            }
            objects.set(id, structuredClone({ ...previous, ...object, common }));
        };
        adapter.setObjectAsync = async (id, object) => {
            assert.ok(object.native, 'setObjectAsync requires native');
            replacements.push(id);
            objects.set(id, structuredClone(object));
        };
        adapter.setState = (id, state) => states.set(id, structuredClone(state));
        return { adapter, errors, objects, states, replacements };
    }

    it('creates led.sceneId with its minimum and scene labels and without a maximum', async () => {
        const { adapter, errors, objects, replacements } = sceneDevice();
        await adapter.WIZ__INIT_DEVICE(host, 'Lamp');

        assert.deepEqual(errors, []);
        const { common } = objects.get(sceneId);
        assert.equal(Object.hasOwn(common, 'max'), false);
        assert.equal(common.min, 0);
        assert.equal(Object.keys(common.states).length, 33);
        assert.equal(common.states[0], 'Color');
        assert.equal(common.states[32], 'Steampunk');
        assert.deepEqual(replacements, []);
    });

    it('migrates only the legacy scene maximum and reads and writes scene 201', async () => {
        const { adapter, errors, objects, states, replacements } = sceneDevice({ poll: true });
        const sceneObject = {
            _id: `signifylights.0.${sceneId}`,
            type: 'state',
            common: {
                ...defaults['led.sceneId'].common,
                desc: 'Living room scene',
                custom: { 'history.0': { enabled: true } },
                states: { ...defaults['led.sceneId'].common.states, 201: 'Custom scene' },
            },
            native: { customTag: 'living room' },
            acl: { owner: 'system.user.admin', ownerGroup: 'system.group.administrator', object: 1636, state: 1636 },
        };
        objects.set(sceneId, { ...sceneObject, common: { ...sceneObject.common, max: 32 } });
        const storedState = { val: 201, ack: true, ts: 123 };
        states.set(sceneId, storedState);

        const sends = [];
        adapter.getIP = async address => address;
        adapter.clearTimeout = () => {};
        adapter.SOCKETS[port] = {
            send(buffer, offset, length, _port, _address, callback) {
                sends.push(JSON.parse(buffer.subarray(offset, offset + length).toString()));
                callback(null);
            },
        };
        await adapter.WIZ__INIT_DEVICE(host, 'Lamp');
        await flush();

        assert.deepEqual(errors, []);
        assert.deepEqual(replacements, [sceneId]);
        assert.deepEqual(objects.get(sceneId), sceneObject);
        assert.deepEqual(states.get(sceneId), storedState);
        assert.equal(objects.get(dimmingId).common.max, 100);

        const [poll] = sends;
        assert.equal(poll.method, 'getPilot');
        adapter.WIZ__RECEIVE_MESSAGE(
            Buffer.from(JSON.stringify({ method: 'getPilot', id: poll.id, result: { sceneId: 201 } })),
            { address: host, port },
        );
        assert.deepEqual(states.get(sceneId), { val: 201, ack: true });

        adapter.onStateChange(sceneObject._id, { val: 201, ack: false });
        await flush();
        assert.deepEqual(sends.slice(1).map(({ method, params }) => ({ method, params })), [
            { method: 'setPilot', params: { sceneid: 201 } },
        ]);
        assert.deepEqual(errors, []);
    });

    it('supplies native when migrating a legacy scene without native and keeps the migration idempotent', async () => {
        const { adapter, errors, objects, replacements } = sceneDevice();
        const schema = defaults['led.sceneId'].common;
        objects.set(sceneId, {
            type: 'state',
            common: { ...schema, min: 1, max: 999, states: { 1: 'Old label', 201: 'Custom scene' } },
        });

        await adapter.WIZ__INIT_DEVICE(host, 'Lamp');

        const expectedCommon = { ...schema, states: { ...schema.states, 201: 'Custom scene' } };
        assert.deepEqual(errors, []);
        assert.deepEqual(replacements, [sceneId]);
        assert.deepEqual(objects.get(sceneId), { type: 'state', common: expectedCommon, native: {} });

        // A later initialization still applies schema changes after max is gone.
        objects.get(sceneId).common.min = 1;

        await adapter.WIZ__INIT_DEVICE(host, 'Lamp');

        assert.deepEqual(errors, []);
        assert.deepEqual(replacements, [sceneId]);
        assert.deepEqual(objects.get(sceneId), { type: 'state', common: expectedCommon, native: {} });
    });
});

describe('Device module name validation', () => {
    it('retains minimal initialization for missing or non-string module names', async () => {
        for (const value of [null, 42, false, '']) {
            const { adapter, errors } = deviceAdapter(value);
            await adapter.WIZ__INIT_DEVICE('192.0.2.1', 'Test light');
            assert.deepEqual(errors, []);
            assert.deepEqual(adapter.MESSAGEQUEUE['192.0.2.1'], {});
            assert.deepEqual(adapter.timeoutList, new Set([1]));
        }
    });
});

describe('Device registration state validation', () => {
    it('does not fail when registration state is null or undefined', async () => {
        for (const value of [null, undefined]) {
            const { adapter, errors } = deviceAdapter('');
            adapter.config.register_devices = true;
            adapter.getStateAsync = async () => value;
            const registrations = [];
            adapter.WIZ__REGISTER = host => registrations.push(host);
            await adapter.WIZ__INIT_DEVICE('192.0.2.1', 'Test light');
            assert.deepEqual(errors, []);
            assert.deepEqual(registrations, []);
        }
    });

    it('registers devices with an enabled registration state', async () => {
        const { adapter, errors } = deviceAdapter('');
        adapter.config.register_devices = true;
        adapter.getStateAsync = async id => id.endsWith('system.register') ? { val: true } : null;
        const registrations = [];
        adapter.WIZ__REGISTER = host => registrations.push(host);
        await adapter.WIZ__INIT_DEVICE('192.0.2.1', 'Test light');
        assert.deepEqual(errors, []);
        assert.deepEqual(registrations, ['192.0.2.1']);
    });
});

'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const proxyquire = require('proxyquire').noCallThru();
const { native } = require('./io-package.json');

const createAdapter = proxyquire('./main.js', {
    '@iobroker/adapter-core': { Adapter: EventEmitter },
    ip: { address: () => '127.0.0.1' },
});

describe('Adapter configuration defaults', () => {
    it('starts with an empty device list', () => {
        assert.deepEqual(native.devices, []);
    });

    it('declares the UDP MAC field used by the admin UI and adapter', () => {
        assert.equal(native.udpmac, '');
    });

    it('starts on all IPv4 interfaces and polls every 30 seconds with no push target configured', async () => {
        const adapter = createAdapter({});
        const lamp = '192.0.2.1';
        adapter.config = { ...native, devices: [{ name: 'Lamp', ip: lamp, active: true }] };
        adapter.log = { info: () => {}, debug: () => {}, error: assert.fail };
        adapter.setState = () => {};
        adapter.subscribeStates = () => {};
        adapter.getStateAsync = async id => (id.endsWith('moduleName') ? { val: 'ESP24_SHRGB_01' } : { val: true });
        adapter.extendObjectAsync = async () => {};
        adapter.getObjectAsync = async () => null;
        adapter.WIZ__GETSYSTEMCONFIG = () => {};
        adapter.WIZ__GETPILOT = () => {};
        adapter.WIZ__REGISTER = () => assert.fail('Push registration must be opt-in');
        const bound = [];
        const pollers = [];
        adapter.open_udp_sockets = async () => bound.push(adapter.HOST);
        adapter.setInterval = (_poll, delay, address) => {
            pollers.push({ delay, address });
            return 1;
        };

        await adapter.onReady();

        assert.deepEqual(bound, ['0.0.0.0']);
        assert.deepEqual(pollers, [{ delay: 30_000, address: lamp }]);
    });
});

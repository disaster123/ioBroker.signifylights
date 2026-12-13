'use strict';

const { randomInt } = require('node:crypto');
const { createSocket } = require('node:dgram');
const { promises: dns } = require('node:dns');
const { isIPv4 } = require('node:net');
const { networkInterfaces } = require('node:os');

const WIZ_PORT = 38899;
const TEST_TIMEOUT = 2500;
const HOSTNAME =
    /^(?=.{1,254}$)(?![0-9.]+$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.?$/i;

function listInterfaces() {
    return Object.entries(networkInterfaces()).flatMap(([name, addresses]) =>
        (addresses ?? [])
            .filter(entry => entry.family === 'IPv4' && !entry.internal)
            .map(entry => ({ ...entry, name })),
    );
}

/**
 * @param {boolean} forPush Whether a usable MAC address is needed
 * @returns {{label: string, value: string}[]} Interface choices from the instance process
 */
function interfaceOptions(forPush) {
    return listInterfaces().flatMap(({ name, address, mac, cidr }) => {
        if (forPush && (!/^(?:[\da-f]{2}:){5}[\da-f]{2}$/i.test(mac) || mac === '00:00:00:00:00:00')) {
            return [];
        }
        return [
            {
                label: `${name} · ${cidr || address} · ${mac}`,
                value: forPush ? `${address}|${mac}` : address,
            },
        ];
    });
}

/** @param {string} address IPv4 address */
function ipv4Number(address) {
    return address.split('.').reduce((result, octet) => result * 256 + Number(octet), 0);
}

/** @param {string} address Resolved IPv4 address */
function isUnicast(address) {
    const first = Number(address.split('.')[0]);
    if (first === 0 || first >= 224) {
        return false;
    }
    const target = ipv4Number(address);
    return !listInterfaces().some(entry => {
        const mask = ipv4Number(entry.netmask);
        // /31 and /32 have no directed broadcast address.
        const broadcast = (ipv4Number(entry.address) | ~mask) >>> 0;
        return mask < 0xfffffffe && target === broadcast;
    });
}

/**
 * @param {Pick<ioBroker.Adapter, 'setTimeout' | 'clearTimeout'>} adapter Adapter-owned timers
 * @param {unknown} target Unsaved device address from the configuration row
 * @param {string} bindAddress Saved bind address
 * @param {AbortSignal} signal Cancel the test on adapter shutdown
 * @returns {Promise<string>} Localizable result code
 */
function testConnection(adapter, target, bindAddress, signal) {
    if (typeof target !== 'string' || (!isIPv4(target) && !HOSTNAME.test(target))) {
        return Promise.resolve('invalidAddress');
    }
    if (typeof bindAddress !== 'string' || (!isIPv4(bindAddress) && !HOSTNAME.test(bindAddress))) {
        return Promise.resolve('bindFailed');
    }

    return new Promise(resolve => {
        let socket;
        let done = false;
        let timeoutResult = 'resolveFailed';
        const deadline = adapter.setTimeout(() => finish(timeoutResult), TEST_TIMEOUT);

        function stop() {
            finish('stopped');
        }

        /** @param {string} result Localizable outcome */
        function finish(result) {
            if (done) {
                return;
            }
            done = true;
            adapter.clearTimeout(deadline);
            signal.removeEventListener('abort', stop);
            socket?.close();
            resolve(result);
        }

        if (signal.aborted) {
            stop();
            return;
        }
        signal.addEventListener('abort', stop, { once: true });

        void (async () => {
            const address = isIPv4(target) ? target : (await dns.lookup(target, { family: 4 })).address;
            if (done) {
                return;
            }
            if (!isUnicast(address)) {
                finish('invalidAddress');
                return;
            }

            timeoutResult = 'bindFailed';
            const localAddress = isIPv4(bindAddress)
                ? bindAddress
                : (await dns.lookup(bindAddress, { family: 4 })).address;
            if (done) {
                return;
            }

            // An ephemeral socket keeps test replies out of the polling and signed-write queues.
            socket = createSocket('udp4');
            socket.on('error', () => finish(timeoutResult === 'bindFailed' ? 'bindFailed' : 'sendFailed'));
            const id = randomInt(1, 0x7fffffff);

            socket.on('message', (message, source) => {
                if (timeoutResult !== 'noResponse' || source.address !== address || source.port !== WIZ_PORT) {
                    return;
                }
                try {
                    const reply = JSON.parse(message.toString());
                    if (reply?.method !== 'getPilot' || (Object.hasOwn(reply, 'id') && reply.id !== id)) {
                        return;
                    }
                    const hasError = Object.hasOwn(reply, 'error');
                    if (hasError === Object.hasOwn(reply, 'result') || Object.hasOwn(reply, 'params')) {
                        return;
                    }
                    const body = hasError ? reply.error : reply.result;
                    if (body && typeof body === 'object' && !Array.isArray(body)) {
                        finish(hasError || body.success === false ? 'readRejected' : 'reachable');
                    }
                } catch {
                    // Ignore non-WiZ traffic and keep waiting for a matching response.
                }
            });
            socket.bind(0, localAddress, () => {
                if (!done) {
                    timeoutResult = 'noResponse';
                    socket?.send(JSON.stringify({ method: 'getPilot', id, params: {} }), WIZ_PORT, address, error => {
                        if (error) {
                            finish('sendFailed');
                        }
                    });
                }
            });
        })().catch(() => finish(timeoutResult));
    });
}

module.exports = { interfaceOptions, testConnection };

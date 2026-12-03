'use strict';

/*
 * Created with @iobroker/create-adapter v2.4.0
 */

const utils = require('@iobroker/adapter-core');
// const objectHelper = require('@apollon/iobroker-tools').objectHelper; // Common adapter utils
// const EventEmitter = require('node:events').EventEmitter;
const { createHmac, randomUUID, timingSafeEqual } = require('node:crypto');

const ip = require('ip');
// const os = require("node:os");
const dns = require('node:dns');

const AllDeviceAttributes = require('./lib/AllDeviceAttributes.js'); // Load attribute library
const ColorConv = require('./lib/colorconv.js'); // Load attribute library

const dgram = require('node:dgram');

const MAX_SIGNED_WRITES = 16;
const SIGNED_WRITE_EXPIRY = 10_000;
const SIGNED_REPLY_DRAIN = 1_000;
const SIGNED_REPLY_CLOCK_SKEW = 5;
const SIGNED_READBACK_DELAY = 200;
const PILOT_CHANNELS = ['r', 'g', 'b', 'w', 'c'];

/* eslint-disable jsdoc/check-tag-names -- checkJs needs standalone type declarations. */
/**
 * @typedef {{
 *   key: Buffer,
 *   params: Record<string, unknown> | (() => Record<string, unknown> | null | Promise<Record<string, unknown> | null>),
 *   prepared?: Promise<Record<string, unknown> | null>,
 *   sentParams?: Record<string, unknown>,
 *   kind?: string,
 *   outcome: {success?: boolean},
 *   dependency?: {success?: boolean},
 *   expiresAt: number,
 *   attempt: number,
 *   firstSentAt?: number,
 *   address?: string,
 *   endpointReceived?: boolean,
 *   timer?: ioBroker.Timeout
 * }} SignedWrite
 */
/**
 * @typedef {{pending: SignedWrite[], active?: SignedWrite, drain?: ioBroker.Timeout, lastColor?: SignedWrite['outcome']}} SignedWriteQueue
 */
/**
 * @typedef {{channels: Record<string, number>, revision: number, ignorePushUntil: number, sceneId?: number, temperature?: number}} SignedColor
 */
/* eslint-enable jsdoc/check-tag-names */

function colorViews(r, g, b) {
    return {
        rgb: [r, g, b],
        hsv: ColorConv.RGB2HSV(r, g, b),
        hsl: ColorConv.RGB2HSL(r, g, b),
        hex: ColorConv.RGB2HEX(r, g, b),
        hue: ColorConv.RGB2HUE(r, g, b),
    };
}

/**
 * @param {unknown} value Reported color channel value
 * @returns {value is number} Whether the value can be used as an RGB channel
 */
function isColorChannel(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 255;
}

function changesColor(kind) {
    return (
        kind === 'rgb' || kind === 'hue' || kind === 'scene' || kind === 'temperature' || kind?.startsWith('channel:')
    );
}

class Signifylights extends utils.Adapter {
    /**
     * @param {Partial<utils.AdapterOptions>} [options={}]
     */

    constructor(options) {
        super({
            ...options,
            name: 'signifylights',
        });

        this.HOST = ip.address(); //'0.0.0.0';
        this.PORTS = [38899, 38900];
        // nobody knows if eth0 exists - skip this here and rely on user provided MAC
        // this.MAC = os.networkInterfaces()['eth0'][0]['mac'].replace(/:/g, '').toUpperCase(); //JSON.stringify(os.networkInterfaces());//
        this.IP = ip.address();
        this.SOCKETS = {};
        this.ISONLINE = {};
        this.MESSAGEQUEUE = {};
        /* eslint-disable jsdoc/check-tag-names -- checkJs needs the entry types of these maps. */
        /** @type {Map<string, SignedWriteQueue>} */
        this.signedWrites = new Map();
        /** @type {Map<string, {r?: number, g?: number, b?: number}>} */
        this.reportedRGB = new Map();
        /** @type {Map<string, SignedColor>} */
        this.signedColors = new Map();
        /** @type {Map<string, ioBroker.Timeout>} */
        this.signedReadbackTimers = new Map();
        /* eslint-enable jsdoc/check-tag-names */
        this.signedReadbackNeeded = new Map();
        this.stopping = false;
        this.ipmap = {};
        this.maxAttempt = 10;
        this.sendTimeout = 1000;

        this.MESSAGEID = 1000;

        this.POLLER = null;
        this.timeoutList = {};

        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        // this.on("objectChange", this.onObjectChange.bind(this));
        // this.on("message", this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    async getIP(hostname) {
        const obj = await dns.promises.lookup(hostname).catch(error => {
            console.error(error);
        });
        return obj?.address;
    }

    async open_udp_sockets() {
        for (const i in this.PORTS) {
            this.ISONLINE[this.PORTS[i]] = false;
            this.SOCKETS[this.PORTS[i]] = dgram.createSocket('udp4');
            this.SOCKETS[this.PORTS[i]].bind(this.PORTS[i], this.HOST);

            this.SOCKETS[this.PORTS[i]].on('error', err => {
                this.log.debug(`server error:\n${err.stack}`);
                this.ISONLINE[this.PORTS[i]] = false;
                this.SOCKETS[this.PORTS[i]].close();
            });

            this.SOCKETS[this.PORTS[i]].on('message', (msg, client) => {
                this.ISONLINE[this.PORTS[i]] = true;

                //this.log.debug(`server got: ${msg} from ${client.address}:${client.port}`);

                this.WIZ__RECEIVE_MESSAGE(msg, client);
            });

            this.SOCKETS[this.PORTS[i]].on('listening', () => {
                this.ISONLINE[this.PORTS[i]] = true;
                // const address = this.SOCKETS[this.PORTS[i]].address();
                // this.log.debug(`server listening ${address.address}:${address.port}`);
            });
        }
    }

    WIZ__RECEIVE_MESSAGE(msg, client) {
        if (this.stopping) {
            return;
        }
        const objid = this.ipmap[client.address] || client.address;
        const queue = this.MESSAGEQUEUE[objid] || {};
        const entries = Object.entries(queue);
        const endpointCandidates = entries.filter(([, data]) => data.port === client.port);
        const source = `${client.address}:${client.port}`;
        if (!this.PORTS.includes(client.port) && endpointCandidates.length === 0) {
            this.log.warn(`UDP ${source}: unexpected source port; reply ignored`);
            return;
        }
        const signedDevice = this.WIZ__USES_SIGNING(objid);
        const signedEndpoint = signedDevice && this.PORTS.includes(client.port);
        // A signed device can also report its status on the other WiZ port.
        // Reachability evidence does not establish a match for any specific request.
        for (const [, data] of signedEndpoint ? entries : endpointCandidates) {
            data.endpointReceived = true;
        }
        const signedWrite = this.signedWrites.get(objid)?.active;
        if (signedWrite && signedEndpoint && (!signedWrite.address || signedWrite.address === client.address)) {
            signedWrite.endpointReceived = true;
        }
        if (!signedDevice && objid in this.MESSAGEQUEUE) {
            this.WIZ__UPDATE_STATES(objid, { online: true });
        }
        try {
            msg = JSON.parse(msg);
        } catch {
            this.log.warn(`UDP ${source}: malformed JSON reply; check device firmware/network`);
            return;
        }
        if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
            this.log.warn(`UDP ${source}: non-object JSON reply; check device firmware`);
            return;
        }
        // Only known method names and standard error descriptions are safe to log.
        const methods = ['getPilot', 'setPilot', 'getSystemConfig', 'registration', 'syncPilot'];
        const method = methods.includes(msg.method) ? msg.method : 'unknown';
        if (signedDevice && method === 'setPilot') {
            this.WIZ__RECEIVE_SIGNED_REPLY(objid, client, msg);
            return;
        }
        if (method === 'syncPilot' && msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)) {
            if (objid in this.MESSAGEQUEUE) {
                if (signedDevice && performance.now() >= this.WIZ__SIGNED_COLOR(objid).ignorePushUntil) {
                    this.WIZ__OBSERVE_SIGNED_COLOR(objid, msg.params);
                }
                this.WIZ__UPDATE_STATES(objid, msg.params);
                const message = Buffer.from(JSON.stringify({ method: 'syncPilot', result: { mac: this.MAC } }));
                const onSend = err => {
                    if (err) {
                        this.log.warn(`UDP ${source} syncPilot: acknowledgement send failed`);
                    }
                };
                try {
                    this.SOCKETS[38899].send(message, 0, message.length, 38899, client.address, onSend);
                } catch {
                    onSend(true);
                }
            }
            return;
        }
        const candidates = endpointCandidates.filter(([, data]) => data.message.method === msg.method);
        const hasID = Object.hasOwn(msg, 'id');
        let matches = hasID ? candidates.filter(([, data]) => msg.id === data.message.id) : candidates;
        // Legacy getPilot requests use ID 0 as a wildcard, but an exact ID always wins.
        if (hasID && matches.length === 0 && typeof msg.id === 'number' && method === 'getPilot') {
            matches = candidates.filter(([, data]) => data.message.id === 0);
        }
        for (const [, data] of hasID ? matches : candidates) {
            data.replyReceived = true;
        }
        const resultValid = msg.result && typeof msg.result === 'object' && !Array.isArray(msg.result);
        const hasError = Object.hasOwn(msg, 'error');
        const errorValid =
            msg.error && typeof msg.error === 'object' && !Array.isArray(msg.error) && Number.isInteger(msg.error.code);
        const rejected = errorValid || (resultValid && msg.result.success === false);
        let detail = '';
        if (rejected) {
            const descriptions = {
                '-32700': 'Parse error',
                '-32600': 'Invalid request',
                '-32601': 'Method not found',
                '-32602': 'Invalid params; check command parameters',
                '-32603': 'Internal error',
                '-32605': 'Security error; check device authentication requirements',
            };
            const code = Number.isInteger(msg.error?.code) ? msg.error.code : 'unknown';
            const description =
                descriptions[code] ||
                (Object.hasOwn(msg, 'error')
                    ? 'Device error (untrusted message omitted)'
                    : 'Device reported success=false');
            detail = `: rejected code=${code} ${description}`;
        }
        // Successful legacy polls are equivalent read-only snapshots. One snapshot
        // can satisfy all pending ID=0 polls, but must never consume a nonzero ID
        // when an id-less reply cannot distinguish it from a wildcard poll.
        const wildcardPolls = candidates.filter(([, data]) => data.message.id === 0);
        if (!hasID && method === 'getPilot' && resultValid && !hasError && !rejected && wildcardPolls.length > 0) {
            matches = wildcardPolls;
        }
        const pollSnapshot =
            method === 'getPilot' &&
            resultValid &&
            !hasError &&
            !rejected &&
            matches.length > 0 &&
            matches.every(([, data]) => data.message.id === 0);
        const ambiguous = matches.length > 1 && !pollSnapshot;
        if (ambiguous && !hasID && method !== 'getPilot') {
            // These concurrent requests stay indistinguishable after one times out.
            for (const [, data] of candidates) {
                data.idlessBlocked = true;
            }
        }
        const blocked = !hasID && !pollSnapshot && candidates.some(([, data]) => data.idlessBlocked);
        if (matches.length === 0 || ambiguous || blocked) {
            const reason = ambiguous
                ? 'ambiguous reply'
                : blocked
                  ? 'uncorrelated id-less reply (previous concurrency ambiguity)'
                  : 'unmatched reply (method/port/ID)';
            this.log.warn(`UDP ${source} ${method}: ${reason}${detail}; pending requests retained`);
            return;
        }
        const success =
            resultValid &&
            (['getPilot', 'getSystemConfig'].includes(method) ||
                (['setPilot', 'registration'].includes(method) && msg.result.success === true));
        if ((hasError && !errorValid) || (!rejected && !success)) {
            this.log.warn(`UDP ${source} ${method}: invalid result; pending request retained`);
            return;
        }
        if (signedDevice && method === 'getPilot' && !rejected) {
            const { revision } = this.WIZ__SIGNED_COLOR(objid);
            if (matches.every(([, data]) => data.colorRevision === revision)) {
                this.WIZ__OBSERVE_SIGNED_COLOR(objid, msg.result);
            } else {
                const readback = matches.find(([, data]) => data.readbackAddress)?.[1];
                if (readback?.colorRevision === revision && !this.signedReadbackNeeded.has(objid)) {
                    // This snapshot could have answered a poll sent before the write.
                    this.signedReadbackNeeded.set(objid, readback.readbackAddress);
                }
            }
        }
        for (const [queueID] of matches) {
            this.WIZ__REMOVE_MESSAGE(objid, queueID);
        }
        if (rejected) {
            this.log.warn(`UDP ${source} ${method}${detail}; retries stopped`);
        } else if (['getPilot', 'getSystemConfig'].includes(method)) {
            this.WIZ__UPDATE_STATES(objid, msg.result);
        } else if (method === 'registration') {
            this.WIZ__UPDATE_STATES(objid, { ip: client.address });
        }
    }

    WIZ__RECEIVE_SIGNED_REPLY(ip, client, msg) {
        const queue = this.signedWrites.get(ip);
        const write = queue?.active;
        if (
            !queue ||
            !write ||
            write.firstSentAt === undefined ||
            write.address !== client.address ||
            client.port !== 38899 ||
            Object.hasOwn(msg, 'id')
        ) {
            return;
        }
        const source = `${client.address}:${client.port}`;
        const hasError = Object.hasOwn(msg, 'error');
        const body = hasError ? msg.error : msg.result;
        const validBody =
            body &&
            typeof body === 'object' &&
            !Array.isArray(body) &&
            (hasError
                ? !Object.hasOwn(msg, 'result') && Number.isInteger(body.code)
                : typeof body.success === 'boolean');
        // A SHA-256 digest is 32 bytes and its standard Base64 encoding is 44 characters.
        if (
            !validBody ||
            typeof msg.hmac !== 'string' ||
            msg.hmac.length !== 44 ||
            !/^[A-Za-z0-9+/]{43}=$/.test(msg.hmac)
        ) {
            this.WIZ__WARN_SIGNED_REPLY(source);
            return;
        }
        const received = Buffer.from(msg.hmac, 'base64');
        const expected = createHmac('sha256', write.key).update(JSON.stringify(body)).digest();
        if (received.toString('base64') !== msg.hmac || !timingSafeEqual(received, expected)) {
            this.WIZ__WARN_SIGNED_REPLY(source);
            return;
        }
        if (!Number.isSafeInteger(body.sigTs) || body.sigTs <= 0) {
            this.WIZ__WARN_SIGNED_REPLY(source);
            return;
        }
        // The bulb supplies its own Unix seconds. Allow clock skew and same-second replies.
        if (body.sigTs < write.firstSentAt - SIGNED_REPLY_CLOCK_SKEW) {
            this.log.debug(`UDP ${source} setPilot: stale signed reply ignored`);
            return;
        }

        this.WIZ__UPDATE_STATES(ip, { online: true });
        if (hasError || !body.success) {
            const reason = hasError ? `code=${body.code}` : 'success=false';
            const hint =
                body.code === -32602 || body.code === -32605 ? '; check the WiZ home key, host clock and command' : '';
            this.log.warn(`UDP ${source} setPilot: rejected ${reason}${hint}; retries stopped`);
        } else {
            write.outcome.success = true;
            if (changesColor(write.kind)) {
                this.WIZ__SET_SIGNED_COLOR(ip, write.sentParams);
            } else {
                this.WIZ__SIGNED_COLOR(ip).revision++;
            }
            this.signedReadbackNeeded.set(ip, write.address);
            this.WIZ__SCHEDULE_SIGNED_READBACK(ip);
        }
        this.WIZ__FINISH_SIGNED_WRITE(ip, queue, write.attempt > 1);
    }

    WIZ__WARN_SIGNED_REPLY(source) {
        this.log.warn(
            `UDP ${source} setPilot: could not authenticate reply; check the selected WiZ home key and firmware`,
        );
    }

    async WIZ__UPDATE_STATES(ip, result) {
        try {
            const deviceId = ip.replace(/\./g, '_');
            const convert = AllDeviceAttributes.conv_wiz_iob;

            if (this.WIZ__USES_SIGNING(ip)) {
                const rgb = this.reportedRGB.get(ip) || {};
                let reportedColor = false;
                for (const channel of ['r', 'g', 'b']) {
                    const value = result[channel];
                    if (isColorChannel(value)) {
                        rgb[channel] = value;
                        reportedColor = true;
                    } else {
                        delete result[channel];
                    }
                }
                if (reportedColor) {
                    this.reportedRGB.set(ip, rgb);
                    if (rgb.r !== undefined && rgb.g !== undefined && rgb.b !== undefined) {
                        result = { ...result, ...colorViews(rgb.r, rgb.g, rgb.b) };
                    }
                }
            }

            result.ip = ip;
            if (!('online' in result)) {
                result.online = true;
            }

            for (const key in result) {
                if (key in convert) {
                    if (['hsv', 'hsl', 'rgb', 'drvConf'].includes(key)) {
                        result[key] = JSON.stringify(result[key]);
                    }
                    if (key == 'temp' && result[key] == 0) {
                        // temp key 0 means unknown - which is invalid to set
                        // skip it
                        continue;
                    }
                    if (key == 'online') {
                        this.setState(`${deviceId}.${convert[key]}`, {
                            val: result[key],
                            ack: true,
                            expire: +this.config.listed_online,
                        });
                    } else {
                        this.setState(`${deviceId}.${convert[key]}`, { val: result[key], ack: true });
                    }
                }
            }
        } catch (err) {
            //this.log.debug(`__ERROR ->  ${FUNCTION_NAME} [ ${ip} : ${name} ]`);
            this.log.error(err);
        }
    }

    WIZ__SIGNED_COLOR(ip) {
        let color = this.signedColors.get(ip);
        if (!color) {
            color = { channels: {}, revision: 0, ignorePushUntil: 0 };
            this.signedColors.set(ip, color);
        }
        return color;
    }

    WIZ__OBSERVE_SIGNED_COLOR(ip, report) {
        const color = this.WIZ__SIGNED_COLOR(ip);
        const sceneId = Number.isInteger(report.sceneId) && report.sceneId >= 0 ? report.sceneId : color.sceneId;
        const temperature = Number.isInteger(report.temp) && report.temp >= 0 ? report.temp : color.temperature;
        if (
            (color.sceneId !== undefined && sceneId !== color.sceneId) ||
            (color.temperature !== undefined && temperature !== color.temperature) ||
            sceneId > 0 ||
            temperature > 0
        ) {
            color.channels = {};
        }
        color.sceneId = sceneId;
        color.temperature = temperature;
        for (const channel of PILOT_CHANNELS) {
            if (isColorChannel(report[channel])) {
                color.channels[channel] = report[channel];
            }
        }
    }

    WIZ__SET_SIGNED_COLOR(ip, params = {}) {
        const color = this.WIZ__SIGNED_COLOR(ip);
        color.channels = {};
        color.sceneId = undefined;
        color.temperature = undefined;
        color.revision++;
        // An unsolicited status report may have been emitted before the write took effect.
        color.ignorePushUntil = performance.now() + SIGNED_REPLY_DRAIN;
        this.WIZ__OBSERVE_SIGNED_COLOR(ip, params);
    }

    WIZ__SCHEDULE_SIGNED_READBACK(ip) {
        const queue = this.MESSAGEQUEUE[ip];
        if (
            this.stopping ||
            !queue ||
            !this.signedReadbackNeeded.has(ip) ||
            this.signedReadbackTimers.has(ip) ||
            Object.values(queue).some(data => data.readbackAddress)
        ) {
            return;
        }
        const timer = this.setTimeout(() => {
            this.signedReadbackTimers.delete(ip);
            const address = this.signedReadbackNeeded.get(ip);
            if (this.signedReadbackNeeded.delete(ip)) {
                this.WIZ__QUEUE_MESSAGE('getPilot', 0, {}, ip, 38899, address);
            }
        }, SIGNED_READBACK_DELAY);
        if (timer) {
            this.signedReadbackTimers.set(ip, timer);
        }
    }

    WIZ__REMOVE_MESSAGE(ip, queueID) {
        const queue = this.MESSAGEQUEUE[ip];
        const readback = queue?.[queueID]?.readbackAddress;
        if (queue) {
            delete queue[queueID];
        }
        if (readback) {
            this.WIZ__SCHEDULE_SIGNED_READBACK(ip);
        }
    }

    WIZ__QUEUE_MESSAGE(method, id, params, ip, port, readbackAddress = '') {
        if (this.stopping) {
            return;
        }
        const queueID = randomUUID();
        const data = {
            ip: ip,
            port: port,
            attempt: 0,
            replyReceived: false,
            endpointReceived: false,
            sendFailed: false,
            idlessBlocked: false,
            readbackAddress,
            message: {
                method: method,
                id: id,
                params: params,
            },
            message_buffer: Buffer.from(JSON.stringify({ method, id, params })),
        };

        try {
            this.MESSAGEQUEUE[ip][queueID] = data;
            this.WIZ__SEND_MESSAGE(ip, queueID, this);
        } catch (e) {
            this.log.warn(`MSG QUEUE: IP: ${ip}Error: ${e}`);
        }
    }

    async WIZ__SEND_MESSAGE(ip, queueID, that) {
        if (that.stopping || !that.MESSAGEQUEUE[ip]?.[queueID]) {
            return;
        }
        const realip = that.MESSAGEQUEUE[ip][queueID].readbackAddress || (await that.getIP(ip));
        if (that.stopping) {
            return;
        }
        if (!realip) {
            that.log.error(`WIZ__SEND_MESSAGE: cannot find ip of ${ip}`);
            that.WIZ__REMOVE_MESSAGE(ip, queueID);
            return;
        }
        const pending = that.MESSAGEQUEUE[ip]?.[queueID];
        const maxAttempt = pending?.readbackAddress ? 2 : that.maxAttempt;
        if (
            ip in that.MESSAGEQUEUE &&
            queueID in that.MESSAGEQUEUE[ip] &&
            that.MESSAGEQUEUE[ip][queueID]['attempt'] < maxAttempt
        ) {
            that.ipmap[realip] = ip;
            that.ipmap[ip] = realip;

            that.MESSAGEQUEUE[ip][queueID]['attempt'] = ++that.MESSAGEQUEUE[ip][queueID]['attempt'];
            if (pending.attempt === 1 && pending.message.method === 'getPilot' && that.WIZ__USES_SIGNING(ip)) {
                // A late reply to an earlier attempt still belongs to the revision first queried.
                pending.colorRevision = that.WIZ__SIGNED_COLOR(ip).revision;
            }

            that.log.debug(
                `Nachricht ${queueID} gesendet -> ${ip} ${realip} Versuch: ${that.MESSAGEQUEUE[ip][queueID]['attempt']}`,
            );
            const { message_buffer: buffer, port } = that.MESSAGEQUEUE[ip][queueID];
            const onSend = err => {
                if (err) {
                    const data = that.MESSAGEQUEUE[ip]?.[queueID];
                    if (data) {
                        data.sendFailed = true;
                        that.log.warn(`UDP ${realip}:${data.port} ${data.message.method}: send failed`);
                    }
                }
            };
            try {
                that.SOCKETS[port].send(buffer, 0, buffer.length, port, realip, onSend);
            } catch {
                onSend(true);
            }

            const timeoutid = that.setTimeout(function () {
                that.WIZ__SEND_MESSAGE(ip, queueID, that);
                delete that.timeoutList[timeoutid];
            }, that.sendTimeout);
            if (!timeoutid) {
                that.log.error('ERROR ERROR NO timeoutid returned');
            }
            that.timeoutList[timeoutid] = true;
        } else if (
            ip in that.MESSAGEQUEUE &&
            queueID in that.MESSAGEQUEUE[ip] &&
            that.MESSAGEQUEUE[ip][queueID]['attempt'] >= maxAttempt
        ) {
            const data = that.MESSAGEQUEUE[ip][queueID];
            const reason = data.replyReceived
                ? 'no matching reply (device replied)'
                : data.endpointReceived
                  ? 'no matching reply (device traffic received)'
                  : data.sendFailed
                    ? 'send failure; no reply received'
                    : 'no reply received';
            that.log.warn(`UDP ${realip}:${data.port} ${data.message.method}: retries exhausted; ${reason}`);
            that.WIZ__REMOVE_MESSAGE(ip, queueID);
            if (!data.endpointReceived && !data.readbackAddress) {
                that.WIZ__UPDATE_STATES(ip, { online: false });
            }
        }
    }

    WIZ__QUEUE_SIGNED_WRITE(ip, key, params, kind) {
        if (this.stopping) {
            return;
        }
        if (!this.MESSAGEQUEUE[ip]) {
            this.log.warn(`UDP ${ip}:38899 setPilot: device queue unavailable`);
            return;
        }
        let queue = this.signedWrites.get(ip);
        if (!queue) {
            queue = { pending: [] };
            this.signedWrites.set(ip, queue);
        }
        this.WIZ__EXPIRE_SIGNED_WRITES(ip, queue);
        const tail = queue.pending.at(-1);
        const replaceTail = kind !== undefined && kind !== 'scene' && tail?.kind === kind;
        const needsColor = kind === 'hue' || kind === 'speed' || kind?.startsWith('channel:');
        const dependency = needsColor ? (replaceTail ? tail?.dependency : queue.lastColor) : undefined;
        const full = queue.pending.length + Number(!!queue.active) >= MAX_SIGNED_WRITES;
        if (full && !replaceTail) {
            if (params?.state !== false) {
                this.log.warn(`UDP ${ip}:38899 setPilot: signed write queue full; new command was not sent`);
                return;
            }
            this.log.warn(
                `UDP ${ip}:38899 setPilot: signed write queue full; replaced the last pending command with power off`,
            );
        }
        if (replaceTail || full) {
            queue.pending.pop();
        }
        const outcome = {};
        queue.pending.push({
            key,
            params,
            kind,
            dependency,
            outcome,
            expiresAt: performance.now() + SIGNED_WRITE_EXPIRY,
            attempt: 0,
        });
        if (changesColor(kind)) {
            // Keep the outcome even if this command expires before a dependent one is queued.
            queue.lastColor = outcome;
        }
        this.WIZ__START_SIGNED_WRITE(ip, queue);
    }

    WIZ__EXPIRE_SIGNED_WRITES(ip, queue) {
        const now = performance.now();
        const count = queue.pending.length;
        queue.pending = queue.pending.filter(write => write.expiresAt > now);
        if (queue.pending.length < count) {
            this.log.warn(`UDP ${ip}:38899 setPilot: expired signed commands were not sent`);
        }
    }

    WIZ__START_SIGNED_WRITE(ip, queue) {
        if (this.stopping || queue.active || queue.drain) {
            return;
        }
        this.WIZ__EXPIRE_SIGNED_WRITES(ip, queue);
        let write = queue.pending.shift();
        while (write?.dependency && write.dependency.success !== true) {
            this.log.warn(`UDP ${ip}:38899 setPilot: skipped signed command because its prerequisite did not succeed`);
            write = queue.pending.shift();
        }
        if (!write) {
            this.signedWrites.delete(ip);
            return;
        }
        queue.active = write;
        void this.WIZ__SEND_SIGNED_WRITE(ip, queue, write);
    }

    /**
     * @param {string} ip Configured device address
     * @param {SignedWriteQueue} queue Device write queue
     * @param {SignedWrite} write Active command
     */
    async WIZ__SEND_SIGNED_WRITE(ip, queue, write) {
        const attempt = ++write.attempt;
        const isCurrent = () => !this.stopping && queue.active === write && write.attempt === attempt;
        const source = `${ip}:38899`;
        try {
            // Bound the attempt even when address lookup or command preparation stalls.
            write.timer = this.setTimeout(() => {
                if (!isCurrent()) {
                    return;
                }
                write.timer = undefined;
                if (attempt < this.maxAttempt) {
                    void this.WIZ__SEND_SIGNED_WRITE(ip, queue, write);
                } else {
                    this.log.warn(`UDP ${source} setPilot: retries exhausted without a matching authenticated reply`);
                    if (write.firstSentAt !== undefined) {
                        if (changesColor(write.kind)) {
                            // The bulb may have applied the write even though no reply was verified.
                            this.WIZ__SET_SIGNED_COLOR(ip);
                        }
                        if (!write.endpointReceived) {
                            this.WIZ__UPDATE_STATES(ip, { online: false });
                        }
                    }
                    this.WIZ__FINISH_SIGNED_WRITE(ip, queue, write.firstSentAt !== undefined);
                }
            }, this.sendTimeout);
            if (!write.timer) {
                this.WIZ__FINISH_SIGNED_WRITE(ip, queue, write.firstSentAt !== undefined);
                return;
            }

            // Instantiate only at the head of the queue, once even if DNS or preparation stalls.
            write.prepared ??= Promise.resolve()
                .then(() => {
                    if (this.stopping) {
                        return null;
                    }
                    return typeof write.params === 'function' ? write.params() : write.params;
                })
                .catch(() => {
                    if (!this.stopping) {
                        this.log.warn(`UDP ${source} setPilot: could not prepare signed command`);
                    }
                    return null;
                });
            const [realip, params] = await Promise.all([this.getIP(ip), write.prepared]);
            if (!isCurrent()) {
                return;
            }
            if (!params || (write.firstSentAt === undefined && performance.now() >= write.expiresAt)) {
                if (params) {
                    this.log.warn(`UDP ${source} setPilot: expired signed command was not sent`);
                }
                this.WIZ__FINISH_SIGNED_WRITE(ip, queue, false);
                return;
            }
            if (!realip) {
                this.log.warn(`UDP ${source} setPilot: could not resolve device address`);
                return;
            }
            const sigTs = Math.floor(Date.now() / 1000);
            const signedParams = { ...params, sigTs };
            const hmac = createHmac('sha256', write.key).update(JSON.stringify(signedParams)).digest('base64');
            const buffer = Buffer.from(JSON.stringify({ method: 'setPilot', env: 'pro', params: signedParams, hmac }));
            this.SOCKETS[38899].send(buffer, 0, buffer.length, 38899, realip, err => {
                if (err && isCurrent()) {
                    this.log.warn(`UDP ${source} setPilot: signed send failed`);
                }
            });
            write.firstSentAt ??= sigTs;
            write.address = realip;
            write.sentParams = params;
            this.ipmap[realip] = ip;
            this.ipmap[ip] = realip;
        } catch {
            if (isCurrent()) {
                this.log.warn(`UDP ${source} setPilot: signed send failed; check the device address and UDP socket`);
                if (!write.timer) {
                    this.WIZ__FINISH_SIGNED_WRITE(ip, queue, write.firstSentAt !== undefined);
                }
            }
        }
    }

    /**
     * @param {string} ip Configured device address
     * @param {SignedWriteQueue} queue Device write queue
     * @param {boolean} drain Whether earlier attempts can still have replies in flight
     */
    WIZ__FINISH_SIGNED_WRITE(ip, queue, drain) {
        this.clearTimeout(queue.active?.timer);
        queue.active = undefined;
        if (drain) {
            // A retry can leave replies in flight even after success, rejection or exhaustion.
            queue.drain = this.setTimeout(() => {
                queue.drain = undefined;
                this.WIZ__START_SIGNED_WRITE(ip, queue);
            }, SIGNED_REPLY_DRAIN);
        }
        if (!queue.drain) {
            this.WIZ__START_SIGNED_WRITE(ip, queue);
        }
    }

    WIZ__GET_MESSAGEID() {
        const messageID = this.MESSAGEID;
        this.MESSAGEID = this.MESSAGEID + 1;
        if (this.MESSAGEID > 9999) {
            this.MESSAGEID = 1000;
        }
        return messageID;
    }

    WIZ__REGISTER(client_ip) {
        this.WIZ__QUEUE_MESSAGE(
            'registration',
            this.WIZ__GET_MESSAGEID(),
            { phoneMac: this.MAC, phoneIp: this.IP, register: true },
            client_ip,
            38899,
        );
    }

    WIZ__GETPILOT(client_ip) {
        this.WIZ__QUEUE_MESSAGE('getPilot', 0, {}, client_ip, 38899);
    }

    WIZ__SIGNING_HOME(client_ip) {
        const device = this.config?.devices?.find(device => device.active == true && device.ip === client_ip);
        return device?.signingHome;
    }

    WIZ__USES_SIGNING(client_ip) {
        const home = this.WIZ__SIGNING_HOME(client_ip);
        return home !== undefined && home !== 'unsigned';
    }

    /**
     * @param {string} client_ip Configured device address
     * @param params Command parameters or a function that prepares a signed command
     * @param {string} [kind] Command type, used for replacement and prerequisites
     */
    WIZ__SETPILOT(client_ip, params, kind) {
        const home = this.WIZ__SIGNING_HOME(client_ip);
        if (home === undefined || home === 'unsigned') {
            this.WIZ__QUEUE_MESSAGE('setPilot', this.WIZ__GET_MESSAGEID(), params, client_ip, 38899);
            return;
        }
        if (home !== 'home1' && home !== 'home2') {
            this.log.warn(`UDP ${client_ip}:38899 setPilot: select a valid WiZ signing home in the device settings`);
            return;
        }
        const key = home === 'home1' ? this.config.udpSigningKey : this.config.udpSigningKey2;
        if (typeof key !== 'string' || key.length !== 32 || !/^[0-9a-f]+$/i.test(key)) {
            const number = home === 'home1' ? 1 : 2;
            this.log.warn(
                `UDP ${client_ip}:38899 setPilot: enter the 32-character hexadecimal UDP signing key for WiZ home ${number} in Main settings`,
            );
            return;
        }
        this.WIZ__QUEUE_SIGNED_WRITE(client_ip, Buffer.from(key, 'hex'), params, kind);
    }

    WIZ__GETSYSTEMCONFIG(client_ip) {
        this.WIZ__QUEUE_MESSAGE('getSystemConfig', this.WIZ__GET_MESSAGEID(), {}, client_ip, 38899);
    }

    WIZ__SET_STATE(client_ip, state) {
        this.WIZ__SETPILOT(client_ip, { state: state });
    }

    WIZ__SET_DIMMING(client_ip, state) {
        this.WIZ__SETPILOT(client_ip, { dimming: state }, 'dimming');
    }

    WIZ__SET_COLORTEMP(client_ip, state) {
        if (!this.WIZ__USES_SIGNING(client_ip)) {
            this.WIZ__UPDATE_STATES(client_ip, { sceneid: 0 });
        }
        this.WIZ__SETPILOT(client_ip, { temp: state }, 'temperature');
    }

    /**
     * @param {string} client_ip Configured device address
     * @param {string} [changedChannel] Color channel that triggered the write
     * @param {unknown} [changedValue] Value written to that channel
     */
    async WIZ__SET_COLOR(client_ip, changedChannel, changedValue) {
        if (this.WIZ__USES_SIGNING(client_ip)) {
            this.WIZ__SETPILOT(
                client_ip,
                () => {
                    if (!changedChannel || !PILOT_CHANNELS.includes(changedChannel) || !isColorChannel(changedValue)) {
                        this.log.warn(`Cannot set color channel for ${client_ip}: missing or invalid channel value`);
                        return null;
                    }
                    const channels = { ...this.WIZ__SIGNED_COLOR(client_ip).channels, [changedChannel]: changedValue };
                    const completeRGB = ['r', 'g', 'b'].every(channel => isColorChannel(channels[channel]));
                    const requiredKnown =
                        changedChannel === 'w' || changedChannel === 'c'
                            ? isColorChannel(channels[changedChannel === 'w' ? 'c' : 'w'])
                            : completeRGB;
                    if (!requiredKnown) {
                        this.log.warn(`Cannot set color channel for ${client_ip}: companion channels are unknown`);
                        return null;
                    }
                    const params = {};
                    for (const channel of PILOT_CHANNELS) {
                        if ((completeRGB || channel === 'w' || channel === 'c') && isColorChannel(channels[channel])) {
                            params[channel] = channels[channel];
                        }
                    }
                    return params;
                },
                changedChannel ? `channel:${changedChannel}` : undefined,
            );
            return;
        }

        const params = {};
        params.r = await this.WIZ__GET_IOB_STATE(client_ip, 'led.r');
        params.g = await this.WIZ__GET_IOB_STATE(client_ip, 'led.g');
        params.b = await this.WIZ__GET_IOB_STATE(client_ip, 'led.b');
        params.w = await this.WIZ__GET_IOB_STATE(client_ip, 'led.w');
        params.c = await this.WIZ__GET_IOB_STATE(client_ip, 'led.c');

        for (const key in params) {
            if (params[key] == null) {
                delete params[key];
            } else {
                params[key] = params[key]['val'];
            }
        }

        const rgb = [params.r, params.g, params.b];
        this.WIZ__SET_COLOR_RGB(client_ip, rgb);

        this.WIZ__UPDATE_STATES(client_ip, { sceneid: 0 });
        this.WIZ__SETPILOT(client_ip, params);
    }
    WIZ__SET_COLOR_HEX(client_ip, hex) {
        if (hex.startsWith('#')) {
            hex = hex.substring(1);
        }
        this.WIZ__SET_COLOR_RGB(client_ip, ColorConv.HEX2RGB(hex));
    }
    WIZ__SET_COLOR_HSL(client_ip, hsl) {
        if (!Array.isArray(hsl)) {
            hsl = JSON.parse(hsl);
        }
        this.WIZ__SET_COLOR_RGB(client_ip, ColorConv.HSL2RGB(hsl[0], hsl[1], hsl[2]));
    }
    WIZ__SET_COLOR_HSV(client_ip, hsv) {
        if (!Array.isArray(hsv)) {
            hsv = JSON.parse(hsv);
        }
        this.WIZ__SET_COLOR_RGB(client_ip, ColorConv.HSV2RGB(hsv[0], hsv[1], hsv[2]));
    }
    async WIZ__SET_COLOR_HUE(client_ip, hue) {
        try {
            if (typeof hue !== 'number' || !Number.isFinite(hue) || hue < 0 || hue > 360) {
                this.log.warn(`Cannot set hue for ${client_ip}: expected a number between 0 and 360`);
                return;
            }

            if (this.WIZ__USES_SIGNING(client_ip)) {
                this.WIZ__SETPILOT(
                    client_ip,
                    async () => {
                        const rgb = await this.WIZ__GET_HUE_RGB(client_ip, hue, true);
                        return rgb ? { r: rgb[0], g: rgb[1], b: rgb[2] } : null;
                    },
                    'hue',
                );
                return;
            }
            const rgb = await this.WIZ__GET_HUE_RGB(client_ip, hue, false);
            if (rgb) {
                this.WIZ__SET_COLOR_RGB(client_ip, rgb);
            }
        } catch (err) {
            this.log.warn(`Cannot set hue for ${client_ip}: ${err}`);
        }
    }

    async WIZ__GET_HUE_RGB(client_ip, hue, signed) {
        const rgb = signed
            ? ['r', 'g', 'b'].map(channel => this.WIZ__SIGNED_COLOR(client_ip).channels[channel])
            : (await Promise.all(['led.r', 'led.g', 'led.b'].map(key => this.WIZ__GET_IOB_STATE(client_ip, key)))).map(
                  state => state?.val,
              );
        const [r, g, b] = rgb;
        if (!isColorChannel(r) || !isColorChannel(g) || !isColorChannel(b)) {
            this.log.warn(`Cannot set hue for ${client_ip}: current RGB color is missing or invalid`);
            return;
        }
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        const saturation = max === 0 ? 0 : ((max - min) / max) * 100;
        const value = (max / 255) * 100;
        return ColorConv.HSV2RGB(hue, saturation, value);
    }

    WIZ__SET_COLOR_RGB(client_ip, rgb) {
        if (!Array.isArray(rgb)) {
            rgb = JSON.parse(rgb);
        }
        const params = { r: rgb[0], g: rgb[1], b: rgb[2] };
        if (!this.WIZ__USES_SIGNING(client_ip)) {
            this.WIZ__UPDATE_STATES(client_ip, {
                sceneid: 0,
                ...colorViews(params.r, params.g, params.b),
                rgb,
                ...params,
                c: 0,
                w: 0,
            });
        }
        this.WIZ__SETPILOT(client_ip, params, 'rgb');
    }

    WIZ__SET_SPEED(client_ip, state) {
        this.WIZ__SETPILOT(client_ip, { speed: state }, 'speed');
    }

    WIZ__SET_SCENE(client_ip, state) {
        this.WIZ__SETPILOT(client_ip, { sceneid: state }, 'scene');
    }

    async WIZ__GET_IOB_STATE(ip, key) {
        const client_ip = ip.replace(/\./g, '_');
        return await this.getStateAsync(`${client_ip}.${key}`);
    }

    /**
     * Is called when databases are connected and adapter received configuration.
     */
    async onReady() {
        // const that = this;
        // Initialize your adapter here
        // Reset the connection indicator during startup
        this.setState('info.connection', false, true);

        if (!(this.config.bind_ip && this.config.bind_ip.length > 0)) {
            this.log.error('adapter is unconfigured, bind ip missing');
        } else {
            this.HOST = this.config.bind_ip;
            this.log.info(`config bind ip address: ${this.config.bind_ip}`);
            if (
                this.config.register_devices === true &&
                !(
                    this.config.udpip &&
                    this.config.udpip.length > 0 &&
                    this.config.udpmac &&
                    this.config.udpmac.length > 0
                )
            ) {
                this.log.error('adapter is unconfigured, udp target ip and/or udp mac address for auto update missing');
            } else {
                if (this.config.register_devices === true) {
                    this.log.info('config register devices for auto update: enabled');
                    this.IP = this.config.udpip;
                    this.log.info(`config udp target IP for auto update: ${this.config.udpip}`);
                    this.MAC = this.config.udpmac.replace(/:/g, '').toUpperCase();
                    this.log.info(`config udp mac address for auto update: ${this.MAC}`);
                }
                await this.open_udp_sockets();

                await this.WIZ__INIT_ALL_DEVICES();

                this.setState('info.connection', true, true);
            }
        }
    }

    /**
     * Is called when adapter shuts down - callback has to be called under any circumstances!
     *
     * @param {() => void} callback Callback supplied by ioBroker
     */
    onUnload(callback) {
        this.stopping = true;
        try {
            for (const queue of this.signedWrites.values()) {
                this.clearTimeout(queue.active?.timer);
                this.clearTimeout(queue.drain);
            }
            this.signedWrites.clear();
            for (const timer of this.signedReadbackTimers.values()) {
                this.clearTimeout(timer);
            }
            this.signedReadbackTimers.clear();
            this.signedReadbackNeeded.clear();
            this.signedColors.clear();
            this.reportedRGB.clear();
            for (const i in this.SOCKETS) {
                this.SOCKETS[i].close();
                this.ISONLINE[i] = false;
            }
            if (this.POLLER) {
                clearInterval(this.POLLER);
            }
            for (const i in this.timeoutList) {
                clearTimeout(this.timeoutList[i]);
            }
            this.timeoutList = {};

            callback();
        } catch {
            callback();
        }
    }

    /**
     * Is called if a subscribed state changes
     *
     * @param {string} id ID of the changed state
     * @param {ioBroker.State | null | undefined} state New state value
     */
    onStateChange(id, state) {
        if (this.stopping) {
            return;
        }
        if (state) {
            // The state was changed
            if (state.ack == false) {
                const state_name = id.split('.').slice(-2).join('.');

                // The evaluated handler references this variable by name.
                // eslint-disable-next-line @typescript-eslint/no-unused-vars
                const client_ip = id.split('.').slice(2, 3).join().replace(/_/g, '.');

                // The evaluated handler references this variable by name.
                // eslint-disable-next-line @typescript-eslint/no-unused-vars
                const state_value = state.val;
                eval(AllDeviceAttributes.get_on_function(state_name));
                //this.log.info(`state ${state_name} changed: ${state.val} (ack = ${state.ack}) ${JSON.stringify(state)}`);
            }
        } else {
            // The state was deleted
            // ToDo: register again ????
            //this.log.info(`state ${id} deleted`);
        }
    }

    async WIZ__INIT_ALL_DEVICES() {
        const FUNCTION_NAME = 'WIZ__INIT_ALL_DEVICES';
        //this.log.debug(`_START -> ${FUNCTION_NAME}`);

        try {
            const devices = this.config.devices;
            let ip;
            let name;
            for (const k in devices) {
                if (devices[k].active == true) {
                    ip = devices[k].ip;
                    name = devices[k].name;
                    await this.WIZ__INIT_DEVICE(ip, name);
                }
            }

            const deviceStates = AllDeviceAttributes.defaults;
            if (deviceStates) {
                for (const statename in deviceStates) {
                    const state = deviceStates[statename];
                    if ('on' in state) {
                        this.subscribeStates(`*.${statename}`);
                    }
                }
            }
            //this.log.debug(`_END -> ${FUNCTION_NAME}`);
        } catch (err) {
            this.log.debug(`_ERROR -> ${FUNCTION_NAME}`);
            this.log.error(err);
        }
    }

    async WIZ__INIT_DEVICE(ip, name) {
        const FUNCTION_NAME = 'WIZ__INIT_DEVICES';
        this.log.debug(`__START ->  ${FUNCTION_NAME} [ ${ip} : ${name} ]`);

        try {
            const deviceId = ip.replace(/\./g, '_');
            this.MESSAGEQUEUE[ip] = Object.fromEntries(
                Object.entries(this.MESSAGEQUEUE[ip] || {}).filter(([, data]) => data.readbackAddress),
            );
            this.log.debug(`-> CREATE Device: ${deviceId}`);

            let deviceStates = AllDeviceAttributes.MINIMAL();
            let deviceType = 'MINIMAL';

            const obj = await this.getStateAsync(`${deviceId}.system.moduleName`);

            if (obj && typeof obj.val === 'string' && obj.val.length > 5) {
                deviceType = obj.val;
                //this.log.warn(deviceType);
            }
            this.log.debug(`-> CREATE DeviceType: ${deviceType}`);

            if (deviceType == 'MINIMAL') {
                // reschedule until we know device type...
                const timeoutid = this.setTimeout(() => {
                    this.WIZ__INIT_DEVICE(ip, name);
                    delete this.timeoutList[timeoutid];
                }, 5000);
                if (!timeoutid) {
                    this.log.error('ERROR ERROR NO ${timeoutid} returned');
                }
                this.timeoutList[timeoutid] = true;
            }

            if (eval(`typeof AllDeviceAttributes.${deviceType}() !== "undefined"`)) {
                this.log.debug(`-> CREATE DeviceType: EVAL ${deviceType}`);
                deviceStates = eval(`AllDeviceAttributes.${deviceType}()`);
            }

            if (deviceStates) {
                await this.extendObjectAsync(deviceId, {
                    type: 'device',
                    common: {
                        name: `Device: ${name} - ${ip}`,
                    },
                    native: {
                        ip: ip,
                        name: name,
                        mac: '', // ToDo:
                    },
                });

                for (const statename in deviceStates) {
                    const state = deviceStates[statename];

                    const channelId = statename.split('.').slice(0, 1).join();

                    if (channelId !== statename) {
                        //this.log.debug(`-> CREATE CHANNEL: ${deviceId}.${channelId}`);
                        await this.extendObjectAsync(`${deviceId}.${channelId}`, {
                            type: 'channel',
                            common: {
                                name: `Channel: ${channelId}`,
                            },
                            native: {},
                        });
                    }

                    //this.log.debug(`-> CREATE STATE: ${deviceId}.${statename}`);
                    await this.extendObjectAsync(`${deviceId}.${statename}`, {
                        type: 'state',
                        common: state.common,
                    });
                }
            }

            const reg = await this.WIZ__GET_IOB_STATE(ip, 'system.register');
            if (this.stopping) {
                return;
            }
            if (this.config.register_devices == true && reg != null && reg.val == true) {
                this.WIZ__REGISTER(ip);
            }
            this.WIZ__GETSYSTEMCONFIG(ip);
            this.WIZ__GETPILOT(ip);
            if (this.config.polling_intervall > 0) {
                this.POLLER = this.setInterval(this.WIZ__GETPILOT.bind(this), this.config.polling_intervall * 1000, ip);
            }

            //this.log.debug(`__END ->  ${FUNCTION_NAME} [ ${ip} : ${name} ]`);
        } catch (err) {
            this.log.debug(`__ERROR ->  ${FUNCTION_NAME} [ ${ip} : ${name} ]`);
            this.log.error(err);
        }
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    /**
     * @param {Partial<utils.AdapterOptions>} [options] Adapter options
     */
    module.exports = options => new Signifylights(options);
} else {
    // otherwise start the instance directly
    new Signifylights();
}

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
const { interfaceOptions, testConnection } = require('./lib/setup.js');
const { signedReplyClockSkewSeconds: DEFAULT_SIGNED_REPLY_CLOCK_SKEW } = require('./io-package.json').native;

const MAX_SIGNED_WRITES = 16;
const SIGNED_WRITE_EXPIRY = 10_000;
const SIGNED_REPLY_DRAIN = 1_000;
const SIGNED_READBACK_DELAY = 200;
const SIGNED_READBACK_TIMEOUT = 2500;
const SIGNED_COLOR_WAIT = 3500;
const DEFAULT_STATIC_TEMP = 3000;
const RGB_CHANNELS = ['r', 'g', 'b'];
const PILOT_CHANNELS = [...RGB_CHANNELS, 'w', 'c'];
const COLOR_FIELDS = [...PILOT_CHANNELS, 'sceneId', 'sceneid', 'temp', 'rgb', 'hsv', 'hsl', 'hex', 'hue'];
const WIZ_METHODS = ['getPilot', 'setPilot', 'getSystemConfig', 'registration', 'syncPilot', 'firstBeat'];
const WIZ_CONNECTIVITY_PROBE = Buffer.from('test');
const UDP_DEBUG_INTERVAL = 60_000;
const PILOT_DEBUG_HISTORY_LIMIT = 64;
const PILOT_DEBUG_HISTORY_MS = 15_000;
const UDP_TRACE_INTERVAL = 5_000;
const UDP_TRACE_LIMIT = 8;
const CONTROL_STATES = new Set(
    Object.keys(AllDeviceAttributes.defaults).filter(name => Object.hasOwn(AllDeviceAttributes.defaults[name], 'on')),
);

/* eslint-disable jsdoc/check-tag-names -- checkJs needs standalone type declarations. */
/**
 * @typedef {{address: string, mac?: string, responseCount: number}} DeviceEndpoint
 */
/**
 * @typedef {{
 *   key: Buffer,
 *   params: Record<string, unknown> | (() => Record<string, unknown> | null | Promise<Record<string, unknown> | null>),
 *   sentParams?: Record<string, unknown>,
 *   kind?: string,
 *   outcome: {id: string, success?: boolean},
 *   dependency?: {id: string, success?: boolean},
 *   queuedAt: number,
 *   attemptStartedAt?: number,
 *   lastSendAt?: number,
 *   expiresAt: number,
 *   attempt: number,
 *   firstSentAt?: number,
 *   endpoint?: DeviceEndpoint,
 *   endpointReceived?: boolean,
 *   timer?: ioBroker.Timeout
 * }} SignedWrite
 */
/**
 * @typedef {{pending: SignedWrite[], active?: SignedWrite, drain?: ioBroker.Timeout, lastColor?: SignedWrite['outcome']}} SignedWriteQueue
 */
/**
 * @typedef {{channels: Record<string, number>, sceneId?: number, temp?: number, white?: boolean}} PilotColor
 */
/**
 * @typedef {{
 *   promise: Promise<void>, resolve: () => void, readyAt: number,
 *   revision?: number, startedAt?: number, id?: string, deadline?: ioBroker.Timeout, traceId: string
 * }} SignedReadback
 */
/**
 * @typedef {{
 *   observed: PilotColor, intent?: PilotColor, lastRgb?: {r: number, g: number, b: number},
 *   lastWhite?: {w: number, c: number},
 *   lastStatic?: {r: number, g: number, b: number} | {temp: number} | {w: number, c: number},
 *   rgbObserved?: boolean,
 *   revision: number, guardUntil: number, readAfter: number, reconciling?: boolean,
 *   pendingReadback?: SignedReadback, readback?: SignedReadback, readTimer?: ioBroker.Timeout, readAt?: number
 * }} SignedColor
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

function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeDeviceMac(value) {
    if (typeof value !== 'string' || !/^(?:[\da-f]{12}|[\da-f]{2}([:-])(?:[\da-f]{2}\1){4}[\da-f]{2})$/i.test(value)) {
        return;
    }
    const mac = value.replace(/[:-]/g, '').toLowerCase();
    if (mac !== '000000000000' && (parseInt(mac.slice(0, 2), 16) & 1) === 0) {
        return mac;
    }
}

const isNonnegativeInteger = value => Number.isSafeInteger(value) && value >= 0;
const PUSH_PILOT_FIELDS = {
    state: value => typeof value === 'boolean',
    dimming: value => isNonnegativeInteger(value) && value <= 100,
    speed: isNonnegativeInteger,
    temp: isNonnegativeInteger,
    sceneId: isNonnegativeInteger,
    sceneid: isNonnegativeInteger,
    rssi: Number.isSafeInteger,
    ...Object.fromEntries(PILOT_CHANNELS.map(channel => [channel, isColorChannel])),
};

function validatedPilotPush(params) {
    const report = {};
    for (const [field, valid] of Object.entries(PUSH_PILOT_FIELDS)) {
        if (Object.hasOwn(params, field)) {
            if (!valid(params[field])) {
                return;
            }
            report[field] = params[field];
        }
    }
    if (Object.keys(report).length > 0) {
        return report;
    }
}

function changesColor(kind) {
    return (
        kind === 'rgb' || kind === 'hue' || kind === 'scene' || kind === 'temperature' || kind?.startsWith('channel:')
    );
}

function pilotColor(report, whiteChannelsIndicateMode = false) {
    const channels = Object.fromEntries(
        PILOT_CHANNELS.filter(channel => isColorChannel(report[channel])).map(channel => [channel, report[channel]]),
    );
    const sceneId = [report.sceneId, report.sceneid].find(value => Number.isInteger(value) && value >= 0);
    // Temperature zero alone means unknown. RGB channels alongside it indicate color mode.
    const temp =
        Number.isInteger(report.temp) &&
        (report.temp > 0 || (report.temp === 0 && RGB_CHANNELS.some(channel => channel in channels)))
            ? report.temp
            : undefined;
    // A partial push with only W/C can describe a mixed color. Use W/C as mode evidence
    // only in a queried snapshot or an authenticated write.
    let white;
    if (sceneId > 0 || RGB_CHANNELS.some(channel => Object.hasOwn(report, channel))) {
        white = false;
    } else if (
        temp > 0 ||
        (whiteChannelsIndicateMode && 'w' in channels && 'c' in channels && (channels.w > 0 || channels.c > 0))
    ) {
        white = true;
    }
    return { channels, sceneId, temp, white };
}

function colorModeChanged(previous, report) {
    return (
        (report.sceneId !== undefined && report.sceneId !== (previous.sceneId ?? 0)) ||
        (report.temp !== undefined && report.temp !== (previous.temp ?? 0)) ||
        (report.white !== undefined && report.white !== (previous.white ?? false))
    );
}

function mergePilotColor(previous, report) {
    const sameMode = !colorModeChanged(previous, report);
    return {
        sceneId: report.sceneId ?? (sameMode ? previous.sceneId : undefined),
        temp: report.temp ?? (sameMode ? previous.temp : undefined),
        white: report.white ?? (sameMode ? previous.white : undefined),
        channels: { ...(sameMode ? previous.channels : {}), ...report.channels },
    };
}

function staticPilotParams(snapshot, includeMixed = false) {
    if (snapshot.sceneId > 0) {
        return;
    }
    const { r, g, b, w, c } = snapshot.channels;
    if (snapshot.temp > 0) {
        if (snapshot.white || (r === 0 && g === 0 && b === 0)) {
            return { temp: snapshot.temp };
        }
        return;
    }
    if (snapshot.white) {
        if (isColorChannel(w) && isColorChannel(c) && (w > 0 || c > 0)) {
            return { w, c };
        }
        return;
    }
    if (![r, g, b].every(isColorChannel)) {
        return;
    }
    if (!(w > 0 || c > 0)) {
        return { r, g, b };
    }
    if (includeMixed && isColorChannel(w) && isColorChannel(c)) {
        return { r, g, b, w, c };
    }
}

function rememberWhite(color, snapshot) {
    const { w, c } = snapshot.channels;
    if (!(snapshot.sceneId > 0) && isColorChannel(w) && isColorChannel(c)) {
        color.lastWhite = { w, c };
    }
}

function rememberStaticColor(color, snapshot, fromWrite = false, reportsEffect = false) {
    if (RGB_CHANNELS.some(channel => snapshot.channels[channel] > 0)) {
        color.rgbObserved = true;
    }
    if (snapshot.sceneId > 0 || reportsEffect) {
        return;
    }
    const { r, g, b, w, c } = snapshot.channels;
    if (
        !snapshot.white &&
        !(snapshot.temp > 0) &&
        [r, g, b].every(isColorChannel) &&
        (!fromWrite || (w === undefined && c === undefined))
    ) {
        color.lastRgb = { r, g, b };
    }
    const params = staticPilotParams(snapshot);
    if (params) {
        const black = params.r === 0 && params.g === 0 && params.b === 0;
        if (black && (fromWrite || snapshot.sceneId === 0)) {
            color.rgbObserved = true;
        }
        // Black can be reapplied while static, but can leave a lamp dark when used to exit a scene.
        color.lastStatic = black ? undefined : params;
    }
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
        /** @type {Map<string, SignedColor>} */
        this.signedColors = new Map();
        /** @type {Map<string, DeviceEndpoint>} */
        this.deviceEndpoints = new Map();
        /* eslint-enable jsdoc/check-tag-names */
        this.offlinePollDevices = new Set();
        this.udpDebugLogTimes = new Map();
        this.udpTraceWindows = new Map();
        this.recentPilotRequests = [];
        this.stopping = false;
        this.connectionTest = new AbortController();
        this.connectionTestBusy = false;
        this.nextConnectionTest = 0;
        this.ipmap = {}; // Resolved source address to configured device.
        this.maxAttempt = 10;
        this.sendTimeout = 1000;

        this.MESSAGEID = 1000;

        /** @type {Map<string, ioBroker.Interval>} */
        this.pollers = new Map();
        /** @type {Set<ioBroker.Timeout>} */
        this.timeoutList = new Set();

        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        // this.on("objectChange", this.onObjectChange.bind(this));
        this.on('message', this.onSetupMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    async getIP(hostname) {
        const obj = await dns.promises.lookup(hostname).catch(error => {
            console.error(error);
        });
        return obj?.address;
    }

    WIZ__ASSIGN_ADDRESS(device, address) {
        const previous = this.deviceEndpoints.get(device);
        const previousOwner = this.ipmap[address];
        if (previous && previous.address === address && previousOwner === device) {
            return previous;
        }
        this.WIZ__RESET_ENDPOINT_EVIDENCE(device);
        if (previous && this.ipmap[previous.address] === device) {
            delete this.ipmap[previous.address];
        }
        if (previousOwner && previousOwner !== device) {
            this.WIZ__RESET_ENDPOINT_EVIDENCE(previousOwner);
            if (this.deviceEndpoints.get(previousOwner)?.address === address) {
                this.deviceEndpoints.delete(previousOwner);
            }
        }
        // A new assignment gets fresh send evidence and starts without a learned MAC.
        const endpoint = { address, responseCount: 0 };
        this.deviceEndpoints.set(device, endpoint);
        this.ipmap[address] = device;
        return endpoint;
    }

    WIZ__RESET_ENDPOINT_EVIDENCE(device) {
        for (const data of Object.values(this.MESSAGEQUEUE[device] || {})) {
            data.endpointReceived = false;
            data.replyReceived = false;
            data.sendFailed = false;
        }
        const write = this.signedWrites.get(device)?.active;
        if (write) {
            write.endpointReceived = false;
        }
    }

    /**
     * @param {string} device Configured device address
     * @param {DeviceEndpoint} endpoint Validated endpoint
     * @param {Record<string, unknown>} [report] State update when the caller has not already refreshed online status
     */
    WIZ__CONFIRM_REACHABILITY(device, endpoint, report) {
        endpoint.responseCount++;
        if (report) {
            if ('online' in report) {
                report.online = true;
            }
            this.WIZ__UPDATE_STATES(device, report);
        }
        if (this.offlinePollDevices.delete(device)) {
            this.log.info(`UDP ${device}: device reachable again at ${endpoint.address}`);
        }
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

    WIZ__RECEIVE_MESSAGE(datagram, client) {
        if (this.stopping || datagram.equals(WIZ_CONNECTIVITY_PROBE)) {
            return;
        }
        let msg;
        let envelope;
        try {
            msg = JSON.parse(datagram.toString());
            if (isObject(msg)) {
                const bodies = ['params', 'result', 'error'].filter(key => Object.hasOwn(msg, key));
                envelope = bodies.length > 1 ? 'mixed' : (bodies[0] ?? 'object');
            } else {
                envelope = 'non-object';
            }
        } catch {
            envelope = 'malformed';
        }
        // Only known method names are safe to log.
        const method = isObject(msg) && WIZ_METHODS.includes(msg.method) ? msg.method : 'unknown';
        const push = envelope === 'params' && isObject(msg.params);
        const objid = this.ipmap[client.address] || client.address;
        const endpoint = this.deviceEndpoints.get(objid);
        const current = endpoint?.address === client.address ? endpoint : undefined;
        const queue = this.MESSAGEQUEUE[objid] || {};
        const entries = current
            ? Object.entries(queue).filter(([, data]) => data.attemptEndpoint === current && data.endpointSends > 0)
            : [];
        const endpointCandidates = entries.filter(([, data]) => data.port === client.port);
        const source = `${client.address}:${client.port}`;
        const standardPort = this.PORTS.includes(client.port);
        const expectedPort = standardPort || endpointCandidates.length > 0;
        if (method === 'firstBeat' && push && normalizeDeviceMac(msg.params.mac)) {
            // This adapter only uses configured devices. An announcement cannot add or move one.
            if (!expectedPort) {
                this.WIZ__LOG_UNEXPECTED_PORT(source, method, envelope, 'announcement observed');
            }
            return;
        }
        if (!expectedPort) {
            if (method === 'getPilot') {
                this.WIZ__TRACE_PILOT(client, current, msg, envelope, 'unexpected-port', entries, endpointCandidates);
            } else if (method === 'setPilot' && this.WIZ__USES_SIGNING(objid)) {
                this.WIZ__TRACE_SIGNED_REPLY(source, this.signedWrites.get(objid)?.active, 'unexpected-port');
            }
            if (method === 'syncPilot' && push && Object.hasOwn(this.MESSAGEQUEUE, objid)) {
                if (current?.mac && current.mac === normalizeDeviceMac(msg.params.mac)) {
                    // Copy only validated telemetry. A push cannot set identity or reachability.
                    const report = validatedPilotPush(msg.params);
                    if (report) {
                        this.WIZ__RECEIVE_SYNC_PILOT(objid, client, report);
                        this.WIZ__LOG_UNEXPECTED_PORT(source, method, envelope, 'state push accepted');
                        return;
                    }
                }
            }
            this.WIZ__LOG_UNEXPECTED_PORT(source, method, envelope, 'datagram ignored');
            return;
        }
        const signedDevice = this.WIZ__USES_SIGNING(objid);
        const signedEndpoint = signedDevice && standardPort;
        // A signed device can also report its status on the other WiZ port.
        // Reachability evidence does not establish a match for any specific request.
        for (const [, data] of signedEndpoint ? entries : endpointCandidates) {
            data.endpointReceived = true;
        }
        const signedWrite = this.signedWrites.get(objid)?.active;
        if (signedWrite && signedEndpoint && current && signedWrite.endpoint === current) {
            signedWrite.endpointReceived = true;
        }
        if (!signedDevice && current && objid in this.MESSAGEQUEUE) {
            this.WIZ__UPDATE_STATES(objid, { online: true });
        }
        if (envelope === 'malformed') {
            this.log.warn(`UDP ${source}: malformed JSON reply; check device firmware/network`);
            return;
        }
        if (envelope === 'non-object') {
            this.log.warn(`UDP ${source}: non-object JSON reply; check device firmware`);
            return;
        }
        if (signedDevice && method === 'setPilot') {
            this.WIZ__RECEIVE_SIGNED_REPLY(objid, client, msg);
            return;
        }
        if (method === 'syncPilot' && push) {
            if (current && Object.hasOwn(this.MESSAGEQUEUE, objid)) {
                this.WIZ__RECEIVE_SYNC_PILOT(objid, client, msg.params, current);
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
        const success =
            resultValid &&
            (['getPilot', 'getSystemConfig'].includes(method) ||
                (['setPilot', 'registration'].includes(method) && msg.result.success === true));
        if (!current || matches.length === 0 || ambiguous || blocked) {
            if (method === 'getPilot') {
                const traceReason = ambiguous ? 'ambiguous' : blocked ? 'idless-blocked' : 'unmatched';
                this.WIZ__TRACE_PILOT(
                    client,
                    current,
                    msg,
                    envelope,
                    traceReason,
                    entries,
                    endpointCandidates,
                    matches,
                );
            }
            // Look across ports so a reply on the other WiZ port still warns when its method is pending.
            if (
                current &&
                envelope === 'result' &&
                success &&
                !rejected &&
                (!hasID || Number.isSafeInteger(msg.id)) &&
                !entries.some(([, data]) => data.message.method === method)
            ) {
                // getPilot already emitted its bounded correlation trace above.
                if (method !== 'getPilot' && this.WIZ__ALLOW_UDP_TRACE(`${method}/unmatched`)) {
                    this.log.debug(
                        `UDP ${source} ${method}: ignored successful reply with no outstanding request for this method`,
                    );
                }
                return;
            }
            const reason = ambiguous
                ? 'ambiguous reply'
                : blocked
                  ? 'uncorrelated id-less reply (previous concurrency ambiguity)'
                  : 'unmatched reply (method/port/ID)';
            this.log.warn(`UDP ${source} ${method}: ${reason}${detail}; pending requests retained`);
            return;
        }
        if ((hasError && !errorValid) || (!rejected && !success)) {
            if (method === 'getPilot') {
                this.WIZ__TRACE_PILOT(
                    client,
                    current,
                    msg,
                    envelope,
                    'invalid-result',
                    entries,
                    endpointCandidates,
                    matches,
                );
            }
            this.log.warn(`UDP ${source} ${method}: invalid result; pending request retained`);
            return;
        }
        const signedSnapshot = signedDevice && method === 'getPilot' && !rejected;
        const color = signedSnapshot ? this.WIZ__SIGNED_COLOR(objid) : undefined;
        const isCurrent = data => data.colorRevision === color?.revision && data.colorSentAt >= (color?.readAfter ?? 0);
        const fresh = signedSnapshot && matches.every(([, data]) => isCurrent(data));
        const result = signedSnapshot ? this.WIZ__SIGNED_PILOT_REPORT(objid, msg.result, fresh) : msg.result;
        for (const [queueID, data] of matches) {
            // An ID-less snapshot could have answered an older poll. Keep a fresh targeted read pending.
            if (!signedSnapshot || fresh || !data.readback || !isCurrent(data)) {
                this.WIZ__REMOVE_MESSAGE(objid, queueID, fresh, rejected ? 'rejected' : 'matched');
            } else if (this.WIZ__DEBUG_ENABLED()) {
                this.log.debug(`UDP ${source} getPilot readback request=${queueID} retained=mixed-revisions`);
            }
        }
        if (rejected) {
            // Legacy replies have already refreshed online status above.
            this.WIZ__CONFIRM_REACHABILITY(objid, current, signedDevice ? { online: true } : undefined);
            this.log.warn(`UDP ${source} ${method}${detail}; retries stopped`);
        } else if (['getPilot', 'getSystemConfig'].includes(method)) {
            const mac = normalizeDeviceMac(msg.result.mac);
            if (standardPort && mac) {
                current.mac = mac;
            }
            this.WIZ__CONFIRM_REACHABILITY(objid, current, result);
        } else if (method === 'registration') {
            this.WIZ__CONFIRM_REACHABILITY(objid, current, { ip: client.address });
        } else {
            this.WIZ__CONFIRM_REACHABILITY(objid, current);
        }
    }

    WIZ__LOG_UNEXPECTED_PORT(source, method, envelope, action) {
        // Key by fixed classifications, so a stream of changing ports cannot flood the log or grow the map.
        const key = `${method}/${envelope}/${action}`;
        const now = performance.now();
        if (now - (this.udpDebugLogTimes.get(key) ?? -Infinity) >= UDP_DEBUG_INTERVAL) {
            this.udpDebugLogTimes.set(key, now);
            this.log.debug(`UDP ${source} ${method} envelope=${envelope} unexpected source port (${action})`);
        }
    }

    WIZ__DEBUG_ENABLED() {
        return this.log.level === 'debug' || this.log.level === 'silly';
    }

    WIZ__ALLOW_UDP_TRACE(key) {
        if (!this.WIZ__DEBUG_ENABLED()) {
            return false;
        }
        // Callers use fixed classifications, so traffic cannot grow this map.
        const now = performance.now();
        let window = this.udpTraceWindows.get(key);
        if (!window || now - window.start >= UDP_TRACE_INTERVAL) {
            window = { start: now, count: 0 };
            this.udpTraceWindows.set(key, window);
        }
        if (window.count >= UDP_TRACE_LIMIT) {
            return false;
        }
        window.count++;
        return true;
    }

    WIZ__TRACE_PILOT(client, endpoint, msg, envelope, reason, entries, portCandidates, matches = []) {
        if (!this.WIZ__ALLOW_UDP_TRACE(`getPilot/${reason}`)) {
            return;
        }
        const now = performance.now();
        const wireId = Object.hasOwn(msg, 'id') ? (Number.isSafeInteger(msg.id) ? msg.id : 'invalid') : 'absent';
        const methodCandidates = entries.filter(([, data]) => data.message.method === 'getPilot');
        const candidates = methodCandidates
            .slice(0, 4)
            .map(
                ([id, data]) =>
                    `${data.message.id}/${id}/${data.port}/${data.attempt}/${Math.round(now - data.pilotSentAt)}ms`,
            );
        const recent =
            reason === 'unmatched' && endpoint && (envelope === 'result' || envelope === 'error')
                ? this.recentPilotRequests.filter(
                      item =>
                          item.endpoint === endpoint &&
                          item.port === client.port &&
                          now - item.removedAt <= PILOT_DEBUG_HISTORY_MS &&
                          (wireId === 'absent' ||
                              wireId === item.wireId ||
                              (wireId !== 'invalid' && item.wireId === 0)),
                  )
                : [];
        const exact = recent.filter(item => item.wireId === wireId);
        const compatible = exact.length ? exact : recent;
        const previous = compatible.at(-1);
        const late = compatible.filter(item => item.reason === 'timeout').length;
        const duplicate = compatible.length - late;
        // A recently removed request is evidence of a possible match only.
        const history = previous
            ? ` possibleLate=${late} possibleDuplicate=${duplicate} priorRequest=${previous.id} priorWireId=${previous.wireId} priorRequestAgeMs=${Math.round(now - previous.sentAt)} sinceRemovalMs=${Math.round(now - previous.removedAt)}`
            : ' possibleLate=0 possibleDuplicate=0';
        this.log.debug(
            `UDP ${client.address}:${client.port} getPilot correlation=${reason} envelope=${envelope} replyId=${wireId} currentEndpoint=${!!endpoint} sent=${entries.length} samePort=${portCandidates.length} sameMethod=${methodCandidates.length} sameMethodPort=${methodCandidates.filter(([, data]) => data.port === client.port).length} matches=${matches.length} candidates(wireId/request/port/attempt/age)=${candidates.join(',') || 'none'}${history}`,
        );
    }

    /**
     * @param {string} objid Configured device address
     * @param client UDP source
     * @param params Reported pilot state
     * @param {DeviceEndpoint} [endpoint] Current assignment for an expected source port
     */
    WIZ__RECEIVE_SYNC_PILOT(objid, client, params, endpoint) {
        const report = this.WIZ__USES_SIGNING(objid)
            ? this.WIZ__SIGNED_PILOT_REPORT(objid, params, true, true)
            : params;
        if (!endpoint) {
            this.WIZ__UPDATE_STATES(objid, report, false);
            return;
        }
        if (
            validatedPilotPush(params) &&
            (!endpoint.mac || !Object.hasOwn(params, 'mac') || endpoint.mac === normalizeDeviceMac(params.mac))
        ) {
            this.WIZ__CONFIRM_REACHABILITY(objid, endpoint, report);
        } else {
            this.WIZ__UPDATE_STATES(objid, report);
        }
        const message = Buffer.from(JSON.stringify({ method: 'syncPilot', result: { mac: this.MAC } }));
        const onSend = err => {
            if (err) {
                this.log.warn(`UDP ${client.address}:${client.port} syncPilot: acknowledgement send failed`);
            }
        };
        try {
            this.SOCKETS[38899].send(message, 0, message.length, 38899, client.address, onSend);
        } catch {
            onSend(true);
        }
    }

    WIZ__RECEIVE_SIGNED_REPLY(ip, client, msg) {
        const queue = this.signedWrites.get(ip);
        const write = queue?.active;
        const source = `${client.address}:${client.port}`;
        if (!queue || !write) {
            this.WIZ__TRACE_SIGNED_REPLY(source, write, queue?.drain ? 'draining' : 'no-active-write');
            return;
        }
        if (write.firstSentAt === undefined || !write.endpoint) {
            this.WIZ__TRACE_SIGNED_REPLY(
                source,
                write,
                write.firstSentAt === undefined ? 'not-sent' : 'no-send-endpoint',
            );
            return;
        }
        const mismatch =
            write.endpoint.address !== client.address
                ? 'address-mismatch'
                : write.endpoint !== this.deviceEndpoints.get(ip)
                  ? 'endpoint-reassigned'
                  : client.port !== 38899
                    ? 'port-mismatch'
                    : Object.hasOwn(msg, 'id')
                      ? 'unexpected-id'
                      : undefined;
        if (mismatch) {
            this.WIZ__TRACE_SIGNED_REPLY(source, write, mismatch);
            return;
        }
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
            let reason = Object.hasOwn(msg, 'hmac') ? 'invalid-hmac-format' : 'missing-hmac';
            if (!validBody) {
                reason = hasError ? 'invalid-error-body' : 'invalid-result-body';
            }
            this.WIZ__TRACE_SIGNED_REPLY(source, write, reason);
            this.WIZ__WARN_SIGNED_REPLY(source);
            return;
        }
        const received = Buffer.from(msg.hmac, 'base64');
        const expected = createHmac('sha256', write.key).update(JSON.stringify(body)).digest();
        const canonical = received.toString('base64') === msg.hmac;
        if (!canonical || !timingSafeEqual(received, expected)) {
            this.WIZ__TRACE_SIGNED_REPLY(source, write, canonical ? 'hmac-mismatch' : 'noncanonical-hmac');
            this.WIZ__WARN_SIGNED_REPLY(source);
            return;
        }
        if (!Number.isSafeInteger(body.sigTs) || body.sigTs <= 0) {
            this.WIZ__TRACE_SIGNED_REPLY(
                source,
                write,
                Object.hasOwn(body, 'sigTs') ? 'invalid-timestamp' : 'missing-timestamp',
            );
            this.WIZ__WARN_SIGNED_REPLY(source);
            return;
        }
        const configuredTolerance = this.config.signedReplyClockSkewSeconds;
        const tolerance =
            Number.isSafeInteger(configuredTolerance) && configuredTolerance >= 0
                ? configuredTolerance
                : DEFAULT_SIGNED_REPLY_CLOCK_SKEW;
        const secondsBehindFirstSend = write.firstSentAt - body.sigTs;
        if (secondsBehindFirstSend > tolerance) {
            this.WIZ__TRACE_SIGNED_REPLY(source, write, 'stale-timestamp');
            this.log.debug(`UDP ${source} setPilot: stale signed reply ignored`);
            this.log.warn(
                `UDP ${source} setPilot: discarded signed reply due to clock skew. ` +
                    `Bulb timestamp is ${secondsBehindFirstSend} s behind the first send (configured tolerance ${tolerance} s). ` +
                    `Check time synchronization on the ioBroker host and bulb, and review Signed reply clock skew tolerance in the adapter instance settings.`,
            );
            return;
        }

        this.WIZ__CONFIRM_REACHABILITY(ip, write.endpoint, { online: true });
        if (hasError || !body.success) {
            this.WIZ__TRACE_SIGNED_WRITE(
                source,
                write,
                hasError ? 'reply-authenticated-error' : 'reply-authenticated-failure',
            );
            const reason = hasError ? `code=${body.code}` : 'success=false';
            const hint =
                body.code === -32602 || body.code === -32605 ? '; check the WiZ home key, host clock and command' : '';
            this.log.warn(`UDP ${source} setPilot: rejected ${reason}${hint}; retries stopped`);
            if (changesColor(write.kind)) {
                // Refresh the states from the lamp after the rejection, without adopting the rejected payload.
                this.WIZ__SIGNED_COLOR(ip).revision++;
                void this.WIZ__REQUEST_SIGNED_READBACK(ip);
            }
        } else {
            this.WIZ__TRACE_SIGNED_WRITE(source, write, 'reply-authenticated-success');
            write.outcome.success = true;
            if (changesColor(write.kind)) {
                this.WIZ__SET_SIGNED_COLOR(ip, write.sentParams);
            } else {
                this.WIZ__SIGNED_COLOR(ip).revision++;
            }
            this.WIZ__REQUEST_SIGNED_READBACK(ip);
        }
        this.WIZ__FINISH_SIGNED_WRITE(ip, queue, write.attempt > 1);
    }

    WIZ__WARN_SIGNED_REPLY(source) {
        this.log.warn(
            `UDP ${source} setPilot: could not authenticate reply; check the selected WiZ home key and firmware`,
        );
    }

    WIZ__TRACE_SIGNED_REPLY(source, write, reason) {
        if (this.WIZ__ALLOW_UDP_TRACE(`setPilot/${reason}`)) {
            this.WIZ__TRACE_SIGNED_WRITE(source, write, `reply-${reason}`);
        }
    }

    WIZ__TRACE_SIGNED_WRITE(source, write, event, details = '') {
        if (!this.WIZ__DEBUG_ENABLED()) {
            return;
        }
        const now = performance.now();
        const age = timestamp => (timestamp === undefined ? 'none' : Math.round(now - timestamp));
        const timing = write
            ? ` write=${write.outcome.id} attempt=${write.attempt} queuedAgeMs=${age(write.queuedAt)} attemptAgeMs=${age(write.attemptStartedAt)} lastSendAgeMs=${age(write.lastSendAt)}`
            : '';
        this.log.debug(`UDP ${source} signed setPilot event=${event}${timing}${details}`);
    }

    async WIZ__UPDATE_STATES(ip, result, refreshEndpoint = true) {
        try {
            const deviceId = ip.replace(/\./g, '_');
            const convert = AllDeviceAttributes.conv_wiz_iob;

            if (refreshEndpoint) {
                result.ip = ip;
                if (!('online' in result)) {
                    result.online = true;
                }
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
            color = { observed: { channels: {} }, revision: 0, guardUntil: 0, readAfter: 0 };
            this.signedColors.set(ip, color);
        }
        return color;
    }

    WIZ__SIGNED_PILOT_REPORT(ip, report, fresh, pushed = false) {
        const color = this.WIZ__SIGNED_COLOR(ip);
        const snapshot = pilotColor(report, !pushed);
        const entries = Object.entries(snapshot.channels);
        const result = { ...report };
        for (const field of COLOR_FIELDS) {
            delete result[field];
        }
        if (!fresh) {
            return result;
        }

        const baseline = color.intent || color.observed;
        const reportedScene = snapshot.sceneId;
        const reportsEffect = report.speed > 0 || Object.hasOwn(report, 'schdPsetId');
        if (reportedScene === undefined && (baseline.sceneId ?? 0) > 0) {
            // Scene reports can carry both RGB and temperature. A queried white-only
            // snapshot without effect markers is stronger evidence than a partial push.
            const whiteSnapshot =
                !pushed &&
                !reportsEffect &&
                (snapshot.white ||
                    (snapshot.temp > 0 && RGB_CHANNELS.every(channel => snapshot.channels[channel] === 0)));
            if (whiteSnapshot) {
                snapshot.white = true;
            } else {
                snapshot.sceneId = baseline.sceneId;
                snapshot.white = false;
            }
        }
        const modeChanged = colorModeChanged(baseline, snapshot);
        if (
            pushed &&
            performance.now() < color.guardUntil &&
            (modeChanged || entries.some(([channel, value]) => baseline.channels[channel] !== value))
        ) {
            // The push could be a delayed pre-write report or a new external change. Reconcile after the guard.
            color.readAfter = color.guardUntil;
            color.reconciling = true;
            void this.WIZ__REQUEST_SIGNED_READBACK(ip);
            return result;
        }
        if (
            color.reconciling &&
            (!pushed ||
                (performance.now() >= color.guardUntil &&
                    (entries.length || reportedScene !== undefined || snapshot.temp !== undefined)))
        ) {
            // Rebuild from the new observation. A partial reply cannot vouch for the previous color.
            color.observed = { channels: {} };
            color.intent = undefined;
            color.reconciling = false;
            if (pushed) {
                color.readAfter = performance.now();
            }
        }
        color.observed = mergePilotColor(color.observed, snapshot);
        if ((reportedScene === 0 || !reportsEffect) && ('w' in snapshot.channels || 'c' in snapshot.channels)) {
            rememberWhite(color, color.observed);
        }
        if (snapshot.white || snapshot.temp > 0 || RGB_CHANNELS.some(channel => channel in snapshot.channels)) {
            rememberStaticColor(color, color.observed, false, reportedScene === undefined && reportsEffect);
        }
        if (color.intent) {
            const contradictsIntent = entries.some(
                ([channel, value]) => channel in baseline.channels && baseline.channels[channel] !== value,
            );
            color.intent = modeChanged || contradictsIntent ? undefined : mergePilotColor(color.intent, snapshot);
        }
        Object.assign(result, snapshot.channels);
        if (reportedScene !== undefined) {
            result.sceneId = reportedScene;
        }
        if (snapshot.temp !== undefined) {
            result.temp = snapshot.temp;
        }
        const { r, g, b } = color.observed.channels;
        if (RGB_CHANNELS.some(channel => channel in snapshot.channels) && [r, g, b].every(isColorChannel)) {
            Object.assign(result, colorViews(r, g, b));
        }
        return result;
    }

    WIZ__SET_SIGNED_COLOR(ip, params) {
        const color = this.WIZ__SIGNED_COLOR(ip);
        const previousScene = (color.intent || color.observed).sceneId;
        color.observed = { channels: {} };
        if (!params && (previousScene ?? 0) > 0) {
            // An unconfirmed write may have left the scene running. Keep that context for partial readbacks.
            color.observed.sceneId = previousScene;
        }
        color.intent = params ? pilotColor(params, true) : undefined;
        if (color.intent) {
            rememberWhite(color, color.intent);
            rememberStaticColor(color, color.intent, true);
        }
        color.revision++;
        // Unsolicited status may have been emitted before the write took effect.
        color.guardUntil = performance.now() + SIGNED_REPLY_DRAIN;
        color.readAfter = 0;
        color.reconciling = false;
    }

    WIZ__REQUEST_SIGNED_READBACK(ip, delay = SIGNED_READBACK_DELAY) {
        const writeId = this.signedWrites.get(ip)?.active?.outcome.id;
        if (this.stopping || !this.MESSAGEQUEUE[ip]) {
            this.WIZ__TRACE_SIGNED_READBACK(ip, 'unavailable', undefined, writeId);
            return Promise.resolve();
        }
        const color = this.WIZ__SIGNED_COLOR(ip);
        const { readback } = color;
        if (readback?.revision === color.revision && (readback.startedAt ?? -Infinity) >= color.readAfter) {
            this.WIZ__TRACE_SIGNED_READBACK(ip, 'reuse-active', readback, writeId);
            return readback.promise;
        }

        const readyAt = performance.now() + delay;
        if (!color.pendingReadback) {
            const { promise, resolve } = Promise.withResolvers();
            color.pendingReadback = { promise, resolve: () => resolve(undefined), readyAt, traceId: randomUUID() };
        }
        this.WIZ__TRACE_SIGNED_READBACK(ip, 'requested', color.pendingReadback, writeId);
        color.pendingReadback.readyAt = Math.min(color.pendingReadback.readyAt, readyAt);
        const pending = color.pendingReadback.promise;
        this.WIZ__SCHEDULE_SIGNED_READBACK(ip, color);
        return pending;
    }

    /**
     * @param {string} ip Configured device address
     * @param {SignedColor} color Device color and readback state
     */
    WIZ__SCHEDULE_SIGNED_READBACK(ip, color) {
        const pending = color.pendingReadback;
        if (this.stopping || !pending || color.readback) {
            return;
        }
        const readAt = Math.max(pending.readyAt, color.readAfter);
        if (color.readTimer && color.readAt === readAt) {
            return;
        }
        this.clearTimeout(color.readTimer);
        color.readAt = readAt;
        const start = () => {
            if (this.stopping || color.pendingReadback !== pending || color.readAt !== readAt) {
                return;
            }
            color.readTimer = undefined;
            color.pendingReadback = undefined;
            color.readback = pending;
            pending.revision = color.revision;
            pending.startedAt = performance.now();
            pending.id = this.WIZ__QUEUE_MESSAGE('getPilot', 0, {}, ip, 38899, true);
            this.WIZ__TRACE_SIGNED_READBACK(ip, 'started', pending);
            pending.deadline = this.setTimeout(
                () => this.WIZ__REMOVE_MESSAGE(ip, pending.id, false, 'timeout'),
                SIGNED_READBACK_TIMEOUT,
            );
            if (!pending.id || !pending.deadline) {
                this.WIZ__REMOVE_MESSAGE(ip, pending.id, false, 'unavailable');
            }
        };
        const delay = Math.ceil(readAt - performance.now());
        if (delay > 0) {
            color.readTimer = this.setTimeout(start, delay);
            if (!color.readTimer) {
                color.pendingReadback = undefined;
                this.WIZ__TRACE_SIGNED_READBACK(ip, 'timer-unavailable', pending);
                pending.resolve();
            }
        } else {
            start();
        }
    }

    WIZ__TRACE_SIGNED_READBACK(ip, event, readback, writeId, details = '') {
        if (this.WIZ__DEBUG_ENABLED()) {
            const elapsed =
                readback?.startedAt === undefined ? 'none' : Math.round(performance.now() - readback.startedAt);
            this.log.debug(
                `UDP ${ip}:38899 getPilot readback event=${event} readback=${readback?.traceId ?? 'none'} request=${readback?.id ?? 'none'} write=${writeId ?? 'none'} elapsedMs=${elapsed}${details}`,
            );
        }
    }

    WIZ__REMOVE_MESSAGE(ip, queueID, fresh = false, reason = 'unavailable') {
        const queue = this.MESSAGEQUEUE[ip];
        if (queue && queueID !== undefined) {
            const data = queue[queueID];
            if (
                this.WIZ__DEBUG_ENABLED() &&
                data?.pilotSentAt !== undefined &&
                data.endpointSends > 0 &&
                ['matched', 'rejected', 'timeout'].includes(reason)
            ) {
                if (this.recentPilotRequests.length >= PILOT_DEBUG_HISTORY_LIMIT) {
                    this.recentPilotRequests.shift();
                }
                this.recentPilotRequests.push({
                    endpoint: data.attemptEndpoint,
                    port: data.port,
                    id: queueID,
                    wireId: data.message.id,
                    sentAt: data.pilotSentAt,
                    removedAt: performance.now(),
                    reason,
                });
            }
            delete queue[queueID];
        }
        const color = this.signedColors.get(ip);
        const readback = color?.readback;
        if (!color || !readback || readback.id !== queueID) {
            return;
        }
        this.clearTimeout(readback.deadline);
        color.readback = undefined;
        if (
            !fresh &&
            color.reconciling &&
            readback.revision === color.revision &&
            (readback.startedAt ?? -Infinity) >= color.readAfter &&
            !color.pendingReadback
        ) {
            // Do not compose another write from a color that could not be reconciled.
            color.observed = { channels: {} };
            color.intent = undefined;
            color.reconciling = false;
            this.log.warn(`UDP ${ip}:38899 getPilot: could not reconcile signed device color`);
        }
        const obsolete = readback.revision !== color.revision || (readback.startedAt ?? -Infinity) < color.readAfter;
        this.WIZ__TRACE_SIGNED_READBACK(ip, reason, readback, undefined, ` fresh=${fresh} obsolete=${obsolete}`);
        if (obsolete && color.pendingReadback) {
            void color.pendingReadback.promise.then(readback.resolve);
        } else {
            readback.resolve();
        }
        this.WIZ__SCHEDULE_SIGNED_READBACK(ip, color);
    }

    WIZ__QUEUE_MESSAGE(method, id, params, ip, port, readback = false) {
        if (this.stopping) {
            return;
        }
        const passivePoll = method === 'getPilot' && id === 0 && !readback;
        if (passivePoll && Object.values(this.MESSAGEQUEUE[ip] || {}).some(data => data.passivePoll)) {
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
            readback,
            passivePoll,
            message: {
                method: method,
                id: id,
                params: params,
            },
            message_buffer: Buffer.from(JSON.stringify({ method, id, params })),
        };

        try {
            this.MESSAGEQUEUE[ip][queueID] = data;
            void this.WIZ__SEND_MESSAGE(ip, queueID, this);
            return queueID;
        } catch (e) {
            this.log.warn(`MSG QUEUE: IP: ${ip}Error: ${e}`);
        }
    }

    async WIZ__SEND_MESSAGE(ip, queueID, that) {
        if (that.stopping || !that.MESSAGEQUEUE[ip]?.[queueID]) {
            return;
        }
        const pending = that.MESSAGEQUEUE[ip][queueID];
        const maxAttempt = pending.readback ? 2 : that.maxAttempt;
        const realip =
            pending.passivePoll && pending.attempt >= maxAttempt
                ? (pending.attemptEndpoint?.address ?? ip)
                : (pending.readback && that.deviceEndpoints.get(ip)?.address) ||
                  (await that.getIP(ip).catch(() => undefined));
        if (that.stopping || that.MESSAGEQUEUE[ip]?.[queueID] !== pending) {
            return;
        }
        if (!realip) {
            that.log.error(`WIZ__SEND_MESSAGE: cannot find ip of ${ip}`);
            that.WIZ__REMOVE_MESSAGE(ip, queueID);
            return;
        }
        if (pending.attempt < maxAttempt) {
            const endpoint = that.WIZ__ASSIGN_ADDRESS(ip, realip);
            if (pending.attemptEndpoint !== endpoint) {
                pending.attemptEndpoint = endpoint;
                pending.endpointSends = 0;
                pending.endpointResponseCount = endpoint.responseCount;
                if (pending.message.method === 'getPilot') {
                    pending.pilotSentAt = performance.now();
                }
            }
            pending.endpointSends++;

            pending.attempt++;
            if (pending.attempt === 1 && pending.message.method === 'getPilot' && that.WIZ__USES_SIGNING(ip)) {
                // A late reply to an earlier attempt still belongs to the revision first queried.
                pending.colorRevision = that.WIZ__SIGNED_COLOR(ip).revision;
                pending.colorSentAt = performance.now();
            }

            that.log.debug(`Nachricht ${queueID} gesendet -> ${ip} ${realip} Versuch: ${pending.attempt}`);
            const { message_buffer: buffer, port } = pending;
            const onSend = err => {
                if (err) {
                    const data = that.MESSAGEQUEUE[ip]?.[queueID];
                    if (data === pending && that.deviceEndpoints.get(ip) === endpoint) {
                        data.endpointSends--;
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
                that.timeoutList.delete(timeoutid);
                that.WIZ__SEND_MESSAGE(ip, queueID, that);
            }, that.sendTimeout);
            if (timeoutid) {
                that.timeoutList.add(timeoutid);
            } else {
                that.log.error('ERROR ERROR NO timeoutid returned');
            }
        } else {
            const data = pending;
            const endpoint = that.deviceEndpoints.get(ip);
            // A response since the first attempt on this assignment supersedes the whole passive poll.
            const canMarkOffline =
                !data.endpointReceived &&
                !data.readback &&
                data.attemptEndpoint === endpoint &&
                (!data.passivePoll || (endpoint && data.endpointResponseCount === endpoint.responseCount));
            const reason = data.replyReceived
                ? 'no matching reply (device replied)'
                : data.endpointReceived
                  ? 'no matching reply (device traffic received)'
                  : data.sendFailed
                    ? 'send failure; no reply received'
                    : 'no reply received';
            const lastAddress = data.attemptEndpoint?.address ?? realip;
            const message = `UDP ${lastAddress}:${data.port} ${data.message.method}: retries exhausted; ${reason}`;
            if (
                data.passivePoll &&
                !data.replyReceived &&
                !data.endpointReceived &&
                !data.sendFailed &&
                data.endpointSends > 0
            ) {
                if (canMarkOffline && !that.offlinePollDevices.has(ip)) {
                    that.offlinePollDevices.add(ip);
                    that.log.warn(message);
                } else {
                    that.log.debug(message);
                }
            } else {
                that.log.warn(message);
            }
            that.WIZ__REMOVE_MESSAGE(ip, queueID, false, 'timeout');
            if (canMarkOffline) {
                that.WIZ__UPDATE_STATES(ip, { online: false });
            }
        }
    }

    WIZ__QUEUE_SIGNED_WRITE(ip, key, params, kind, writeId = this.stateWriteTraceId ?? randomUUID()) {
        const source = `${ip}:38899`;
        const details = ` write=${writeId}`;
        if (this.stopping) {
            this.WIZ__TRACE_SIGNED_WRITE(source, undefined, 'enqueue-stopping', details);
            return;
        }
        if (!this.MESSAGEQUEUE[ip]) {
            this.WIZ__TRACE_SIGNED_WRITE(source, undefined, 'enqueue-queue-unavailable', details);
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
                this.WIZ__TRACE_SIGNED_WRITE(source, undefined, 'enqueue-full', details);
                this.log.warn(`UDP ${ip}:38899 setPilot: signed write queue full; new command was not sent`);
                return;
            }
            this.log.warn(
                `UDP ${ip}:38899 setPilot: signed write queue full; replaced the last pending command with power off`,
            );
        }
        if (replaceTail || full) {
            const replaced = queue.pending.pop();
            this.WIZ__TRACE_SIGNED_WRITE(source, replaced, 'replaced', ` replacement=${writeId}`);
        }
        const outcome = { id: writeId };
        const queuedAt = performance.now();
        queue.pending.push({
            key,
            params,
            kind,
            dependency,
            outcome,
            queuedAt,
            expiresAt: queuedAt + SIGNED_WRITE_EXPIRY,
            attempt: 0,
        });
        this.WIZ__TRACE_SIGNED_WRITE(
            source,
            queue.pending.at(-1),
            'enqueued',
            ` origin=${this.stateWriteTraceId ? 'stateChange' : 'no-stateChange-context'} pending=${queue.pending.length} prerequisite=${dependency?.id ?? 'none'}`,
        );
        if (changesColor(kind)) {
            // Keep the outcome even if this command expires before a dependent one is queued.
            queue.lastColor = outcome;
        }
        this.WIZ__START_SIGNED_WRITE(ip, queue);
    }

    WIZ__EXPIRE_SIGNED_WRITES(ip, queue) {
        const now = performance.now();
        const count = queue.pending.length;
        queue.pending = queue.pending.filter(write => {
            if (write.expiresAt > now) {
                return true;
            }
            this.WIZ__TRACE_SIGNED_WRITE(`${ip}:38899`, write, 'expired-in-queue');
            return false;
        });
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
            this.WIZ__TRACE_SIGNED_WRITE(
                `${ip}:38899`,
                write,
                'prerequisite-skipped',
                ` prerequisite=${write.dependency.id}`,
            );
            this.log.warn(`UDP ${ip}:38899 setPilot: skipped signed command because its prerequisite did not succeed`);
            write = queue.pending.shift();
        }
        if (!write) {
            this.signedWrites.delete(ip);
            return;
        }
        queue.active = write;
        if (typeof write.params === 'function') {
            void this.WIZ__PREPARE_SIGNED_WRITE(ip, queue, write, write.params);
        } else {
            void this.WIZ__SEND_SIGNED_WRITE(ip, queue, write, write.params);
        }
    }

    async WIZ__PREPARE_SIGNED_WRITE(ip, queue, write, prepare) {
        const source = `${ip}:38899`;
        let params;
        try {
            params = await prepare();
        } catch {
            this.WIZ__TRACE_SIGNED_WRITE(source, write, 'prepare-threw');
            if (!this.stopping) {
                this.log.warn(`UDP ${ip}:38899 setPilot: could not prepare signed command`);
            }
        }
        if (this.stopping || queue.active !== write) {
            this.WIZ__TRACE_SIGNED_WRITE(source, write, this.stopping ? 'prepare-stopping' : 'prepare-inactive');
            return;
        }
        this.clearTimeout(write.timer);
        write.timer = undefined;
        if (!params || performance.now() >= write.expiresAt) {
            this.WIZ__TRACE_SIGNED_WRITE(source, write, params ? 'expired-during-prepare' : 'prepare-no-command');
            if (params) {
                this.log.warn(`UDP ${ip}:38899 setPilot: expired signed command was not sent`);
            }
            this.WIZ__FINISH_SIGNED_WRITE(ip, queue, false);
            return;
        }
        void this.WIZ__SEND_SIGNED_WRITE(ip, queue, write, params);
    }

    /**
     * @param {string} ip Configured device address
     * @param {SignedWriteQueue} queue Device write queue
     * @param {SignedWrite} write Active command
     * @param {Record<string, unknown>} params Payload prepared for this command
     */
    async WIZ__SEND_SIGNED_WRITE(ip, queue, write, params) {
        const attempt = ++write.attempt;
        write.attemptStartedAt = performance.now();
        const isCurrent = () => !this.stopping && queue.active === write && write.attempt === attempt;
        const source = `${ip}:38899`;
        try {
            // Bound the attempt even when address lookup stalls.
            write.timer = this.setTimeout(() => {
                if (!isCurrent()) {
                    return;
                }
                write.timer = undefined;
                this.WIZ__TRACE_SIGNED_WRITE(
                    source,
                    write,
                    attempt < this.maxAttempt ? 'attempt-timeout' : 'retries-exhausted',
                    ` maxAttempts=${this.maxAttempt} endpointTraffic=${!!write.endpointReceived}`,
                );
                if (attempt < this.maxAttempt) {
                    void this.WIZ__SEND_SIGNED_WRITE(ip, queue, write, params);
                } else {
                    this.log.warn(`UDP ${source} setPilot: retries exhausted without a matching authenticated reply`);
                    if (write.firstSentAt !== undefined) {
                        if (changesColor(write.kind)) {
                            // The bulb may have applied the write even though no reply was verified.
                            this.WIZ__SET_SIGNED_COLOR(ip);
                            void this.WIZ__REQUEST_SIGNED_READBACK(ip);
                        }
                        if (!write.endpointReceived && write.endpoint === this.deviceEndpoints.get(ip)) {
                            this.WIZ__UPDATE_STATES(ip, { online: false });
                        }
                    }
                    this.WIZ__FINISH_SIGNED_WRITE(ip, queue, write.firstSentAt !== undefined);
                }
            }, this.sendTimeout);
            if (!write.timer) {
                this.WIZ__TRACE_SIGNED_WRITE(source, write, 'attempt-timer-unavailable');
                this.WIZ__FINISH_SIGNED_WRITE(ip, queue, write.firstSentAt !== undefined);
                return;
            }

            const realip = await this.getIP(ip);
            if (!isCurrent()) {
                this.WIZ__TRACE_SIGNED_WRITE(source, write, 'lookup-after-attempt', ` lookupAttempt=${attempt}`);
                return;
            }
            if (write.firstSentAt === undefined && performance.now() >= write.expiresAt) {
                this.WIZ__TRACE_SIGNED_WRITE(source, write, 'expired-before-send');
                this.log.warn(`UDP ${source} setPilot: expired signed command was not sent`);
                this.WIZ__FINISH_SIGNED_WRITE(ip, queue, false);
                return;
            }
            if (!realip) {
                this.WIZ__TRACE_SIGNED_WRITE(source, write, 'address-unresolved');
                this.log.warn(`UDP ${source} setPilot: could not resolve device address`);
                return;
            }
            const sigTs = Math.floor(Date.now() / 1000);
            const signedParams = { ...params, sigTs };
            const hmac = createHmac('sha256', write.key).update(JSON.stringify(signedParams)).digest('base64');
            const buffer = Buffer.from(JSON.stringify({ method: 'setPilot', env: 'pro', params: signedParams, hmac }));
            const endpoint = this.WIZ__ASSIGN_ADDRESS(ip, realip);
            this.SOCKETS[38899].send(buffer, 0, buffer.length, 38899, realip, err => {
                if (err && isCurrent() && this.deviceEndpoints.get(ip) === endpoint) {
                    this.WIZ__TRACE_SIGNED_WRITE(`${realip}:38899`, write, 'send-callback-error');
                    this.log.warn(`UDP ${source} setPilot: signed send failed`);
                }
            });
            write.firstSentAt ??= sigTs;
            write.endpoint = endpoint;
            write.sentParams = params;
            write.lastSendAt = performance.now();
            this.WIZ__TRACE_SIGNED_WRITE(`${realip}:38899`, write, 'sent');
        } catch {
            if (isCurrent()) {
                this.WIZ__TRACE_SIGNED_WRITE(source, write, 'send-threw');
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
        const writeId = this.stateWriteTraceId ?? randomUUID();
        if (home !== 'home1' && home !== 'home2') {
            this.WIZ__TRACE_SIGNED_WRITE(`${client_ip}:38899`, undefined, 'invalid-home', ` write=${writeId}`);
            this.log.warn(`UDP ${client_ip}:38899 setPilot: select a valid WiZ signing home in the device settings`);
            return;
        }
        const key = home === 'home1' ? this.config.udpSigningKey : this.config.udpSigningKey2;
        if (typeof key !== 'string' || key.length !== 32 || !/^[0-9a-f]+$/i.test(key)) {
            this.WIZ__TRACE_SIGNED_WRITE(
                `${client_ip}:38899`,
                undefined,
                'invalid-key-configuration',
                ` write=${writeId}`,
            );
            const number = home === 'home1' ? 1 : 2;
            this.log.warn(
                `UDP ${client_ip}:38899 setPilot: enter the 32-character hexadecimal UDP signing key for WiZ home ${number} in Devices`,
            );
            return;
        }
        this.WIZ__QUEUE_SIGNED_WRITE(client_ip, Buffer.from(key, 'hex'), params, kind, writeId);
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
     * @param {string} ip Configured device address
     * @param {string[]} required Channels needed to construct the command
     * @param {'rgb' | 'hue' | 'white'} transition Color control requesting the channels
     * @returns {Promise<{channels: Record<string, number>, fromScene?: boolean} | undefined>} Channels and mode context
     */
    async WIZ__REQUIRE_SIGNED_CHANNELS(ip, required, transition) {
        const color = this.WIZ__SIGNED_COLOR(ip);
        /** @returns {{channels: Record<string, number>, fromScene?: boolean} | undefined} Channels and mode context */
        const available = () => {
            const current = color.intent || color.observed;
            if ((current.sceneId ?? 0) > 0) {
                if (color.reconciling) {
                    return;
                }
                const channels =
                    transition === 'white'
                        ? { ...color.lastRgb, ...(color.lastWhite ?? { w: 0, c: 0 }) }
                        : (color.lastRgb ?? (transition === 'rgb' ? { r: 0, g: 0, b: 0 } : undefined));
                return channels ? { channels, fromScene: true } : undefined;
            }
            if (transition === 'rgb' && current.white === true && !color.reconciling) {
                // Remembered RGB is only a starting point for a deliberate mode switch.
                return { channels: color.lastRgb || { r: 0, g: 0, b: 0 } };
            }
            const { channels } = current;
            const reconciling = color.reconciling && performance.now() >= color.readAfter;
            return !reconciling && required.every(channel => isColorChannel(channels[channel]))
                ? { channels }
                : undefined;
        };
        const known = available();
        if (known) {
            return known;
        }
        const write = this.signedWrites.get(ip)?.active;
        if (!write || this.stopping) {
            return;
        }
        const budget = Math.min(SIGNED_COLOR_WAIT, Math.ceil(write.expiresAt - performance.now()));
        if (budget <= 0) {
            return;
        }
        const timeout = Promise.withResolvers();
        write.timer = this.setTimeout(() => timeout.resolve(undefined), budget);
        if (write.timer) {
            await Promise.race([this.WIZ__REQUEST_SIGNED_READBACK(ip, 0), timeout.promise]);
        }
        if (!this.stopping) {
            return available();
        }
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
                async () => {
                    if (!changedChannel || !PILOT_CHANNELS.includes(changedChannel) || !isColorChannel(changedValue)) {
                        this.log.warn(`Cannot set color channel for ${client_ip}: missing or invalid channel value`);
                        return null;
                    }
                    const rgbWrite = RGB_CHANNELS.includes(changedChannel);
                    const required = rgbWrite
                        ? RGB_CHANNELS.filter(channel => channel !== changedChannel)
                        : [changedChannel === 'w' ? 'c' : 'w'];
                    const known = await this.WIZ__REQUIRE_SIGNED_CHANNELS(
                        client_ip,
                        required,
                        rgbWrite ? 'rgb' : 'white',
                    );
                    if (!known) {
                        this.log.warn(`Cannot set color channel for ${client_ip}: companion channels are unknown`);
                        return null;
                    }
                    const channels = { ...known.channels, [changedChannel]: changedValue };
                    if (known.fromScene && changedValue === 0 && required.every(channel => channels[channel] === 0)) {
                        this.log.debug(`Cannot leave scene for ${client_ip}: requested color channels are all zero`);
                        void this.WIZ__REQUEST_SIGNED_READBACK(client_ip);
                        return null;
                    }
                    if (rgbWrite) {
                        return { r: channels.r, g: channels.g, b: channels.b };
                    }
                    const completeRGB = RGB_CHANNELS.every(channel => isColorChannel(channels[channel]));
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
        const awaitedChannels = signed
            ? await this.WIZ__REQUIRE_SIGNED_CHANNELS(client_ip, RGB_CHANNELS, 'hue')
            : undefined;
        const rgb = signed
            ? RGB_CHANNELS.map(channel => awaitedChannels?.channels[channel])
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
        if (state === 0 && this.WIZ__USES_SIGNING(client_ip)) {
            // Resolve at the front of the signed queue so prior successful writes can supply the color.
            this.WIZ__SETPILOT(
                client_ip,
                () => {
                    const color = this.WIZ__SIGNED_COLOR(client_ip);
                    const current = color.intent || color.observed;
                    if (!color.reconciling) {
                        const confirmedStatic = current.sceneId === 0 || !!color.intent;
                        const params = staticPilotParams(current, confirmedStatic);
                        const black = params?.r === 0 && params.g === 0 && params.b === 0 && !(params.w || params.c);
                        if (params && (!black || confirmedStatic)) {
                            return params;
                        }
                    }
                    if (color.lastStatic) {
                        return color.lastStatic;
                    }
                    return color.rgbObserved ? { r: 255, g: 255, b: 255 } : { temp: DEFAULT_STATIC_TEMP };
                },
                'scene',
            );
            return;
        }
        this.WIZ__SETPILOT(client_ip, { sceneid: state }, 'scene');
    }

    async WIZ__GET_IOB_STATE(ip, key) {
        const client_ip = ip.replace(/\./g, '_');
        return await this.getStateAsync(`${client_ip}.${key}`);
    }

    /** @param {ioBroker.Message} message Admin JSON Config request */
    async onSetupMessage(message) {
        if (!message?.callback || !/^system\.adapter\.admin\.\d+$/.test(message.from)) {
            return;
        }
        if (message.command === 'setupInterfaces') {
            const options = this.stopping ? [] : interfaceOptions(message.message?.forPush === true);
            this.sendTo(message.from, message.command, options, message.callback);
        } else if (message.command === 'testDeviceConnection') {
            let result;
            if (this.stopping) {
                result = 'stopped';
            } else if (this.connectionTestBusy || Date.now() < this.nextConnectionTest) {
                result = 'busy';
            } else {
                this.connectionTestBusy = true;
                this.nextConnectionTest = Date.now() + 1000;
                try {
                    result = await testConnection(
                        this,
                        message.message?.address,
                        this.config.bind_ip,
                        this.connectionTest.signal,
                    );
                } finally {
                    this.connectionTestBusy = false;
                }
            }
            // An empty native result lets Admin 7.6 show the translated success once without changing settings.
            const response = result === 'reachable' ? { result, native: {} } : { error: result };
            this.sendTo(message.from, message.command, response, message.callback);
        }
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
        this.connectionTest.abort();
        try {
            for (const queue of this.signedWrites.values()) {
                this.clearTimeout(queue.active?.timer);
                this.clearTimeout(queue.drain);
            }
            this.signedWrites.clear();
            for (const color of this.signedColors.values()) {
                this.clearTimeout(color.readTimer);
                this.clearTimeout(color.readback?.deadline);
                color.pendingReadback?.resolve();
                color.readback?.resolve();
            }
            this.signedColors.clear();
            this.offlinePollDevices.clear();
            for (const poller of this.pollers.values()) {
                this.clearInterval(poller);
            }
            this.pollers.clear();
            for (const timeout of this.timeoutList) {
                this.clearTimeout(timeout);
            }
            this.timeoutList.clear();
            for (const i in this.SOCKETS) {
                this.SOCKETS[i].close();
                this.ISONLINE[i] = false;
            }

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

                const client_ip = id.split('.').slice(2, 3).join().replace(/_/g, '.');

                // The evaluated handler references this variable by name.
                // eslint-disable-next-line @typescript-eslint/no-unused-vars
                const state_value = state.val;
                const previousTrace = this.stateWriteTraceId;
                this.stateWriteTraceId = undefined;
                if (this.WIZ__DEBUG_ENABLED() && CONTROL_STATES.has(state_name) && this.WIZ__USES_SIGNING(client_ip)) {
                    const from = state.from;
                    const sender =
                        typeof from === 'string' &&
                        from.length <= 64 &&
                        from.match(/^system\.adapter\.[a-z][a-z0-9_-]{0,39}\.\d{1,5}$/)?.[0] === from
                            ? from
                            : from === undefined
                              ? 'missing'
                              : 'other';
                    this.stateWriteTraceId = randomUUID();
                    this.log.debug(
                        `stateChange control=${state_name} ack=${state.ack === false ? 'false' : 'other'} from=${sender} write=${this.stateWriteTraceId}`,
                    );
                }
                // Signed handlers enqueue synchronously, including writes whose parameters are prepared later.
                try {
                    eval(AllDeviceAttributes.get_on_function(state_name));
                } finally {
                    this.stateWriteTraceId = previousTrace;
                }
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
        if (this.stopping) {
            return;
        }
        const FUNCTION_NAME = 'WIZ__INIT_DEVICES';
        this.log.debug(`__START ->  ${FUNCTION_NAME} [ ${ip} : ${name} ]`);

        try {
            const deviceId = ip.replace(/\./g, '_');
            this.MESSAGEQUEUE[ip] = Object.fromEntries(
                // Let polls finish their retries while minimal device setup is retried.
                Object.entries(this.MESSAGEQUEUE[ip] || {}).filter(([, data]) => data.readback || data.passivePoll),
            );
            this.log.debug(`-> CREATE Device: ${deviceId}`);

            let deviceStates = AllDeviceAttributes.MINIMAL();
            let deviceType = 'MINIMAL';

            const obj = await this.getStateAsync(`${deviceId}.system.moduleName`);
            if (this.stopping) {
                return;
            }

            if (obj && typeof obj.val === 'string' && obj.val.length > 5) {
                deviceType = obj.val;
                //this.log.warn(deviceType);
            }
            this.log.debug(`-> CREATE DeviceType: ${deviceType}`);

            if (deviceType == 'MINIMAL') {
                // reschedule until we know device type...
                const timeoutid = this.setTimeout(() => {
                    if (timeoutid) {
                        this.timeoutList.delete(timeoutid);
                    }
                    this.WIZ__INIT_DEVICE(ip, name);
                }, 5000);
                if (timeoutid) {
                    this.timeoutList.add(timeoutid);
                } else {
                    this.log.error('ERROR ERROR NO ${timeoutid} returned');
                }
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

                    const stateId = `${deviceId}.${statename}`;
                    await this.extendObjectAsync(stateId, {
                        type: 'state',
                        common: state.common,
                    });

                    if (statename === AllDeviceAttributes.conv_wiz_iob.sceneId) {
                        const sceneObject = await this.getObjectAsync(stateId);
                        if (sceneObject?.type === 'state' && Object.hasOwn(sceneObject.common, 'max')) {
                            // extendObjectAsync merges common and keeps the omitted max.
                            delete sceneObject.common.max;
                            sceneObject.native ??= {};
                            await this.setObjectAsync(stateId, sceneObject);
                        }
                    }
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
            if (!this.pollers.has(ip)) {
                this.WIZ__GETPILOT(ip);
                if (this.config.polling_intervall > 0) {
                    const poller = this.setInterval(
                        this.WIZ__GETPILOT.bind(this),
                        this.config.polling_intervall * 1000,
                        ip,
                    );
                    if (poller) {
                        this.pollers.set(ip, poller);
                    }
                }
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

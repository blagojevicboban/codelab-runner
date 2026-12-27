// This file is part of Moodle - http://moodle.org/
//
// Moodle is free software: you can redistribute it and/or modify
// it under the terms of the GNU General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Moodle is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU General Public License for more details.
//
// You should have received a copy of the GNU General Public License
// along with Moodle.  If not, see <http://www.gnu.org/licenses/>.


/**
 * Diagnostics of the network devices: interface counters, the log buffer (`show logging`), a clock for log time stamps
 * and the `debug` messages. Everything is derived from the simulator's trace entries and from convergence changes.
 *
 * @module     filter_netlab/engine/diagnostics-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/* eslint-disable complexity */
const LOG_LIMIT = 200;
// 2026-01-01 00:00:00 UTC in milliseconds.
const DEFAULT_BASE = 1767225600000;
const SEVERITY = {
    emergencies: 0, alerts: 1, critical: 2, errors: 3, warnings: 4, notifications: 5, informational: 6, debugging: 7,
};
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Debug features: `debug <command>` keyword path -> flag. */
export const DEBUG_FLAGS = Object.freeze({
    'ip icmp': 'icmp',
    'ip packet': 'packet',
    'ip nat': 'nat',
    'ip routing': 'routing',
    'ip ospf adj': 'ospf-adj',
    'ip ospf events': 'ospf-adj',
    eigrp: 'eigrp',
    arp: 'arp',
    'ppp authentication': 'ppp-auth',
});

const pad = (n, width = 2) => String(n).padStart(width, '0');

/**
 * The clock of a device: `clockSet` (epoch milliseconds at simulation time 0) or 2026-01-01 00:00:00 UTC.
 *
 * @param {object} dev
 * @param {number} simNow Simulation time in milliseconds
 * @returns {Date}
 */
export function deviceClock(dev, simNow) {
    const base = dev.ntpStatus?.synced ? dev.ntpStatus.base : (dev.clockBase ?? DEFAULT_BASE);
    return new Date(base + simNow);
}

/**
 * Format a time stamp as in a log line (`*Jan  1 00:00:05.123`).
 *
 * @param {object} dev
 * @param {number} simNow
 * @param {string} [kind] `log` or `debug`
 * @returns {string}
 */
export function logStamp(dev, simNow, kind = 'log') {
    const conf = dev.timestamps?.[kind] || {mode: 'datetime', msec: true};
    if (conf.mode === 'none') {
        return '';
    }
    const d = deviceClock(dev, simNow);
    const time = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
    if (conf.mode === 'uptime') {
        const total = Math.floor(simNow / 1000);
        return `${pad(Math.floor(total / 3600))}:${pad(Math.floor(total / 60) % 60)}:${pad(total % 60)}`;
    }
    const prefix = clockTrusted(dev) ? '' : '*';
    const year = conf.year ? ` ${d.getUTCFullYear()}` : '';
    const msec = conf.msec ? `.${pad(d.getUTCMilliseconds(), 3)}` : '';
    return `${prefix}${MONTHS[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2, ' ')}${year} ${time}${msec}`;
}

/**
 * Whether the clock was set by hand or synchronized with NTP (no `*` in front of the time).
 *
 * @param {object} dev
 * @returns {boolean}
 */
export function clockTrusted(dev) {
    return dev.clockBase !== undefined || Boolean(dev.ntpStatus?.synced);
}

/**
 * Text of `show clock`.
 *
 * @param {object} dev
 * @param {number} simNow
 * @returns {string}
 */
export function clockText(dev, simNow) {
    const d = deviceClock(dev, simNow);
    const prefix = clockTrusted(dev) ? '' : '*';
    const time = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`;
    return `${prefix}${time} UTC `
        + `${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()} ${d.getUTCFullYear()}`;
}

/**
 * Whether a device keeps a log (routers and switches).
 *
 * @param {object} dev
 * @returns {boolean}
 */
function hasLog(dev) {
    return dev.type === 'router' || dev.type === 'switch' || dev.type === 'l3switch';
}

/**
 * Severity number of a level given as a name or a digit.
 *
 * @param {string|number|undefined} level
 * @param {number} fallback
 * @returns {number}
 */
export function levelNumber(level, fallback) {
    if (level === undefined || level === null) {
        return fallback;
    }
    if (SEVERITY[level] !== undefined) {
        return SEVERITY[level];
    }
    return /^[0-7]$/.test(String(level)) ? Number(level) : fallback;
}

/**
 * Add a message to the log buffer of a device.
 *
 * @param {object} dev
 * @param {number} simNow
 * @param {string} text Message without time stamp
 * @param {boolean} [debug] A debug line is also shown after the next command
 */
export function logMessage(dev, simNow, text, debug = false) {
    if (!hasLog(dev) || dev.logging?.buffered === null) {
        return;
    }
    const found = /%[A-Z0-9_]+-(\d)-/.exec(text);
    const severity = debug ? 7 : Number(found ? found[1] : 6);
    if (severity > levelNumber(dev.logging?.buffered?.level, 7)) {
        return;
    }
    const stamp = logStamp(dev, simNow, debug ? 'debug' : 'log');
    const line = stamp ? `${stamp}: ${text}` : text;
    dev.logBuffer = dev.logBuffer || [];
    dev.logBuffer.push(line);
    if (dev.logBuffer.length > LOG_LIMIT) {
        dev.logBuffer.shift();
    }
    if (debug) {
        dev.debugQueue = dev.debugQueue || [];
        dev.debugQueue.push(line);
        if (dev.debugQueue.length > LOG_LIMIT) {
            dev.debugQueue.shift();
        }
    }
}

/**
 * Take the debug lines produced since the last command.
 *
 * @param {object} dev
 * @returns {string[]}
 */
export function drainDebug(dev) {
    const lines = dev.debugQueue || [];
    dev.debugQueue = [];
    return lines;
}

/**
 * Counters of an interface (created on first use).
 *
 * @param {object} iface
 * @returns {object}
 */
export function counters(iface) {
    iface.counters = iface.counters || {inPackets: 0, inBytes: 0, outPackets: 0, outBytes: 0, inDrops: 0};
    return iface.counters;
}

/**
 * Estimated size of a frame in bytes (the simulator does not model sizes).
 *
 * @param {object} frame
 * @returns {number}
 */
function frameSize(frame) {
    if (frame?.l2?.etherType === 'ARP') {
        return 60;
    }
    return frame?.payload?.type?.startsWith('echo') ? 100 : 64;
}

const ICMP_NAMES = {
    'echo-request': 'echo',
    'echo-reply': 'echo reply',
    'time-exceeded': 'time exceeded',
    'dest-unreachable': 'dst unreachable',
};

/**
 * Debug text of one trace entry for a device, or null when the entry is not interesting.
 *
 * @param {object} dev
 * @param {object} entry
 * @param {Set<string>} flags
 * @returns {string[]}
 */
function debugLines(dev, entry, flags) {
    const frame = entry.frame;
    const out = [];
    const own = (ip) => Boolean(ip) && Array.from(dev.interfaces.values()).some((i) => i.ip === ip);
    const sent = entry.action === 'transmit';
    const rcvd = entry.action === 'receive';
    if (flags.has('arp') && frame?.l2?.etherType === 'ARP' && (sent || rcvd) && frame.payload) {
        const a = frame.payload;
        out.push(`IP ARP: ${sent ? 'sent' : 'rcvd'} ${a.op === 'request' ? 'req' : 'rep'} src ${a.senderIp} ${a.senderMac}, `
            + `dst ${a.targetIp} ${entry.iface}`);
    }
    if (frame?.l2?.etherType !== 'IPv4' || !frame.l3) {
        return out;
    }
    const {srcIp, dstIp} = frame.l3;
    if (flags.has('icmp') && frame.l3.nextProto === 'ICMP' && ICMP_NAMES[frame.payload?.type]
        && ((rcvd && own(dstIp)) || (sent && own(srcIp)))) {
        out.push(`ICMP: ${ICMP_NAMES[frame.payload.type]} ${sent ? 'sent' : 'rcvd'}, src ${srcIp}, dst ${dstIp}`);
    }
    if (flags.has('packet') && (sent || rcvd)) {
        const verb = rcvd ? `rcvd ${own(dstIp) ? 4 : 1}` : (own(srcIp) && 'sending') || 'forward';
        out.push(`IP: s=${srcIp} (${entry.iface}), d=${dstIp} (${entry.iface}), len ${frameSize(frame)}, ${verb}`);
    }
    if (flags.has('nat') && entry.action === 'nat') {
        out.push(`NAT: ${entry.reason}`);
    }
    return out;
}

/**
 * Called for every trace entry: counts frames on the interfaces and creates debug messages.
 *
 * @param {object} sim
 * @param {object} entry
 */
export function observeTrace(sim, entry) {
    const dev = sim.devices.get(entry.deviceId);
    if (!dev) {
        return;
    }
    const iface = dev.getInterface(entry.iface);
    if (iface && !iface.parentInterface) {
        const c = counters(iface);
        if (entry.action === 'transmit') {
            c.outPackets++;
            c.outBytes += frameSize(entry.frame);
        } else if (entry.action === 'receive') {
            c.inPackets++;
            c.inBytes += frameSize(entry.frame);
        } else if (entry.action === 'drop') {
            c.inDrops++;
        }
    }
    if (dev.debugFlags?.size && hasLog(dev)) {
        for (const text of debugLines(dev, entry, dev.debugFlags)) {
            logMessage(dev, sim.now, text, true);
        }
    }
}

/**
 * After a convergence: log link state changes (`%LINK-3-UPDOWN`) and OSPF adjacency changes (`%OSPF-5-ADJCHG`).
 *
 * @param {object} sim
 */
export function convergeDiagnostics(sim) {
    convergeNtp(sim);
    for (const dev of sim.devices.values()) {
        if (!hasLog(dev)) {
            continue;
        }
        for (const iface of dev.interfaces.values()) {
            const up = Boolean(dev.poweredOn && sim.isLinkUp(dev, iface));
            const was = iface.lastUp;
            iface.lastUp = up;
            if (was === undefined || was === up) {
                continue;
            }
            const word = up ? 'up' : 'down';
            const state = !iface.adminUp ? 'administratively down' : word;
            const first = !iface.adminUp
                ? `%LINK-5-CHANGED: Interface ${iface.name}, changed state to ${state}`
                : `%LINK-3-UPDOWN: Interface ${iface.name}, changed state to ${word}`;
            logMessage(dev, sim.now, first);
            logMessage(dev, sim.now, `%LINEPROTO-5-UPDOWN: Line protocol on Interface ${iface.name}, changed state to ${word}`);
        }
        const now = new Map((dev.ospfNeighbors || []).map((n) => [`${n.neighborId}|${n.iface}`, n]));
        const before = dev.lastOspfNeighbors || new Map();
        const pid = dev.ospf?.processId ?? 1;
        for (const [key, n] of now) {
            if (!before.has(key)) {
                const text = `%OSPF-5-ADJCHG: Process ${pid}, Nbr ${n.neighborId} on ${n.iface} from LOADING to FULL, Loading Done`;
                logMessage(dev, sim.now, text, dev.debugFlags?.has('ospf-adj'));
            }
        }
        for (const [key, n] of before) {
            if (!now.has(key)) {
                const text = `%OSPF-5-ADJCHG: Process ${pid}, Nbr ${n.neighborId} on ${n.iface} from FULL to DOWN, `
                    + 'Neighbor Down: Interface down or detached';
                logMessage(dev, sim.now, text, dev.debugFlags?.has('ospf-adj'));
            }
        }
        dev.lastOspfNeighbors = now;
    }
}

/**
 * NTP: a device with `ntp master` is a time source; a device with `ntp server <ip>` is synchronized when the server is
 * reachable and itself synchronized. The client takes the clock of its server.
 *
 * @param {object} sim
 */
export function convergeNtp(sim) {
    const devices = Array.from(sim.devices.values());
    for (const dev of devices) {
        dev.ntpStatus = null;
        if (dev.ntp?.master !== undefined && dev.ntp.master !== null && dev.poweredOn) {
            dev.ntpStatus = {
                synced: true, stratum: Number(dev.ntp.master) || 8, reference: '127.127.1.1', base: dev.clockBase ?? DEFAULT_BASE,
            };
        }
    }
    for (let pass = 0; pass < devices.length; pass++) {
        let changed = false;
        for (const dev of devices) {
            if (dev.ntpStatus || !dev.poweredOn || !(dev.ntp?.servers || []).length) {
                continue;
            }
            for (const ip of dev.ntp.servers) {
                const owner = devices.find((d) => d !== dev && d.ntpStatus?.synced
                    && d.findInterfaceByIp(ip, (dd, ii) => sim.isLinkUp(dd, ii)));
                if (owner && dev.lookupRoute(ip, (d, i) => sim.isLinkUp(d, i))) {
                    dev.ntpStatus = {synced: true, stratum: owner.ntpStatus.stratum + 1, reference: ip, base: owner.ntpStatus.base};
                    changed = true;
                    break;
                }
            }
        }
        if (!changed) {
            break;
        }
    }
}

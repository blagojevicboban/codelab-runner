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
 * Defences of the simulated network: DHCP snooping, Dynamic ARP Inspection, a stateful zone firewall and an intrusion
 * detection log.
 *
 * @module     filter_netlab/engine/protocols/security-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

export const ZONES = ['inside', 'outside', 'dmz'];

/** Distinct ports one source may try on one host before the IDS reports a scan. */
const SCAN_PORTS = 4;

/** Connection openings to one port before the IDS reports a flood. */
const FLOOD_SYNS = 20;

/**
 * Check a frame that enters a switch against DHCP snooping and Dynamic ARP Inspection, and learn the bindings.
 *
 * @param {object} sw
 * @param {object} inIface
 * @param {object} frame
 * @returns {string|null} why the frame is dropped
 */
export function switchGuard(sw, inIface, frame) {
    const payload = frame.payload || {};
    if (sw.dhcpSnooping?.enabled && payload.protocol === 'DHCP' && ['offer', 'ack'].includes(payload.op)) {
        if (!inIface.dhcpTrust) {
            return `DHCP snooping: server message on untrusted port ${inIface.name}`;
        }
        const mac = payload.clientMac || payload.chaddr;
        const ip = payload.yiaddr || payload.ip;
        if (payload.op === 'ack' && mac && ip) {
            sw.snoopedBindings.set(ip, mac);
        }
    }
    if (sw.arpInspection?.enabled && frame.l2?.etherType === 'ARP' && !inIface.arpTrust && payload.senderIp
        && payload.senderIp !== '0.0.0.0') {
        const fixed = (sw.arpInspection.bindings || []).find((b) => b.ip === payload.senderIp);
        const mac = fixed?.mac || sw.snoopedBindings.get(payload.senderIp);
        if (!mac || String(mac).toLowerCase() !== String(payload.senderMac).toLowerCase()) {
            return `ARP inspection: ${payload.senderIp} is not bound to ${payload.senderMac} (port ${inIface.name})`;
        }
    }
    return null;
}

/**
 * Add an alert once.
 *
 * @param {object} dev
 * @param {number} now
 * @param {string} kind
 * @param {string} text
 */
function alert(dev, now, kind, text) {
    if (!dev.idsAlerts.some((a) => a.text === text)) {
        dev.idsAlerts.push({time: now, kind, text});
    }
}

/**
 * Let the intrusion detection of a device look at a frame.
 *
 * @param {object} dev
 * @param {object} frame
 * @param {number} now
 */
export function observe(dev, frame, now) {
    if (!dev.ids?.enabled) {
        return;
    }
    const memory = dev.idsMemory;
    const payload = frame.payload || {};
    if (frame.l2?.etherType === 'ARP' && payload.senderIp && payload.senderIp !== '0.0.0.0') {
        const known = memory.arp.get(payload.senderIp);
        if (known && known !== payload.senderMac) {
            alert(dev, now, 'arp_spoof', `ARP spoofing: ${payload.senderIp} moved from ${known} to ${payload.senderMac}`);
        } else {
            memory.arp.set(payload.senderIp, payload.senderMac);
        }
        return;
    }
    const flags = frame.l4?.flags || [];
    if (frame.l3?.nextProto !== 'TCP' || !flags.includes('SYN') || flags.includes('ACK') || memory.seen.has(frame.id)) {
        return;
    }
    memory.seen.add(frame.id);
    const pair = `${frame.l3.srcIp}>${frame.l3.dstIp}`;
    const ports = memory.ports.get(pair) || new Set();
    ports.add(frame.l4.dstPort);
    memory.ports.set(pair, ports);
    if (ports.size >= SCAN_PORTS) {
        alert(dev, now, 'port_scan', `Port scan: ${frame.l3.srcIp} -> ${frame.l3.dstIp}`);
    }
    const service = `${frame.l3.dstIp}:${frame.l4.dstPort}`;
    const syns = (memory.syns.get(service) || 0) + 1;
    memory.syns.set(service, syns);
    if (syns >= FLOOD_SYNS) {
        alert(dev, now, 'syn_flood', `SYN flood against ${service}`);
    }
}

/**
 * Key of a connection as seen from one direction.
 *
 * @param {object} l3
 * @param {object} l4
 * @param {object} payload
 * @param {boolean} reply look for the connection this packet answers
 * @returns {string}
 */
function connection(l3, l4, payload, reply) {
    const ends = [`${l3.srcIp}:${l4?.srcPort ?? ''}`, `${l3.dstIp}:${l4?.dstPort ?? ''}`];
    if (reply) {
        ends.reverse();
    }
    return `${l3.nextProto}|${ends.join('|')}|${l4 ? '' : payload?.icmpId ?? ''}`;
}

/**
 * Whether a firewall rule fits a packet crossing two zones.
 *
 * @param {object} rule {from, to, protocol, port, action}
 * @param {string} from
 * @param {string} to
 * @param {object} frame
 * @returns {boolean}
 */
function fits(rule, from, to, frame) {
    const protocol = String(rule.protocol || 'ip').toLowerCase();
    return (rule.from === 'any' || rule.from === from) && (rule.to === 'any' || rule.to === to)
        && (protocol === 'ip' || protocol === String(frame.l3.nextProto).toLowerCase())
        && (!rule.port || Number(rule.port) === frame.l4?.dstPort)
        && (!rule.host || rule.host === frame.l3.dstIp);
}

/**
 * Decide whether a firewall lets a packet pass from one zone into another. Answers of permitted connections pass.
 * Without a rule, inside may go everywhere and the demilitarised zone may go outside.
 *
 * @param {object} dev
 * @param {object} inIface
 * @param {object} outIface
 * @param {object} frame
 * @returns {string|null} why the packet is dropped
 */
export function firewallDenies(dev, inIface, outIface, frame) {
    const from = inIface?.zone;
    const to = outIface?.zone;
    if (!dev.firewall?.enabled || !from || !to || from === to) {
        return null;
    }
    if (dev.connections.has(connection(frame.l3, frame.l4, frame.payload, true))) {
        return null;
    }
    const rule = (dev.firewall.rules || []).find((r) => fits(r, from, to, frame));
    const permitted = rule ? rule.action === 'permit' : from === 'inside' || (from === 'dmz' && to === 'outside');
    if (!permitted) {
        dev.firewallDrops++;
        return `Firewall: ${from} -> ${to} ${frame.l3.nextProto}${frame.l4 ? `/${frame.l4.dstPort}` : ''} denied`;
    }
    dev.connections.add(connection(frame.l3, frame.l4, frame.payload, false));
    return null;
}

/**
 * Whether a forward proxy refuses a host name.
 *
 * @param {object} proxy {blocked: string[]}
 * @param {string} host
 * @returns {boolean}
 */
export function isBlocked(proxy, host) {
    const name = String(host || '').toLowerCase().split(':')[0];
    return (proxy.blocked || []).some((domain) => {
        const wanted = String(domain).toLowerCase();
        return name === wanted || name.endsWith(`.${wanted}`);
    });
}

/**
 * Whether an access point lets a client associate: the same security and key, and the address list of the point.
 *
 * @param {object} ap
 * @param {object} client
 * @param {string} clientMac
 * @returns {boolean}
 */
export function accepts(ap, client, clientMac) {
    const point = ap.wireless;
    if (point.ssid !== client.wireless.ssid) {
        return false;
    }
    const list = point.macFilter || [];
    if (list.length && !list.some((mac) => String(mac).toLowerCase() === String(clientMac).toLowerCase())) {
        return false;
    }
    if (point.security === 'wpa2' || point.security === 'wep') {
        return client.wireless.security === point.security && client.wireless.passphrase === point.passphrase;
    }
    return true;
}

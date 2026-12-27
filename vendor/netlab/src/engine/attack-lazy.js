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
 * Small teaching versions of nmap, arpspoof, macchanger, hping3 and the aircrack tools for the attacker device. They
 * only send frames inside the simulated topology; nothing leaves the page.
 *
 * @module     filter_netlab/engine/attack-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/* eslint-disable quote-props */
import {createArpFrame, createTcpFrame} from './packet-lazy.js';
import {generateMac, normalizeMac, parseIPv4, subnetInfo} from './ip-lazy.js';

export const SCAN_DEFAULT_PORTS = [21, 22, 23, 25, 53, 80, 110, 143, 443, 8080];

const VERSIONS = {
    21: ['ftp', 'vsftpd 3.0.5'], 22: ['ssh', 'OpenSSH 9.6'], 23: ['telnet', 'telnetd'], 25: ['smtp', 'Postfix smtpd'],
    53: ['domain', 'dnsmasq 2.90'], 80: ['http', 'NetLab httpd 1.0'], 110: ['pop3', 'Dovecot pop3d'],
    143: ['imap', 'Dovecot imapd'], 443: ['https', 'NetLab httpd 1.0'], 8080: ['http-proxy', 'NetLab proxy 1.0'],
};

/** Words the cracking of a WPA2 handshake tries. */
const WORDLIST = ['12345678', '123456789', 'password', 'qwertyuiop', 'lozinka123', 'admin1234', 'sifra123', '11111111'];

const MAX_FLOOD = 500;

/**
 * Service name of a port.
 *
 * @param {number} port
 * @returns {string[]} name and version
 */
export function serviceOf(port) {
    return VERSIONS[port] || ['unknown', ''];
}

/**
 * Device that holds an address.
 *
 * @param {object} sim
 * @param {string} ip
 * @returns {object|null}
 */
function ownerOf(sim, ip) {
    return Array.from(sim.devices.values()).find((d) => Array.from(d.interfaces.values()).some((i) => i.ip === ip)) || null;
}

/**
 * Addresses of the topology that fall into a target: an address or a block.
 *
 * @param {object} sim
 * @param {object} attacker
 * @param {string} target
 * @returns {string[]}
 */
export function targetsOf(sim, attacker, target) {
    const [address, prefix] = String(target).split('/');
    if (prefix === undefined) {
        return parseIPv4(address) === null ? [] : [address];
    }
    const block = subnetInfo(address, Number(prefix));
    if (!block) {
        return [];
    }
    const found = new Set();
    sim.devices.forEach((dev) => dev.interfaces.forEach((iface) => {
        if (dev !== attacker && iface.ip && subnetInfo(iface.ip, Number(prefix))?.network === block.network) {
            found.add(iface.ip);
        }
    }));
    return [...found].sort((a, b) => parseIPv4(a) - parseIPv4(b));
}

/**
 * Open a connection without finishing it and return the answer.
 *
 * @param {object} sim
 * @param {object} attacker
 * @param {string} ip
 * @param {number} port
 * @returns {string} open, closed or filtered
 */
function probe(sim, attacker, ip, port) {
    const flowId = `scan-${attacker.id}-${++sim.flowSeq}`;
    const record = {dev: attacker, flags: null};
    sim.scans.set(flowId, record);
    sim.openTcp(attacker, ip, port, flowId, {});
    sim.runUntilIdle();
    sim.scans.delete(flowId);
    if (!record.flags) {
        return 'filtered';
    }
    return record.flags.includes('SYN') ? 'open' : 'closed';
}

/**
 * Send connection openings with a forged source address, as `nmap -D` does to hide among decoys.
 *
 * @param {object} sim
 * @param {object} attacker
 * @param {string} ip
 * @param {number[]} ports
 * @param {string[]} decoys
 */
function sendDecoys(sim, attacker, ip, ports, decoys) {
    const route = attacker.lookupRoute(ip, (d, i) => sim.isLinkUp(d, i));
    const out = route ? attacker.getInterface(route.outIface) : null;
    if (!out) {
        return;
    }
    decoys.forEach((decoy) => ports.forEach((port) => {
        sim.sendIPv4ViaRoute(attacker, createTcpFrame({srcMac: out.mac, srcIp: decoy, dstIp: ip,
            srcPort: sim.ephemeralPortSeq++, dstPort: port, flags: ['SYN'], seq: 1000, payload: {protocol: 'TCP'},
            meta: {originDevice: attacker.id, createdAt: sim.now}}), route);
        sim.runUntilIdle();
    }));
}

/**
 * A ping sweep or a half open (SYN) port scan.
 *
 * @param {object} sim
 * @param {object} attacker
 * @param {object} wanted {target, pingOnly, ports, decoys}
 * @returns {Array<{ip: string, mac: ?string, ports: Array<{port: number, state: string}>}>} hosts that are up
 */
export function scan(sim, attacker, wanted) {
    const {target, pingOnly = false, ports = SCAN_DEFAULT_PORTS, decoys = []} = wanted;
    return targetsOf(sim, attacker, target).map((ip) => {
        const alive = sim.ping(attacker.id, ip, {count: 1}).success;
        if (pingOnly) {
            return alive ? {ip, mac: attacker.lookupArp(ip, sim.now)?.mac || null, ports: []} : null;
        }
        if (decoys.length) {
            sendDecoys(sim, attacker, ip, ports, decoys.filter((d) => parseIPv4(d) !== null));
        }
        const results = ports.map((port) => ({port, state: probe(sim, attacker, ip, port)}));
        return alive || results.some((r) => r.state !== 'filtered')
            ? {ip, mac: attacker.lookupArp(ip, sim.now)?.mac || null, ports: results} : null;
    }).filter(Boolean);
}

/**
 * Tell the victim that the attacker is the gateway and the gateway that the attacker is the victim. The attacker
 * then forwards between them and sees the traffic.
 *
 * @param {object} sim
 * @param {object} attacker
 * @param {string} victimIp
 * @param {string} gatewayIp
 * @returns {{success: boolean, error: ?string, victimMac: ?string}}
 */
export function arpSpoof(sim, attacker, victimIp, gatewayIp) {
    const iface = Array.from(attacker.interfaces.values()).find((i) => i.ip && i.linkId);
    if (!iface) {
        return {success: false, error: 'The attacker has no connected interface with an address', victimMac: null};
    }
    const learn = (ip) => {
        sim.ping(attacker.id, ip, {count: 1});
        return attacker.lookupArp(ip, sim.now)?.mac || null;
    };
    const victimMac = learn(victimIp);
    const gatewayMac = learn(gatewayIp);
    if (!victimMac || !gatewayMac) {
        return {success: false, error: `No ARP answer from ${victimMac ? gatewayIp : victimIp}`, victimMac};
    }
    const lie = (claimedIp, toIp, toMac) => sim.transmit(attacker, iface, createArpFrame({op: 'reply',
        senderMac: iface.mac, senderIp: claimedIp, targetMac: toMac, targetIp: toIp, dstMac: toMac,
        meta: {originDevice: attacker.id, createdAt: sim.now}}));
    attacker.mitm = true;
    lie(gatewayIp, victimIp, victimMac);
    lie(victimIp, gatewayIp, gatewayMac);
    sim.runUntilIdle();
    const victim = ownerOf(sim, victimIp);
    const poisoned = victim?.lookupArp(gatewayIp, sim.now)?.mac === iface.mac;
    return {success: poisoned, error: poisoned ? null : 'The forged replies did not reach the victim', victimMac};
}

/**
 * Flood a port with connection openings that are never finished.
 *
 * @param {object} sim
 * @param {object} attacker
 * @param {string} ip
 * @param {number} port
 * @param {number} count
 * @returns {{sent: number, halfOpen: number, refusing: boolean}}
 */
export function synFlood(sim, attacker, ip, port, count) {
    const total = Math.max(1, Math.min(MAX_FLOOD, count));
    for (let i = 0; i < total; i++) {
        const flowId = `flood-${attacker.id}-${++sim.flowSeq}`;
        sim.scans.set(flowId, {dev: attacker, flags: null});
        sim.openTcp(attacker, ip, port, flowId, {flood: true});
        sim.runUntilIdle();
        sim.scans.delete(flowId);
    }
    const target = ownerOf(sim, ip);
    const halfOpen = target?.halfOpen || 0;
    return {sent: total, halfOpen, refusing: Boolean(target) && !target.synCookies && halfOpen >= target.synBacklog};
}

/**
 * Give an interface another MAC address.
 *
 * @param {object} sim
 * @param {object} attacker
 * @param {string} ifaceName
 * @param {string|null} mac null for a random one
 * @returns {{success: boolean, before: ?string, after: ?string}}
 */
export function changeMac(sim, attacker, ifaceName, mac) {
    const iface = attacker.getInterface(ifaceName);
    const wanted = mac === null ? generateMac(4096 + (++sim.flowSeq)) : normalizeMac(mac);
    if (!iface || !wanted) {
        return {success: false, before: iface?.mac || null, after: null};
    }
    const before = iface.mac;
    iface.mac = wanted;
    sim.converge();
    return {success: true, before, after: wanted};
}

/**
 * Access points the attacker hears, hidden names included, with the addresses of their clients.
 *
 * @param {object} sim
 * @returns {Array<{ssid: string, hidden: boolean, security: string, clients: string[]}>}
 */
export function listWireless(sim) {
    const devices = Array.from(sim.devices.values());
    return devices.filter((d) => d.type === 'ap' && d.poweredOn && d.wireless?.ssid).map((ap) => ({
        ssid: ap.wireless.ssid,
        hidden: Boolean(ap.wireless.hidden),
        security: ap.wireless.security,
        clients: devices.filter((d) => d.wireless?.associatedAp === ap.id)
            .map((d) => d.getInterface('Wireless0')?.mac).filter(Boolean),
    }));
}

/**
 * Try to find the key of a network: a WEP key falls to enough captured packets, a WPA2 passphrase only to a word list.
 *
 * @param {object} sim
 * @param {string} ssid
 * @returns {{found: boolean, key: ?string, message: string}}
 */
export function crackWireless(sim, ssid) {
    const ap = Array.from(sim.devices.values()).find((d) => d.type === 'ap' && d.wireless?.ssid === ssid);
    if (!ap) {
        return {found: false, key: null, message: `No network named ${ssid}`};
    }
    const {security, passphrase} = ap.wireless;
    if (security === 'open') {
        return {found: true, key: '', message: 'The network is open: no key is needed'};
    }
    if (security === 'wep') {
        return {found: true, key: passphrase,
            message: 'WEP reuses its initialisation vectors: the key follows from the captured packets, however long it is'};
    }
    if (WORDLIST.includes(passphrase)) {
        return {found: true, key: passphrase, message: `Handshake captured; the passphrase is in the word list`};
    }
    return {found: false, key: null, message: `Handshake captured; none of ${WORDLIST.length} words of the list fits`};
}

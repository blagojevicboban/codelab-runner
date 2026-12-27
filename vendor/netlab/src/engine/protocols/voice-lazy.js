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
 * IP telephony: voice VLAN tagging of the IP phone, Cisco Unified CME on a router (`telephony-service`, `ephone-dn`,
 * `ephone`), phone registration and calls between registered phones.
 *
 * @module     filter_netlab/engine/protocols/voice-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/**
 * The numeric voice VLAN of a switch port.
 *
 * @param {object} iface
 * @returns {number|null}
 */
export function voiceVlanOf(iface) {
    return iface && iface.mode !== 'trunk' && Number.isInteger(iface.voiceVlan) ? iface.voiceVlan : null;
}

/**
 * Whether an access port carries a VLAN (its access VLAN or its voice VLAN).
 *
 * @param {object} iface
 * @param {number} vlan
 * @returns {boolean}
 */
export function accessPermits(iface, vlan) {
    const access = iface.accessVlan === undefined || iface.accessVlan === null ? 1 : iface.accessVlan;
    return access === vlan || voiceVlanOf(iface) === vlan;
}

/**
 * The 802.1Q tag an IP phone puts on its frames: the voice VLAN of the switch port it is plugged into.
 *
 * @param {object} sim
 * @param {object} phone
 * @param {object} iface
 * @returns {number|null}
 */
export function phoneTag(sim, phone, iface) {
    const link = iface.linkId ? sim.links.get(iface.linkId) : null;
    if (!link) {
        return null;
    }
    const end = link.a.deviceId === phone.id && link.a.iface === iface.name ? link.b : link.a;
    const peer = sim.getDevice(end.deviceId);
    const port = peer && peer.isSwitch() ? peer.getInterface(end.iface) : null;
    return port ? voiceVlanOf(port) : null;
}

/**
 * Canonical form of a MAC address (12 lower-case hex digits).
 *
 * @param {string} mac
 * @returns {string}
 */
export function macKey(mac) {
    return String(mac || '').replace(/[^0-9a-f]/gi, '').toLowerCase();
}

/**
 * The Call Manager Express router of a phone: the router whose `ip source-address` is the phone's call manager address.
 *
 * @param {object} sim
 * @param {object} phone
 * @returns {object|null}
 */
export function cmeOf(sim, phone) {
    const address = phone.phone?.callManager;
    if (!address) {
        return null;
    }
    for (const dev of sim.devices.values()) {
        if (dev.poweredOn && dev.telephony?.sourceIp === address && dev.findInterfaceByIp(address, (d, i) => sim.isLinkUp(d, i))) {
            return dev;
        }
    }
    return null;
}

/**
 * The directory number of an ephone: the first button that points to an ephone-dn with a number.
 *
 * @param {object} cme
 * @param {object} ephone
 * @returns {string|null}
 */
export function ephoneNumber(cme, ephone) {
    for (const button of ephone.buttons || []) {
        const dn = cme.telephony.dns?.[button.dn];
        if (dn && dn.number) {
            return dn.number;
        }
    }
    return null;
}

/**
 * The IP phone device that has a MAC address.
 *
 * @param {object} sim
 * @param {string} mac
 * @returns {object|null}
 */
function phoneByMac(sim, mac) {
    const key = macKey(mac);
    for (const dev of sim.devices.values()) {
        const nic = dev.type === 'ipphone' ? dev.getInterface('FastEthernet0') : null;
        if (nic && macKey(nic.mac) === key) {
            return dev;
        }
    }
    return null;
}

/**
 * Registration state of an IP phone with its Call Manager Express.
 *
 * @param {object} sim
 * @param {object} phone
 * @returns {{registered: boolean, reason: string, number: string|null, cme: object|null, ephoneId: string|null}}
 */
export function phoneStatus(sim, phone) {
    const fail = (reason, cme = null) => ({registered: false, reason, number: null, cme, ephoneId: null});
    const nic = phone.getInterface('FastEthernet0');
    if (!phone.poweredOn) {
        return fail('The phone is powered off.');
    }
    if (!nic || !nic.ip || !sim.isLinkUp(phone, nic)) {
        return fail(nic && nic.ip ? 'The phone has no link.' : 'The phone has no IP address.');
    }
    const address = phone.phone?.callManager;
    if (!address) {
        return fail('No call manager address (phone callmanager <ip>).');
    }
    const cme = cmeOf(sim, phone);
    if (!cme) {
        return fail(`No Call Manager Express answers on ${address}.`);
    }
    if (!sim.ping(phone.id, address, {count: 1}).success) {
        return fail(`Call manager ${address} is not reachable.`, cme);
    }
    const key = macKey(nic.mac);
    const entry = Object.entries(cme.telephony.ephones || {}).find(([, e]) => macKey(e.mac) === key);
    if (!entry) {
        return fail(`The ephone with MAC ${nic.mac} is not configured on ${cme.hostname}.`, cme);
    }
    const number = ephoneNumber(cme, entry[1]);
    if (!number) {
        return fail(`The ephone ${entry[0]} has no button with an ephone-dn number.`, cme);
    }
    return {registered: true, reason: '', number, cme, ephoneId: entry[0]};
}

/**
 * Phones registered with a Call Manager Express router, by ephone tag.
 *
 * @param {object} sim
 * @param {object} cme
 * @returns {Array<{ephoneId: string, mac: string, phone: object|null, number: string|null, registered: boolean}>}
 */
export function ephoneRows(sim, cme) {
    return Object.entries(cme.telephony?.ephones || {}).sort((a, b) => Number(a[0]) - Number(b[0])).map(([id, e]) => {
        const phone = phoneByMac(sim, e.mac);
        const status = phone ? phoneStatus(sim, phone) : null;
        return {
            ephoneId: id, mac: e.mac, phone, number: ephoneNumber(cme, e),
            registered: Boolean(status && status.registered && status.cme === cme),
        };
    });
}

/**
 * A call from a phone to a directory number.
 *
 * @param {object} sim
 * @param {object} phone
 * @param {string} number
 * @returns {{ok: boolean, text: string}}
 */
export function dial(sim, phone, number) {
    const status = phoneStatus(sim, phone);
    if (!status.registered) {
        return {ok: false, text: `Call failed: this phone is not registered. ${status.reason}`};
    }
    const cme = status.cme;
    const log = (result) => {
        cme.callLog = cme.callLog || [];
        cme.callLog.push({time: sim.now, from: status.number, to: number, result});
    };
    if (number === status.number) {
        log('busy');
        return {ok: false, text: `Call failed: ${number} is your own number (busy).`};
    }
    const target = ephoneRows(sim, cme).find((r) => r.number === number);
    if (!target) {
        log('unallocated number');
        return {ok: false, text: `Call failed: unallocated number ${number}.`};
    }
    if (!target.registered) {
        log('unregistered');
        return {ok: false, text: `Call failed: ${number} is not registered.`};
    }
    const ip = target.phone.getInterface('FastEthernet0').ip;
    if (!sim.ping(phone.id, ip, {count: 1}).success) {
        log('no media path');
        return {ok: false, text: `Call failed: no IP path between the phones (${status.number} to ${number}).`};
    }
    log('connected');
    return {ok: true, text: `Ringing ${number} (${target.phone.hostname})... connected: ${status.number} <-> ${number}.`};
}

/**
 * Commands of an IP phone: `phone`, `phone callmanager <ip>`, `dial <number>`.
 *
 * @param {object} sim
 * @param {object} phone
 * @param {string[]} tokens
 * @returns {string|null} null for a command that is not a phone command
 */
export function phoneCommand(sim, phone, tokens) {
    const word = (tokens[0] || '').toLowerCase();
    if (word === 'dial') {
        return tokens[1] ? dial(sim, phone, tokens[1]).text : 'Usage: dial <number>';
    }
    if (word !== 'phone') {
        return null;
    }
    if ((tokens[1] || '').toLowerCase() === 'callmanager') {
        if (!tokens[2]) {
            return 'Usage: phone callmanager <ip>';
        }
        phone.phone = {...(phone.phone || {}), callManager: tokens[2]};
        return `Call manager set to ${tokens[2]}.`;
    }
    const nic = phone.getInterface('FastEthernet0');
    const status = phoneStatus(sim, phone);
    return [
        `Phone ${phone.hostname}`,
        `  MAC address:   ${nic.mac}`,
        `  IP address:    ${nic.ip ? `${nic.ip}/${nic.prefix}` : 'none'}`,
        `  Call manager:  ${phone.phone?.callManager || 'none'}`,
        `  Status:        ${status.registered ? `registered, extension ${status.number} (ephone ${status.ephoneId})`
            : `not registered. ${status.reason}`}`,
    ].join('\n');
}

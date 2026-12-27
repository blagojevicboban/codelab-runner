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
 * Wireless LAN controller and lightweight access points.
 *
 * A lightweight access point (`wireless.controller` holds the controller address) has no network of its own: it joins
 * the controller when the two are connected by a wired path, and then radiates the WLANs the controller defines.
 * Traffic of its clients is switched locally on the access point port (FlexConnect style) in the VLAN of the WLAN.
 *
 * @module     filter_netlab/engine/protocols/wlc-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

const SECURITY = ['open', 'wep', 'wpa2'];

/**
 * The first usable address of a controller.
 *
 * @param {object} wlc
 * @returns {string|null}
 */
export function wlcIp(wlc) {
    const nic = wlc.getInterface('FastEthernet0');
    return nic && nic.ip ? nic.ip : null;
}

/**
 * WLANs of a controller, by id.
 *
 * @param {object} wlc
 * @returns {Array<{id: number, ssid: string, security: string, passphrase: string, vlan: number, enabled: boolean}>}
 */
export function wlansOf(wlc) {
    return Object.values(wlc.wlans || {}).sort((a, b) => a.id - b.id);
}

/**
 * Devices reachable from a device over wired links that are up.
 *
 * @param {object} sim
 * @param {object} start
 * @returns {Set<string>} Device ids.
 */
function wiredComponent(sim, start) {
    const seen = new Set([start.id]);
    const queue = [start];
    while (queue.length) {
        const dev = queue.shift();
        for (const link of sim.links.values()) {
            if (link.cable === 'wireless' || (link.a.deviceId !== dev.id && link.b.deviceId !== dev.id)) {
                continue;
            }
            const other = link.a.deviceId === dev.id ? link.b : link.a;
            const peer = sim.getDevice(other.deviceId);
            const near = link.a.deviceId === dev.id ? link.a : link.b;
            const ends = [dev.getInterface(near.iface), peer && peer.getInterface(other.iface)];
            const up = peer && ends[0] && ends[1] && sim.isLinkUp(dev, ends[0]) && sim.isLinkUp(peer, ends[1]);
            if (up && peer.poweredOn && !seen.has(peer.id)) {
                seen.add(peer.id);
                queue.push(peer);
            }
        }
    }
    return seen;
}

/**
 * The controller a lightweight access point has joined, or null.
 *
 * @param {object} sim
 * @param {object} ap
 * @returns {object|null}
 */
export function controllerOf(sim, ap) {
    const address = ap.wireless?.controller;
    if (!address || !ap.poweredOn) {
        return null;
    }
    const wlc = Array.from(sim.devices.values()).find((d) => d.type === 'wlc' && d.poweredOn && wlcIp(d) === address);
    return wlc && wiredComponent(sim, ap).has(wlc.id) ? wlc : null;
}

/**
 * Radio settings of a WLAN, the way an access point holds them.
 *
 * @param {object} wlan
 * @returns {{ssid: string, security: string, passphrase: string}}
 */
export function wlanRadio(wlan) {
    return {ssid: wlan.ssid, security: wlan.security, passphrase: wlan.passphrase || ''};
}

/**
 * Commands of a wireless LAN controller.
 *
 * @param {object} sim
 * @param {object} wlc
 * @param {Array<string>} tokens
 * @returns {string|null} Output, or null when the line is not a controller command.
 */
export function wlcCommand(sim, wlc, tokens) {
    const cmd = tokens[0].toLowerCase();
    if (cmd === 'show') {
        return showCommand(sim, wlc, tokens.slice(1).map((t) => t.toLowerCase()));
    }
    if (cmd !== 'config') {
        return null;
    }
    const args = tokens.slice(1);
    if (args[0]?.toLowerCase() !== 'wlan') {
        return 'Usage: config wlan create|delete|enable|disable|security|vlan ...';
    }
    return configWlan(wlc, args.slice(1));
}

/**
 * `config wlan ...`
 *
 * @param {object} wlc
 * @param {Array<string>} args
 * @returns {string}
 */
function configWlan(wlc, args) {
    const sub = (args[0] || '').toLowerCase();
    const id = Number(args[1]);
    wlc.wlans = wlc.wlans || {};
    if (!['create', 'delete', 'enable', 'disable', 'security', 'vlan'].includes(sub)) {
        return 'Usage: config wlan create <id> <ssid> | delete <id> | enable|disable <id> | security <id> open|wep|wpa2 [key]'
            + ' | vlan <id> <vlan>';
    }
    if (!Number.isInteger(id) || id < 1 || id > 512) {
        return 'WLAN id must be 1-512.';
    }
    if (sub === 'create') {
        if (!args[2]) {
            return 'Usage: config wlan create <id> <ssid>';
        }
        wlc.wlans[id] = {id, ssid: args.slice(2).join(' '), security: 'open', passphrase: '', vlan: 1, enabled: false};
        return `WLAN ${id} created (disabled).`;
    }
    const wlan = wlc.wlans[id];
    if (!wlan) {
        return `WLAN ${id} does not exist.`;
    }
    return changeWlan(wlc, wlan, sub, args);
}

/**
 * Change of an existing WLAN.
 *
 * @param {object} wlc
 * @param {object} wlan
 * @param {string} sub
 * @param {Array<string>} args
 * @returns {string}
 */
function changeWlan(wlc, wlan, sub, args) {
    if (sub === 'delete') {
        delete wlc.wlans[wlan.id];
        return `WLAN ${wlan.id} deleted.`;
    }
    if (sub === 'enable' || sub === 'disable') {
        wlan.enabled = sub === 'enable';
        return `WLAN ${wlan.id} ${wlan.enabled ? 'enabled' : 'disabled'}.`;
    }
    if (sub === 'vlan') {
        const vlan = Number(args[2]);
        if (!Number.isInteger(vlan) || vlan < 1 || vlan > 4094) {
            return 'VLAN must be 1-4094.';
        }
        wlan.vlan = vlan;
        return `WLAN ${wlan.id} uses VLAN ${vlan}.`;
    }
    const kind = (args[2] || '').toLowerCase();
    if (!SECURITY.includes(kind) || (kind !== 'open' && !args[3])) {
        return 'Usage: config wlan security <id> open | wep <key> | wpa2 <key>';
    }
    wlan.security = kind;
    wlan.passphrase = kind === 'open' ? '' : args[3];
    return `WLAN ${wlan.id} security is ${kind}.`;
}

/**
 * `show wlan summary`, `show ap summary` and `show client summary`.
 *
 * @param {object} sim
 * @param {object} wlc
 * @param {Array<string>} args
 * @returns {string|null}
 */
function showCommand(sim, wlc, args) {
    const topic = `${args[0] || ''} ${args[1] || ''}`.trim();
    if (topic === 'wlan summary') {
        const rows = wlansOf(wlc).map((w) => [String(w.id).padEnd(5), w.ssid.padEnd(20), w.security.padEnd(9),
            String(w.vlan).padEnd(6), w.enabled ? 'Enabled' : 'Disabled'].join(''));
        const rule = '---- ------------------- -------- ----- --------';
        return ['ID   SSID                Security VLAN  Status', rule, ...rows].join('\n');
    }
    if (topic === 'ap summary') {
        const aps = Array.from(sim.devices.values()).filter((d) => d.type === 'ap' && controllerOf(sim, d) === wlc);
        const rows = aps.map((a) => `${a.hostname.padEnd(16)}${'joined'.padEnd(10)}${a.wireless.ssid || '-'}`);
        return [`Number of APs: ${aps.length}`, 'AP name         State     SSID', ...rows].join('\n');
    }
    if (topic === 'client summary') {
        const clients = Array.from(sim.devices.values()).filter((d) => d.wireless?.associatedAp && d.type !== 'ap'
            && controllerOf(sim, sim.getDevice(d.wireless.associatedAp)) === wlc);
        const rows = clients.map((c) => `${c.hostname.padEnd(16)}${c.getInterface('Wireless0').mac}  ${c.wireless.ssid}`);
        return [`Number of clients: ${clients.length}`, ...rows].join('\n');
    }
    return null;
}

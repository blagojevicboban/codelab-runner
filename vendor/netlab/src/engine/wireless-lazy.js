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
 * Wireless associations, rebuilt on every convergence.
 *
 * An access point is an `ap` (default), a `repeater` that links to an `ap` and takes clients itself, a `client` that
 * links its wired network to an `ap`, or one side of a point to point `bridge`.
 *
 * @module     filter_netlab/engine/wireless-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

import {accepts} from './protocols/security-lazy.js';
import {controllerOf, wlanRadio, wlansOf} from './protocols/wlc-lazy.js';

export const AP_MODES = ['ap', 'repeater', 'client', 'bridge'];

/**
 * Mode of an access point.
 *
 * @param {object} ap
 * @returns {string}
 */
function modeOf(ap) {
    return ap.wireless.mode || 'ap';
}

/**
 * A lightweight access point radiates the WLAN of the controller that its client asks for.
 *
 * @param {object} ap
 * @param {object} dev
 */
function tune(ap, dev) {
    const wlan = ap.lwap?.wlans.find((w) => w.ssid === dev.wireless?.ssid);
    if (wlan) {
        Object.assign(ap.wireless, wlanRadio(wlan));
        ap.lwap.current = wlan;
    }
}

/**
 * Let lightweight access points take their WLANs from the controller they have joined.
 *
 * @param {object} sim
 * @param {Array<object>} devices
 */
function joinControllers(sim, devices) {
    devices.filter((d) => d.type === 'ap' && d.wireless?.controller).forEach((ap) => {
        const wlc = controllerOf(sim, ap);
        const wlans = wlc ? wlansOf(wlc).filter((w) => w.enabled) : [];
        ap.lwap = wlans.length ? {wlc: wlc.id, wlans, current: wlans[0]} : null;
        Object.assign(ap.wireless, wlans.length ? wlanRadio(wlans[0]) : {ssid: '', security: 'open', passphrase: ''});
    });
}

/**
 * Of the access points that let a device in, the nearest one.
 *
 * @param {Array<object>} points
 * @param {object} dev
 * @returns {object|null}
 */
function nearest(points, dev) {
    points.forEach((p) => tune(p, dev));
    const radio = dev.getInterface('Wireless0');
    const distance = (p) => Math.hypot(p.x - dev.x, p.y - dev.y);
    return points.filter((p) => p !== dev && accepts(p, dev, radio.mac)).sort((a, b) => distance(a) - distance(b))[0] || null;
}

/**
 * Link the radio of a device to an access point, through a port made for it.
 *
 * @param {object} sim
 * @param {object} dev
 * @param {object} ap
 */
function associate(sim, dev, ap) {
    const radio = dev.getInterface('Wireless0');
    const portName = `Wireless0/${dev.id}`;
    if (!ap.getInterface(portName)) {
        const base = ap.getInterface('Wireless0');
        ap.interfaces.set(portName, {
            name: portName,
            mac: base?.mac || '02:00:5e:ff:00:01',
            speed: 54,
            duplex: 'half',
            media: 'wireless',
            adminUp: true,
            linkId: null,
            mode: 'access',
            accessVlan: base?.accessVlan ?? 1,
            stpState: 'forwarding',
            toJSON: () => ({name: portName}),
        });
    }
    ap.getInterface(portName).linkId = null;
    radio.linkId = null;
    sim.connect(dev.id, radio.name, ap.id, portName, 'wireless', {id: `W-${dev.id}-${ap.id}`});
    dev.wireless.associatedAp = ap.id;
}

/**
 * Whether a device has a radio that can look for a network.
 *
 * @param {object} dev
 * @returns {boolean}
 */
function listening(dev) {
    return Boolean(dev.poweredOn && dev.wireless?.ssid && dev.getInterface('Wireless0')?.adminUp);
}

/**
 * Rebuild all wireless links: first between access points, then of the clients.
 *
 * @param {object} sim
 */
export function convergeWireless(sim) {
    Array.from(sim.links.values()).filter((l) => l.cable === 'wireless').forEach((l) => sim.disconnect(l.id));
    const devices = Array.from(sim.devices.values());
    devices.forEach((dev) => {
        if (dev.wireless) {
            dev.wireless.associatedAp = null;
        }
    });
    joinControllers(sim, devices);
    const points = devices.filter((d) => d.type === 'ap' && d.poweredOn && d.wireless?.ssid);
    const roots = points.filter((p) => modeOf(p) === 'ap');
    points.filter((p) => ['repeater', 'client'].includes(modeOf(p)) && listening(p)).forEach((slave) => {
        const root = nearest(roots, slave);
        if (root) {
            associate(sim, slave, root);
        }
    });
    const bridges = points.filter((p) => modeOf(p) === 'bridge' && listening(p));
    bridges.slice(1).forEach((other) => {
        if (nearest([bridges[0]], other)) {
            associate(sim, other, bridges[0]);
            bridges[0].wireless.associatedAp = other.id;
        }
    });
    const serving = [...roots, ...points.filter((p) => modeOf(p) === 'repeater' && p.wireless.associatedAp)];
    devices.filter((d) => d.isHost() && listening(d)).forEach((dev) => {
        const ap = nearest(serving, dev);
        if (ap) {
            associate(sim, dev, ap);
            if (ap.lwap) {
                ap.getInterface(`Wireless0/${dev.id}`).accessVlan = ap.lwap.current.vlan;
            }
        }
    });
}

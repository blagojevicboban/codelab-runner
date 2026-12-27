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
 * First Hop Redundancy Protocol (HSRP) Active/Standby election engine.
 *
 * Elects an Active router per (group, virtualIp) based on highest priority
 * (tie-break: highest interface IP) and assigns virtual MAC `00:00:0c:07:ac:XX`.
 *
 * @module     filter_netlab/engine/protocols/hsrp-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/* eslint-disable no-bitwise, no-nested-ternary */
import {parseIPv4} from '../ip-lazy.js';

/**
 * Compute deterministic HSRP virtual MAC for a group number (0..255).
 *
 * @param {number} group
 * @returns {string}
 */
export function hsrpVirtualMac(group) {
    const hex = (Number(group) & 0xff).toString(16).padStart(2, '0');
    return `00:00:0c:07:ac:${hex}`;
}

/**
 * Converge HSRP across all powered-on routers in the simulator.
 *
 * @param {object} sim NetworkSimulator instance
 * @returns {Array<object>} Elected group states
 */
export function convergeHsrp(sim) {
    /** @type {Map<string, Array<{dev: object, iface: object, cfg: object}>>} */
    const groups = new Map();

    for (const dev of sim.devices.values()) {
        for (const iface of dev.interfaces.values()) {
            if (!iface.hsrp || !iface.hsrp.virtualIp) {
                continue;
            }
            iface.hsrp.state = 'Init';
            iface.hsrp.virtualMac = hsrpVirtualMac(iface.hsrp.group ?? 1);
            if (!dev.poweredOn || !sim.isLinkUp(dev, iface)) {
                continue;
            }
            const key = `${iface.hsrp.group ?? 1}:${iface.hsrp.virtualIp}`;
            if (!groups.has(key)) {
                groups.set(key, []);
            }
            groups.get(key).push({dev, iface, cfg: iface.hsrp});
        }
    }

    const summary = [];
    for (const members of groups.values()) {
        // Sort by priority descending, then interface IP descending.
        members.sort((a, b) => {
            const pDiff = (b.cfg.priority ?? 100) - (a.cfg.priority ?? 100);
            if (pDiff !== 0) {
                return pDiff;
            }
            return (parseIPv4(b.iface.ip || '0.0.0.0') ?? 0) - (parseIPv4(a.iface.ip || '0.0.0.0') ?? 0);
        });

        members.forEach((m, idx) => {
            m.cfg.state = idx === 0 ? 'Active' : (idx === 1 ? 'Standby' : 'Listen');
            summary.push({
                deviceId: m.dev.id,
                iface: m.iface.name,
                group: m.cfg.group ?? 1,
                virtualIp: m.cfg.virtualIp,
                virtualMac: m.cfg.virtualMac,
                priority: m.cfg.priority ?? 100,
                state: m.cfg.state,
            });
        });
    }

    return summary;
}

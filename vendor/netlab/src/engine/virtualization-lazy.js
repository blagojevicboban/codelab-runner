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
 * Virtual machines and containers on a hypervisor, with the network modes of VirtualBox.
 *
 * A hypervisor is a layer 3 switch inside one computer: its physical port and the bridged guests share VLAN 1, the
 * host-only adapter is VLAN 2, the NAT network VLAN 3 and every internal network gets its own VLAN. The virtual cables
 * are rebuilt on every convergence, like wireless associations, and are not saved.
 *
 * @module     filter_netlab/engine/virtualization-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

export const VM_MODES = ['nat', 'bridged', 'hostonly', 'internal'];

export const VM_KINDS = ['vm', 'container'];

export const GUEST_PORTS = 8;

const BRIDGED_VLAN = 1;
const HOSTONLY_VLAN = 2;
const NAT_VLAN = 3;
const INTERNAL_VLAN = 100;

/**
 * Ports of a hypervisor: the physical adapter, the ports of the guests and the three adapters of the host.
 *
 * @returns {Array<object>}
 */
export function hypervisorPorts() {
    return [
        {name: 'GigabitEthernet0/1', speed: 1000, media: 'copper', mode: 'access'},
        ...Array.from({length: GUEST_PORTS}, (_, i) => ({name: `Virtual0/${i + 1}`, speed: 1000, media: 'copper',
            mode: 'access'})),
        {name: 'Vlan1'},
        {name: 'Vlan2', ip: '192.168.56.1', mask: '255.255.255.0'},
        {name: 'Vlan3', ip: '10.0.2.2', mask: '255.255.255.0'},
    ];
}

/**
 * The guests of a hypervisor.
 *
 * @param {object} sim
 * @param {object} host
 * @returns {Array<object>}
 */
export function guestsOf(sim, host) {
    return Array.from(sim.devices.values()).filter((d) => d.vm?.host === host.id);
}

/**
 * Parse port forwarding rules written as "hostPort:guestPort", one per word.
 *
 * @param {string} text
 * @returns {Array<{hostPort: number, port: number}>} rules; throws an Error holding the first word that does not fit
 */
export function parseForwards(text) {
    return String(text || '').split(/[\s,]+/).filter(Boolean).map((word) => {
        const match = word.match(/^(\d{1,5}):(\d{1,5})$/);
        const hostPort = Number(match?.[1]);
        const port = Number(match?.[2]);
        if (!match || hostPort < 1 || hostPort > 65535 || port < 1 || port > 65535) {
            throw new Error(word);
        }
        return {hostPort, port};
    });
}

/**
 * Text of port forwarding rules.
 *
 * @param {Array<{hostPort: number, port: number}>} forwards
 * @returns {string}
 */
export function formatForwards(forwards) {
    return (forwards || []).map((f) => `${f.hostPort}:${f.port}`).join(' ');
}

/**
 * VLAN of a guest.
 *
 * @param {object} vm settings of the guest
 * @param {string[]} internal names of the internal networks of the host
 * @returns {number}
 */
function vlanOfGuest(vm, internal) {
    if (vm.mode === 'bridged') {
        return BRIDGED_VLAN;
    }
    if (vm.mode === 'hostonly') {
        return HOSTONLY_VLAN;
    }
    if (vm.mode === 'internal') {
        return INTERNAL_VLAN + internal.indexOf(vm.network || 'intnet');
    }
    return NAT_VLAN;
}

/**
 * Set the NAT of a host: guests of the NAT network leave with the address of the host, and forwarded ports of the host
 * lead to them.
 *
 * @param {object} host
 * @param {Array<object>} guests
 */
function configureNat(host, guests) {
    const kept = (list) => (list || []).filter((r) => !r.auto);
    const hostIp = host.getInterface('Vlan1')?.ip;
    const forwards = [];
    guests.filter((g) => g.vm.mode === 'nat').forEach((guest) => {
        const address = Array.from(guest.interfaces.values()).find((i) => i.ip)?.ip;
        if (address && hostIp) {
            (guest.vm.forwards || []).forEach((f) => forwards.push({insideLocal: address, insideGlobal: hostIp,
                insidePort: f.port, outsidePort: f.hostPort, auto: true}));
        }
    });
    host.nat = {
        staticRules: [...kept(host.nat?.staticRules), ...forwards],
        overloadRules: [...kept(host.nat?.overloadRules), {aclId: 'guests', 'interface': 'Vlan1', overload: true, auto: true}],
    };
    host.getInterface('Vlan3').natDirection = 'inside';
    host.getInterface('Vlan1').natDirection = 'outside';
}

/**
 * Connect the guests of one hypervisor to its virtual switch.
 *
 * @param {object} sim
 * @param {object} host
 */
function connectGuests(sim, host) {
    const guests = guestsOf(sim, host);
    const internal = [...new Set(guests.filter((g) => g.vm.mode === 'internal').map((g) => g.vm.network || 'intnet'))].sort();
    let port = 0;
    guests.forEach((guest) => {
        const nic = guest.getInterface('FastEthernet0');
        if (!nic || nic.linkId || port >= GUEST_PORTS) {
            return;
        }
        port++;
        const virtual = host.getInterface(`Virtual0/${port}`);
        virtual.accessVlan = vlanOfGuest(guest.vm, internal);
        sim.connect(guest.id, nic.name, host.id, virtual.name, 'virtual', {id: `V-${guest.id}`});
    });
    configureNat(host, guests);
}

/**
 * Rebuild the virtual cables of the whole topology.
 *
 * @param {object} sim
 */
export function convergeVirtualization(sim) {
    Array.from(sim.links.values()).filter((l) => l.cable === 'virtual').forEach((l) => sim.disconnect(l.id));
    Array.from(sim.devices.values()).filter((d) => d.type === 'hypervisor').forEach((host) => connectGuests(sim, host));
}

/**
 * Why a hypervisor does not route a packet between two of its networks. Only the NAT network reaches the outside, and
 * from outside only through address translation.
 *
 * @param {object} dev
 * @param {object} inIface
 * @param {object} outIface
 * @param {boolean} translated whether the destination was translated back
 * @returns {string|null}
 */
export function isolationReason(dev, inIface, outIface, translated) {
    if (dev.type !== 'hypervisor' || inIface === outIface) {
        return null;
    }
    const from = inIface.sviVlan;
    const to = outIface?.sviVlan;
    if ((from === NAT_VLAN && to === BRIDGED_VLAN) || (from === BRIDGED_VLAN && to === NAT_VLAN && translated)) {
        return null;
    }
    return 'The virtual networks of a hypervisor are isolated: only the NAT network is routed outside';
}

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
 * Cable making (RJ45 wire order, T568A and T568B), cable tester and cable categories with a length limit.
 *
 * A link may carry `wiring: {a: [8 wires], b: [8 wires], shorts: [[pin, pin]]}` and `media: {category, length}`.
 * Links without them behave as before.
 *
 * @module     filter_netlab/engine/cabling-lazy
 * @copyright  2026 Boban Blagojevic
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/** Wire colours: the "w" in front means white with a stripe of that colour. */
export const WIRES = ['wo', 'o', 'wg', 'g', 'wb', 'b', 'wbr', 'br'];

export const STANDARDS = {
    T568A: ['wg', 'g', 'wo', 'b', 'wb', 'o', 'wbr', 'br'],
    T568B: ['wo', 'o', 'wg', 'b', 'wb', 'g', 'wbr', 'br'],
};

/** Longest segment in metres and highest speed in Mbit/s of each cable category. */
export const CATEGORIES = {
    cat5e: {maxLength: 100, speed: 1000, fiber: false, shielded: false},
    cat6: {maxLength: 100, speed: 1000, fiber: false, shielded: false},
    stp: {maxLength: 100, speed: 1000, fiber: false, shielded: true},
    coax: {maxLength: 185, speed: 10, fiber: false, shielded: true},
    'fiber_mm': {maxLength: 550, speed: 10000, fiber: true, shielded: true},
    'fiber_sm': {maxLength: 10000, speed: 10000, fiber: true, shielded: true},
};

const PAIR_PINS = [[0, 1], [2, 5], [3, 4], [6, 7]];

/**
 * The twisted pair a wire belongs to.
 *
 * @param {string} wire
 * @returns {string}
 */
const pairOf = (wire) => wire.replace(/^w/, '');

/**
 * Wires of one plug, always eight entries; unknown or missing wires are empty.
 *
 * @param {Array<string>} plug
 * @returns {Array<string>}
 */
function plugWires(plug) {
    return [0, 1, 2, 3, 4, 5, 6, 7].map((i) => (WIRES.includes(plug?.[i]) ? plug[i] : ''));
}

/**
 * The standard a plug follows.
 *
 * @param {Array<string>} plug
 * @returns {string|null} 'T568A', 'T568B' or null
 */
export function plugStandard(plug) {
    const wires = plugWires(plug).join(',');
    return Object.keys(STANDARDS).find((name) => STANDARDS[name].join(',') === wires) || null;
}

/**
 * State of each pin of end A as a cable tester sees it.
 *
 * @param {object} wiring
 * @returns {Array<{pin: number, to: number|null, state: string}>} state 'ok', 'open', 'short' or 'swapped'
 */
function testPins(wiring) {
    const a = plugWires(wiring.a);
    const b = plugWires(wiring.b);
    const shorted = new Set((wiring.shorts || []).flat().map(Number));
    return a.map((wire, i) => {
        const far = wire && a.indexOf(wire) === i && a.lastIndexOf(wire) === i ? b.indexOf(wire) : -1;
        if (shorted.has(i + 1)) {
            return {pin: i + 1, to: far < 0 ? null : far + 1, state: 'short'};
        }
        if (far < 0 || b.lastIndexOf(wire) !== far) {
            return {pin: i + 1, to: null, state: 'open'};
        }
        return {pin: i + 1, to: far + 1, state: far === i ? 'ok' : 'swapped'};
    });
}

/**
 * Test a cable.
 *
 * @param {object} wiring
 * @returns {{type: string, pins: Array<object>, splitPair: boolean, standards: Array<string|null>}}
 *     type 'straight', 'crossover' or 'faulty'
 */
export function testCable(wiring) {
    const pins = testPins(wiring || {});
    const a = plugWires(wiring?.a);
    const b = plugWires(wiring?.b);
    const splitPair = [a, b].some((plug) => PAIR_PINS.some(
        ([x, y]) => plug[x] && plug[y] && pairOf(plug[x]) !== pairOf(plug[y])
    ));
    const map = pins.map((p) => (p.state === 'short' ? 0 : p.to || 0)).join('');
    let type = 'faulty';
    if (!splitPair && map === '12345678') {
        type = 'straight';
    } else if (!splitPair && (map === '36145278' || map === '36178245' || map === '36187245')) {
        type = 'crossover';
    }
    return {
        type,
        pins: pins.map((p) => (type === 'crossover' && p.state === 'swapped' ? {...p, state: 'ok'} : p)),
        splitPair,
        standards: [plugStandard(a), plugStandard(b)],
    };
}

/**
 * Why a link cannot carry traffic, or null.
 *
 * @param {object} link
 * @returns {string|null}
 */
export function linkFault(link) {
    if (link.wiring && testCable(link.wiring).type === 'faulty') {
        return 'Faulty cable wiring';
    }
    const category = CATEGORIES[link.media?.category];
    if (category && Number(link.media.length) > category.maxLength) {
        return `Cable is longer than ${category.maxLength} m`;
    }
    return null;
}

/**
 * The cable type a link behaves as: the result of its wiring, otherwise the type it was drawn with.
 *
 * @param {object} link
 * @returns {string}
 */
export function effectiveCable(link) {
    if (link.media && CATEGORIES[link.media.category]?.fiber) {
        return 'fiber';
    }
    return link.wiring ? testCable(link.wiring).type : link.cable;
}

/**
 * The link between two devices.
 *
 * @param {object} sim
 * @param {string} from
 * @param {string} to
 * @returns {object|null}
 */
export function findLink(sim, from, to) {
    return Array.from(sim.links.values()).find((l) => (l.a.deviceId === from && l.b.deviceId === to)
        || (l.a.deviceId === to && l.b.deviceId === from)) || null;
}

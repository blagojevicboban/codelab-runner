// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied
// warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU General Public License for more details.

/**
 * What the tests of codelab-web.cjs and codelab-http.cjs share: expect(value) and the messages of failures.
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
'use strict';

/**
 * A value in a message: strings quoted, the rest as JSON, short.
 *
 * @param {*} value
 * @returns {string}
 */
const show = (value) => {
    let text;
    if (value === undefined) {
        text = 'undefined';
    } else if (value && typeof value === 'object' && value.nodeType === 1) {
        text = `<${value.tagName.toLowerCase()}${value.id ? '#' + value.id : ''}>`;
    } else {
        try {
            text = JSON.stringify(value);
        } catch (e) {
            text = String(value);
        }
        text = text === undefined ? String(value) : text;
    }
    return text.length > 120 ? text.slice(0, 117) + '...' : text;
};

/**
 * The file and line of an error, from its stack: "app.js, line 4" (empty when it is not in a file of the page).
 *
 * @param {Error} error
 * @returns {string}
 */
const place = (error) => {
    const m = /\b(index\.html|[\w.-]+\.(?:[cm]?js|m?ts)):(\d+)(?::\d+)?\)?\s*$/m.exec(String(error && error.stack || ''));
    return m ? `${m[1]}, line ${m[2]}` : '';
};

/**
 * The message of an error of the answer.
 *
 * @param {Error} error
 * @returns {string}
 */
const errorText = (error) => {
    const where = place(error);
    const what = error && error.name ? `${error.name}: ${error.message}` : String(error);
    return where ? `${where}: ${what}` : what;
};

/**
 * The matchers of expect(value), and expect(value).not.
 *
 * @param {*} value
 * @param {boolean} negate
 * @returns {Object}
 */
const matchers = (value, negate) => {
    const check = (ok, text) => {
        if (ok === negate) {
            throw new AssertionFailed(`expected ${show(value)} ${negate ? 'not ' : ''}${text}`);
        }
    };
    const classes = () => (value && value.classList ? [...value.classList] : []);
    return {
        toBe: (expected) => check(Object.is(value, expected), `to be ${show(expected)}`),
        toEqual: (expected) => check(JSON.stringify(value) === JSON.stringify(expected), `to equal ${show(expected)}`),
        toContain: (part) => check(value != null && typeof value.includes === 'function' && value.includes(part),
            `to contain ${show(part)}`),
        toMatch: (pattern) => check(typeof value === 'string' && (pattern instanceof RegExp ? pattern.test(value)
            : value.includes(String(pattern))), `to match ${String(pattern)}`),
        toBeTruthy: () => check(!!value, 'to be truthy'),
        toBeFalsy: () => check(!value, 'to be falsy'),
        toBeNull: () => check(value === null, 'to be null'),
        toBeDefined: () => check(value !== undefined, 'to be defined'),
        toHaveLength: (n) => check(value != null && value.length === n, `to have length ${n}`),
        toBeGreaterThan: (n) => check(Number(value) > n, `to be greater than ${n}`),
        toBeLessThan: (n) => check(Number(value) < n, `to be less than ${n}`),
        toHaveClass: (name) => check(classes().includes(name), `to have the class ${show(name)}`),
        toHaveAttribute: (name, expected) => check(!!value && typeof value.hasAttribute === 'function'
            && value.hasAttribute(name) && (expected === undefined || value.getAttribute(name) === String(expected)),
        `to have the attribute ${name}${expected === undefined ? '' : '=' + show(String(expected))}`),
    };
};

/** A failed assertion (its message is the whole result). */
class AssertionFailed extends Error {
}

module.exports = {AssertionFailed, errorText, matchers, place, show};

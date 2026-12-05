// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied
// warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU General Public License for more details.

/**
 * Grading of HTML/CSS/JS answers (lang web): the student's page in jsdom, and one assertion of the teacher run on it.
 * The program of a test (made by qtype_codelab) is
 *
 *     require('codelab-web.cjs').test(<the HTML of the answer as a JSON string>, async ({$, click, expect}) => {
 *         expect($('h1').textContent).toBe('Zdravo');
 *     });
 *
 * and it prints PASS, or FAIL: <message> on the standard error with exit code 1 (as a failed unit test). The CSS and
 * JS files of the question are in the working folder: a
 * <link rel="stylesheet" href="style.css"> or <script src="app.js"> takes them, the ones not named are added at the end
 * (as in the Web Lab of tiny_codelab). Nothing is loaded from the network. Scripts run in the order of the page; an
 * error of a script or of an event handler fails the test with its file and line (app.js, line 4). jsdom has no layout:
 * sizes, positions and media queries cannot be tested, the cascade (style()) can.
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
'use strict';

const fs = require('node:fs');
const vm = require('node:vm');
const {JSDOM, VirtualConsole} = require('jsdom');
const {AssertionFailed, errorText, matchers, place, show} = require('./codelab-expect.cjs');

/** Longest time of one test (milliseconds): the assertion and what it waits for. */
const TEST_TIME = 5000;

/**
 * The CSS and JS files of the working folder.
 *
 * @returns {Map<string, string>} name => text
 */
const pageFiles = () => {
    const files = new Map();
    for (const name of fs.readdirSync('.')) {
        if (/\.(css|js|mjs)$/i.test(name) && fs.statSync(name).isFile()) {
            files.set(name, fs.readFileSync(name, 'utf8'));
        }
    }
    return files;
};

/**
 * Load the page: the CSS of the folder into style elements, then the scripts in their order.
 *
 * @param {string} html
 * @returns {{dom: JSDOM, errors: string[]}}
 */
const loadPage = (html) => {
    const errors = [];
    const virtualConsole = new VirtualConsole();
    // The page's own console.log does not go to the output (it is PASS or FAIL); its errors are kept.
    virtualConsole.on('jsdomError', (error) => {
        if (!/^Not implemented/.test(String(error && error.message))) {
            errors.push(errorText(error.cause || error.detail || error));
        }
    });
    const dom = new JSDOM(html, {runScripts: 'outside-only', includeNodeLocations: true, pretendToBeVisual: true,
        url: 'http://localhost/index.html', virtualConsole});
    const {document} = dom.window;
    const files = pageFiles();
    const used = new Set();
    for (const link of [...document.querySelectorAll('link[rel~="stylesheet"][href]')]) {
        const name = link.getAttribute('href').replace(/^\.\//, '');
        if (files.has(name)) {
            const style = document.createElement('style');
            style.textContent = files.get(name);
            link.replaceWith(style);
            used.add(name);
        }
    }
    for (const [name, text] of files) {
        if (/\.css$/i.test(name) && !used.has(name)) {
            const style = document.createElement('style');
            style.textContent = text;
            document.head.append(style);
        }
    }
    const context = dom.getInternalVMContext();
    // No network in the tests: fetch is refused like an offline browser does, so a page that handles it goes on.
    vm.runInContext('window.fetch = () => Promise.reject(new TypeError("Failed to fetch: there is no network in the tests"));',
        context);
    const run = (code, options) => {
        try {
            vm.runInContext(code, context, options);
        } catch (error) {
            errors.push(errorText(error));
        }
    };
    for (const script of [...document.querySelectorAll('script')]) {
        const type = (script.getAttribute('type') || '').toLowerCase();
        if (type && !/javascript|^module$/.test(type)) {
            continue;
        }
        if (script.hasAttribute('src')) {
            const name = script.getAttribute('src').replace(/^\.\//, '');
            if (files.has(name)) {
                used.add(name);
                run(files.get(name), {filename: name});
            }
        } else {
            const at = dom.nodeLocation(script);
            run(script.textContent, {filename: 'index.html', lineOffset: at ? at.startTag.endLine - 1 : 0,
                columnOffset: at ? at.startTag.endCol - 1 : 0});
        }
    }
    for (const [name, text] of files) {
        if (/\.(js|mjs)$/i.test(name) && !used.has(name)) {
            run(text, {filename: name});
        }
    }
    return {dom, errors};
};

/**
 * The helpers of an assertion.
 *
 * @param {Window} window
 * @returns {Object}
 */
const helpers = (window) => {
    const {document} = window;
    const must = (selector) => {
        const element = typeof selector === 'string' ? document.querySelector(selector) : selector;
        if (!element) {
            throw new AssertionFailed(`there is no element ${selector}`);
        }
        return element;
    };
    return {
        window,
        document,
        $: (selector) => document.querySelector(selector),
        $$: (selector) => [...document.querySelectorAll(selector)],
        text: (selector) => must(selector).textContent.trim(),
        style: (selector) => window.getComputedStyle(must(selector)),
        click: (selector) => {
            must(selector).click();
        },
        type: (selector, value) => {
            const element = must(selector);
            element.focus?.();
            element.value = String(value);
            element.dispatchEvent(new window.Event('input', {bubbles: true}));
            element.dispatchEvent(new window.Event('change', {bubbles: true}));
        },
        submit: (selector) => {
            const element = must(selector);
            const form = element.tagName === 'FORM' ? element : element.closest('form');
            if (!form) {
                throw new AssertionFailed(`${selector} is not in a form`);
            }
            form.dispatchEvent(new window.Event('submit', {bubbles: true, cancelable: true}));
        },
        wait: (ms = 0) => new Promise((resolve) => setTimeout(resolve, Math.min(Math.max(0, ms), TEST_TIME))),
        expect: (value) => ({...matchers(value, false), not: matchers(value, true)}),
    };
};

/**
 * Run one test: load the page, run the assertion, print PASS or FAIL: <message>, and end the process.
 *
 * @param {string} html the answer (index.html)
 * @param {function(Object): (void|Promise<void>)} assertion
 */
const test = async(html, assertion) => {
    let result;
    let dom = null;
    try {
        const page = loadPage(String(html));
        dom = page.dom;
        const {window} = dom;
        if (window.document.readyState !== 'complete') {
            await new Promise((resolve) => {
                window.addEventListener('load', resolve);
                setTimeout(resolve, 2000);
            });
        }
        if (page.errors.length) {
            throw new AssertionFailed(page.errors[0]);
        }
        let timer = null;
        await Promise.race([
            Promise.resolve().then(() => assertion(helpers(window))),
            new Promise((resolve, reject) => {
                timer = setTimeout(() => reject(new AssertionFailed(`the test took more than ${TEST_TIME / 1000} s`)),
                    TEST_TIME);
            }),
        ]).finally(() => clearTimeout(timer));
        // An error of an event handler the test set off (a click).
        if (page.errors.length) {
            throw new AssertionFailed(page.errors[0]);
        }
        result = 'PASS';
    } catch (error) {
        result = 'FAIL: ' + (error instanceof AssertionFailed ? error.message : errorText(error));
    }
    // As a unit test of qtype_codelab: PASS on the standard output, a failure on the standard error with exit code 1.
    const passed = result === 'PASS';
    (passed ? process.stdout : process.stderr).write(result + '\n', () => {
        try {
            dom?.window.close();
        } finally {
            process.exit(passed ? 0 : 1);
        }
    });
};

module.exports = {test, place, show};

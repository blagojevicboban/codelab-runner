// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * Server-side headless browser verification for qtype_weblab (POST /weblab/probe).
 *
 * Runs student HTML, CSS and JavaScript inside an offline, CSP-locked Playwright Chromium context at the requested
 * viewport widths and measures browser checks (css_computed, css_computed_count, js_function, js_interaction) so that
 * exams can be server-verified without trusting client-submitted observations.
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);

export const WIDTHS = {desktop: 1200, tablet: 768, mobile: 375};

export const WEBLAB_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; " +
    "img-src data: blob:; media-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'";

const NAME_RE = /^[A-Za-z_$][\w$]*$/;
const DEFAULT_TIMEOUT_MS = Number(process.env.CODELAB_WEBLAB_TIMEOUT_MS || 10000);

let cachedAvailable = null;

/**
 * Whether Playwright (playwright or playwright-core with Chromium) is installed on this runner.
 *
 * @returns {boolean}
 */
export const weblabAvailable = () => {
    if (cachedAvailable !== null) {
        return cachedAvailable;
    }
    for (const mod of ['playwright', 'playwright-core']) {
        try {
            require.resolve(mod);
            cachedAvailable = true;
            return true;
        } catch {
            // Try next package name.
        }
    }
    cachedAvailable = false;
    return false;
};

const escapeScript = (code) => String(code || '').replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '<\\!--');
const escapeStyle = (css) => String(css || '').replace(/<\/(style)/gi, '<\\/$1');

/**
 * Group probes by viewport width and target page; interactive probes each get their own isolated page.
 *
 * @param {Object<string, Object>} probes
 * @returns {Array<{viewport: string, page: string, items: Array<{index: string, probe: Object}>}>}
 */
export const groupProbes = (probes) => {
    const groups = [];
    const shared = new Map();
    for (const [index, probe] of Object.entries(probes || {})) {
        if (!probe || typeof probe !== 'object') {
            continue;
        }
        const viewport = WIDTHS[probe.viewport] ? probe.viewport : 'desktop';
        const page = typeof probe.file === 'string' && probe.file ? probe.file : 'index.html';
        if (probe.type === 'js_interaction') {
            groups.push({viewport, page, items: [{index, probe}]});
        } else {
            const key = `${viewport}\0${page}`;
            if (!shared.has(key)) {
                const entry = {viewport, page, items: []};
                shared.set(key, entry);
                groups.push(entry);
            }
            shared.get(key).items.push({index, probe});
        }
    }
    return groups;
};

/** Checks this runner measures; the plugin keeps the value of the browser for an "unsupported" one. */
export const TYPES = ['css_computed', 'css_computed_count', 'js_function', 'js_interaction'];

/** Time one page may take to load and report, and all pages of a request together. */
export const PAGE_TIMEOUT_MS = 5000;

/**
 * Build the inline measurement script appended after student code.
 *
 * It follows filter_weblab amd/src/engine/probe.js (what the browser of the student runs), so both give the same value:
 * keep them in step. The measurements start 50 ms after load and an interaction is read 150 ms after its last action.
 *
 * @param {Array<{index: string, probe: Object}>} items
 * @returns {string}
 */
export const buildProbeScript = (items) => {
    const steps = items.map(({index, probe}) => {
        const key = JSON.stringify(String(index));
        if (!TYPES.includes(probe.type)) {
            return `out[${key}] = {value: null, error: 'unsupported'};`;
        }
        if (probe.type === 'js_interaction') {
            const actions = (Array.isArray(probe.actions) ? probe.actions : []).filter((x) => x && typeof x === 'object');
            const selector = String(probe.selector ?? probe.check?.selector ?? '');
            return `out[${key}] = await interact(${JSON.stringify(actions)}, ${JSON.stringify(selector)});`;
        }
        if (probe.type === 'js_function') {
            const fn = String(probe.name || '');
            if (!NAME_RE.test(fn)) {
                return `out[${key}] = {value: null, error: 'bad name'};`;
            }
            // A top-level const or let is not a property of window, but a later script sees it by its name.
            const args = JSON.stringify(Array.isArray(probe.args) ? probe.args : []);
            return `try { out[${key}] = typeof ${fn} === 'function' ? {value: clean(${fn}.apply(null, ${args}))} : ` +
                `{value: null, error: ${JSON.stringify(`${fn} is not a function`)}}; } ` +
                `catch (e) { out[${key}] = {value: null, error: String(e && e.message || e)}; }`;
        }
        return `out[${key}] = style(${JSON.stringify(String(probe.selector || ''))}, ` +
            `${JSON.stringify(String(probe.property || ''))}, ${probe.type === 'css_computed_count'});`;
    });
    return `window.__weblabProbeResult = (async function() {
'use strict';
var out = {};
var wait = function(ms) { return new Promise(function(r) { setTimeout(r, ms); }); };
var clean = function(v) {
    try { return v === undefined ? null : JSON.parse(JSON.stringify(v)); } catch (e) { return String(v); }
};
var tracks = function(value) {
    var text = String(value).replace(/\\[[^\\]]*\\]/g, ' ').trim();
    return text === '' || text === 'none' ? 0 : text.split(/\\s+(?![^(]*\\))/).length;
};
var style = function(selector, property, count) {
    try {
        var el = document.querySelector(selector);
        if (!el) { return {value: null, error: 'no element ' + selector}; }
        var value = getComputedStyle(el).getPropertyValue(property).trim();
        return {value: count ? tracks(value) : value};
    } catch (e) {
        return {value: null, error: String(e && e.message || e)};
    }
};
var interact = async function(actions, selector) {
    try {
        actions.forEach(function(action) {
            var el = document.querySelector(action.selector);
            if (!el) { throw new Error('no element ' + action.selector); }
            if (action.type === 'input') {
                el.value = action.value;
                el.dispatchEvent(new Event('input', {bubbles: true}));
                el.dispatchEvent(new Event('change', {bubbles: true}));
            } else {
                el.click();
            }
        });
        await wait(150);
        return {value: document.querySelectorAll(selector).length};
    } catch (e) {
        return {value: null, error: String(e && e.message || e)};
    }
};
if (document.readyState !== 'complete') {
    await new Promise(function(r) { window.addEventListener('load', r); });
}
await wait(50);
${steps.join('\n')}
return out;
})();`;
};

/**
 * Build a complete CSP-locked HTML document for headless probe execution.
 *
 * @param {Object<string, string>} files {html, css, js} or site file map
 * @param {Array<{index: string, probe: Object}>} items
 * @param {string} [page]
 * @returns {string}
 */
export const buildProbeDocument = (files, items, page = 'index.html') => {
    const isClassic = Object.prototype.hasOwnProperty.call(files, 'html') &&
        !Object.prototype.hasOwnProperty.call(files, 'index.html');
    const html = isClassic ? String(files.html || '') : String(files[page] || files['index.html'] || '');
    const css = isClassic
        ? String(files.css || '')
        : Object.entries(files).filter(([k]) => k.endsWith('.css')).map(([, v]) => String(v || '')).join('\n');
    const js = isClassic
        ? String(files.js || '')
        : Object.entries(files).filter(([k]) => k.endsWith('.js')).map(([, v]) => String(v || '')).join('\n');
    const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${WEBLAB_CSP}">`;
    const probeJs = escapeScript(buildProbeScript(items));
    return `<!DOCTYPE html><html><head>${cspMeta}<meta charset="utf-8">` +
        `<style>${escapeStyle(css)}</style></head><body>${html}` +
        `<script>${escapeScript(js)}</script>` +
        `<script>${probeJs}</script></body></html>`;
};

const defaultLaunch = async() => {
    let pw = null;
    for (const mod of ['playwright', 'playwright-core']) {
        try {
            pw = await import(mod);
            break;
        } catch {
            // Try next package name.
        }
    }
    if (!pw?.chromium) {
        throw new Error('Playwright Chromium is not installed on this runner.');
    }
    // The page runs the code of a student, so the sandbox of Chromium stays on unless the administrator turns it off.
    const args = ['--disable-gpu'];
    if (process.env.CODELAB_CHROMIUM_NO_SANDBOX === '1') {
        args.push('--no-sandbox');
    }
    const opts = {headless: true, args};
    if (process.env.CODELAB_CHROMIUM_PATH) {
        opts.executablePath = process.env.CODELAB_CHROMIUM_PATH;
    }
    return pw.chromium.launch(opts);
};

const HUNG = Symbol('hung');

/**
 * The result of a promise, or HUNG when it takes too long (a student page can block its process for good).
 *
 * @param {Promise} promise
 * @param {number} ms
 * @returns {Promise<*>}
 */
const within = async(promise, ms) => {
    let timer;
    try {
        return await Promise.race([promise, new Promise((resolve) => {
            timer = setTimeout(() => resolve(HUNG), ms);
        })]);
    } finally {
        clearTimeout(timer);
        promise.catch(() => null);
    }
};

/**
 * Measure one group of probes in a page of its own.
 *
 * @param {Object} browser
 * @param {Object} files
 * @param {{viewport: string, page: string, items: Array}} group
 * @returns {Promise<Object>} observations by check index
 */
const measureGroup = async(browser, files, group) => {
    const context = await browser.newContext({
        viewport: {width: WIDTHS[group.viewport] || 1200, height: 800},
        offline: true,
        javaScriptEnabled: true,
    });
    const page = await context.newPage();
    await page.route('**/*', (route) => {
        const url = route.request().url();
        return url === 'about:blank' || url.startsWith('data:') ? route.continue() : route.abort();
    });
    await page.setContent(buildProbeDocument(files, group.items, group.page), {waitUntil: 'load', timeout: 0});
    const result = await page.evaluate(() => window.__weblabProbeResult);
    // Not awaited on purpose: closing the browser ends every context.
    context.close().catch(() => null);
    return result && typeof result === 'object' ? result : {};
};

/**
 * Run WebLab browser probes server-side in a headless Chromium instance.
 *
 * A page that hangs (an endless loop) gives an error for its checks, as in the browser of the student; it is not a
 * failure of the runner, so the plugin does not go back to the values the student sent.
 *
 * @param {Object} request {files, probes}
 * @param {Object} [options]
 * @param {Function} [options.launch] custom browser launcher (for tests)
 * @param {number} [options.timeoutMs] all pages together
 * @param {number} [options.pageTimeoutMs] one page
 * @returns {Promise<{ok: boolean, observations?: Object, error?: string}>}
 */
export const runWebLabProbes = async(request, options = {}) => {
    const {launch = defaultLaunch, timeoutMs = DEFAULT_TIMEOUT_MS, pageTimeoutMs = PAGE_TIMEOUT_MS} = options;
    if (!request || typeof request !== 'object' || !request.files || typeof request.files !== 'object' ||
        !request.probes || typeof request.probes !== 'object') {
        return {ok: false, error: 'Invalid probe request'};
    }
    const groups = groupProbes(request.probes);
    if (!groups.length) {
        return {ok: true, observations: {}};
    }
    let browser;
    try {
        browser = await launch();
        const observations = {};
        const end = Date.now() + timeoutMs;
        let hung = false;
        for (const group of groups) {
            const left = Math.min(pageTimeoutMs, end - Date.now());
            const result = left > 0 ? await within(measureGroup(browser, request.files, group), left) : HUNG;
            if (result === HUNG && left < pageTimeoutMs && !hung) {
                // Many slow but honest pages: the runner did not finish, which is not the fault of the student.
                return {ok: false, error: 'Out of time'};
            }
            hung = hung || result === HUNG;
            for (const {index} of group.items) {
                const value = result === HUNG ? null : result[index];
                observations[index] = value && typeof value === 'object' ? value :
                    {value: null, error: result === HUNG ? 'timeout' : 'not measured'};
            }
        }
        return {ok: true, observations};
    } catch (e) {
        return {ok: false, error: String(e?.message || e)};
    } finally {
        if (browser) {
            await within(browser.close(), 3000).catch(() => null);
        }
    }
};

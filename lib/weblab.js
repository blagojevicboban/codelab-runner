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
import {randomUUID} from 'node:crypto';
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {bwrapAvailable} from './analysis.js';
import {hiddenFiles} from './sandbox.js';

const require = createRequire(import.meta.url);

export const WIDTHS = {desktop: 1200, tablet: 768, mobile: 375};

export const WEBLAB_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; " +
    "img-src data: blob:; media-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'";

const NAME_RE = /^[A-Za-z_$][\w$]*$/;
const DEFAULT_TIMEOUT_MS = Number(process.env.CODELAB_WEBLAB_TIMEOUT_MS || 10000);

/** Where deploy/chromium.sh installs playwright-core and the headless Chromium. */
export const CHROMIUM_DIR = process.env.CODELAB_CHROMIUM_DIR || fileURLToPath(new URL('../vendor/chromium', import.meta.url));

/** Memory of one browser with all its pages (MB), its processes, and the browsers that may run at the same time. */
const MEMORY_MB = Number(process.env.CODELAB_WEBLAB_MEMORY_MB || 768);
const MAX_PROCESSES = 40;
const MAX_BROWSERS = Math.max(1, Number(process.env.CODELAB_WEBLAB_MAX || 2));

let cachedPlaywright;

/**
 * Playwright: of deploy/chromium.sh, or installed beside the runner by the administrator.
 *
 * @returns {?Object}
 */
const playwright = () => {
    if (cachedPlaywright === undefined) {
        cachedPlaywright = null;
        for (const mod of [join(CHROMIUM_DIR, 'node_modules', 'playwright-core'), 'playwright', 'playwright-core']) {
            try {
                cachedPlaywright = require(mod);
                break;
            } catch {
                // Try the next place.
            }
        }
    }
    return cachedPlaywright;
};

/**
 * The program of the browser: CODELAB_CHROMIUM_PATH, the one of deploy/chromium.sh, or the one Playwright knows.
 *
 * @returns {?string}
 */
export const chromiumPath = () => {
    const places = [process.env.CODELAB_CHROMIUM_PATH];
    try {
        for (const folder of readdirSync(join(CHROMIUM_DIR, 'browsers')).filter((f) => f.startsWith('chromium_headless_shell'))) {
            places.push(join(CHROMIUM_DIR, 'browsers', folder, 'chrome-headless-shell-linux64', 'chrome-headless-shell'));
        }
    } catch {
        // Not installed by deploy/chromium.sh.
    }
    try {
        places.push(playwright()?.chromium.executablePath());
    } catch {
        // Playwright has no browser for this system.
    }
    return places.find((file) => file && existsSync(file)) || null;
};

let cachedAvailable = null;

/**
 * Whether Playwright and a Chromium are installed on this runner.
 *
 * @returns {boolean}
 */
export const weblabAvailable = () => {
    cachedAvailable ??= Boolean(playwright()?.chromium && chromiumPath());
    return cachedAvailable;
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

/**
 * The bubblewrap command of a browser: no network, no files of the server except /usr, /etc and the browser itself, and
 * a temporary profile in memory. The sandbox of Chromium stays on inside it, so a page is behind both.
 *
 * @param {string} file the program of the browser
 * @param {string} profile name of the profile folder, by which the watch on the memory finds the browser
 * @returns {string[]} arguments of bwrap
 */
export const browserCommand = (file, profile) => {
    const folder = dirname(file);
    return [
        '--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
        '--ro-bind', '/usr', '/usr', '--ro-bind', '/etc', '/etc',
        '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--symlink', 'usr/bin', '/bin',
        '--proc', '/proc', '--dev', '/dev', '--size', String(128 * 1024 * 1024), '--tmpfs', '/tmp',
        '--clearenv', '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'HOME', '/tmp', '--setenv', 'LANG', 'C.UTF-8',
        '--ro-bind', folder, folder,
        ...hiddenFiles().flatMap((hidden) => ['--ro-bind', '/dev/null', hidden]),
        '--', 'prlimit', '--cpu=30', `--fsize=${64 * 1024 * 1024}`, '--core=0', '--',
        file, '--headless', '--remote-debugging-pipe', `--user-data-dir=/tmp/${profile}`, '--no-first-run',
        '--no-default-browser-check', '--disable-gpu', '--disable-dev-shm-usage', '--disable-breakpad', '--disable-sync',
        '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-default-apps',
        '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
        '--force-color-profile=srgb', '--hide-scrollbars', '--mute-audio', '--js-flags=--max-old-space-size=256',
        ...(process.env.CODELAB_CHROMIUM_NO_SANDBOX === '1' ? ['--no-sandbox'] : []),
        'about:blank',
    ];
};

/**
 * The processes of a browser: the one with the name of the profile in its command and everything it started.
 *
 * @param {string} profile
 * @returns {{pids: number[], mb: number}} the first is the bubblewrap process; memory that is not shared with files
 */
export const browserUse = (profile) => {
    const children = new Map();
    const memory = new Map();
    let root = 0;
    for (const name of readdirSync('/proc')) {
        if (!/^\d+$/.test(name)) {
            continue;
        }
        try {
            const status = readFileSync(`/proc/${name}/status`, 'utf8');
            const field = (key) => Number(new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(status)?.[1] || 0);
            const pid = Number(name);
            const parent = field('PPid');
            children.set(parent, [...(children.get(parent) || []), pid]);
            memory.set(pid, field('RssAnon') + field('RssShmem'));
            if (parent === process.pid && readFileSync(`/proc/${name}/cmdline`, 'utf8').includes(profile)) {
                root = pid;
            }
        } catch {
            // The process has ended.
        }
    }
    const pids = root ? [root] : [];
    for (let i = 0; i < pids.length; i++) {
        pids.push(...(children.get(pids[i]) || []));
    }
    return {pids, mb: pids.reduce((sum, pid) => sum + (memory.get(pid) || 0), 0) / 1024};
};

/**
 * End a browser that takes too much memory or starts too many processes. An address space limit would break Chromium,
 * so its processes are looked at while it runs. Its page then fails like any other page that crashed.
 *
 * @param {Object} browser
 * @param {string} profile
 */
const watchBrowser = (browser, profile) => {
    const timer = setInterval(() => {
        const {pids, mb} = browserUse(profile);
        if (pids.length && (mb > MEMORY_MB || pids.length > MAX_PROCESSES)) {
            clearInterval(timer);
            try {
                process.kill(pids[0], 'SIGKILL');
            } catch {
                // It has just ended.
            }
        }
    }, 100);
    timer.unref();
    browser.on('disconnected', () => clearInterval(timer));
};

const defaultLaunch = async() => {
    const file = chromiumPath();
    if (!playwright()?.chromium || !file) {
        throw new Error('Playwright Chromium is not installed on this runner.');
    }
    if (process.env.CODELAB_CHROMIUM_BWRAP !== '0' && bwrapAvailable()) {
        const profile = `codelab-${randomUUID()}`;
        const browser = await playwright().chromium.launch({
            executablePath: '/usr/bin/bwrap', ignoreDefaultArgs: true, args: browserCommand(file, profile), timeout: 10000,
        });
        watchBrowser(browser, profile);
        return browser;
    }
    // The page runs the code of a student, so the sandbox of Chromium stays on unless the administrator turns it off.
    const args = ['--disable-gpu', ...(process.env.CODELAB_CHROMIUM_NO_SANDBOX === '1' ? ['--no-sandbox'] : [])];
    return playwright().chromium.launch({headless: true, args, executablePath: file, timeout: 10000});
};

let browsers = 0;
const waiting = [];

/** Wait for one of the MAX_BROWSERS places. */
const enter = async() => {
    if (browsers < MAX_BROWSERS) {
        browsers++;
        return;
    }
    await new Promise((resolve) => waiting.push(resolve));
};

/** Give the place to the next request. */
const leave = () => {
    const next = waiting.shift();
    if (next) {
        next();
    } else {
        browsers--;
    }
};

const HUNG = Symbol('hung');
const CRASHED = Symbol('crashed');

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
 * A page that hangs (an endless loop), crashes its browser or goes to another address gives an error for its checks, as
 * in the browser of the student. It is not a failure of the runner: then the plugin would go back to the values the
 * student sent, and a page could choose that. A page that ended with an error is tried once more in a new browser.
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
    let browser = null;
    const close = async() => {
        const old = browser;
        browser = null;
        if (old) {
            await within(old.close(), 3000).catch(() => null);
        }
    };
    const measure = async(group, ms) => {
        // A browser that does not start is a failure of the runner, so it is not caught here.
        browser ??= await launch();
        try {
            return await within(measureGroup(browser, request.files, group), ms);
        } catch {
            await close();
            return CRASHED;
        }
    };
    await enter();
    try {
        browser = await launch();
        const observations = {};
        const end = Date.now() + timeoutMs;
        const time = () => Math.min(pageTimeoutMs, end - Date.now());
        let hung = false;
        for (const group of groups) {
            const left = time();
            const started = Date.now();
            let result = left > 0 ? await measure(group, left) : HUNG;
            if (result === CRASHED && time() > 0) {
                result = await measure(group, time());
            }
            if (result === HUNG && left < pageTimeoutMs && !hung) {
                // Many slow but honest pages: the runner did not finish, which is not the fault of the student.
                return {ok: false, error: 'Out of time'};
            }
            // A page that needs half of its time only to load is slow on purpose.
            hung = hung || typeof result === 'symbol' || Date.now() - started > pageTimeoutMs / 2;
            for (const {index} of group.items) {
                const value = typeof result === 'symbol' ? null : result[index];
                observations[index] = value && typeof value === 'object' ? value :
                    {value: null, error: {[HUNG]: 'timeout', [CRASHED]: 'the page ended'}[result] || 'not measured'};
            }
        }
        return {ok: true, observations};
    } catch (e) {
        return {ok: false, error: String(e?.message || e)};
    } finally {
        await close();
        leave();
    }
};

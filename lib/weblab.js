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

/**
 * Build the inline measurement script appended after student code.
 *
 * @param {Array<{index: string, probe: Object}>} items
 * @returns {string}
 */
export const buildProbeScript = (items) => {
    const steps = items.map(({index, probe}) => {
        const key = JSON.stringify(String(index));
        if (probe.type === 'css_computed') {
            return `try { var _el = document.querySelector(${JSON.stringify(String(probe.selector || ''))}); ` +
                `out[${key}] = _el ? {value: getComputedStyle(_el).getPropertyValue(${JSON.stringify(String(probe.property || ''))}).trim()} : {value: null, error: 'not found'}; } ` +
                `catch (e) { out[${key}] = {value: null, error: String(e.message || e)}; }`;
        }
        if (probe.type === 'css_computed_count') {
            return `try { var _el = document.querySelector(${JSON.stringify(String(probe.selector || ''))}); ` +
                `var _val = _el ? getComputedStyle(_el).getPropertyValue(${JSON.stringify(String(probe.property || ''))}).trim() : ''; ` +
                `out[${key}] = _el ? {value: _val && _val !== 'none' ? _val.split(/\\s+/).length : 0} : {value: null, error: 'not found'}; } ` +
                `catch (e) { out[${key}] = {value: null, error: String(e.message || e)}; }`;
        }
        if (probe.type === 'js_function') {
            const fn = String(probe.name || '');
            if (!NAME_RE.test(fn)) {
                return `out[${key}] = {value: null, error: 'bad name'};`;
            }
            const args = JSON.stringify(Array.isArray(probe.args) ? probe.args : []);
            return `try { out[${key}] = {value: ${fn}.apply(null, ${args})}; } ` +
                `catch (e) { out[${key}] = {value: null, error: String(e.message || e)}; }`;
        }
        if (probe.type === 'js_interaction') {
            const actions = JSON.stringify(Array.isArray(probe.actions) ? probe.actions : []);
            const checkSel = JSON.stringify(String(probe.check?.selector || ''));
            return `try { var _acts = ${actions}; for (var _i = 0; _i < _acts.length; _i++) { ` +
                `var _a = _acts[_i]; var _t = document.querySelector(_a.selector); if (!_t) { throw new Error('not found: ' + _a.selector); } ` +
                `if (_a.type === 'input') { _t.value = String(_a.value || ''); _t.dispatchEvent(new Event('input', {bubbles: true})); _t.dispatchEvent(new Event('change', {bubbles: true})); } ` +
                `else { _t.click(); } } ` +
                `out[${key}] = {value: document.querySelectorAll(${checkSel}).length}; } ` +
                `catch (e) { out[${key}] = {value: null, error: String(e.message || e)}; }`;
        }
        return `out[${key}] = {value: null, error: 'unsupported'};`;
    });
    return `(function(){ var out = {};\n${steps.join('\n')}\nwindow.__weblabProbeResult = out; })();`;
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
    const opts = {headless: true, args: ['--no-sandbox', '--disable-gpu']};
    if (process.env.CODELAB_CHROMIUM_PATH) {
        opts.executablePath = process.env.CODELAB_CHROMIUM_PATH;
    }
    return pw.chromium.launch(opts);
};

/**
 * Run WebLab browser probes server-side in a headless Chromium instance.
 *
 * @param {Object} request {files, probes}
 * @param {Object} [options]
 * @param {Function} [options.launch] custom browser launcher (for tests)
 * @param {number} [options.timeoutMs]
 * @returns {Promise<{ok: boolean, observations?: Object, error?: string}>}
 */
export const runWebLabProbes = async(request, {launch = defaultLaunch, timeoutMs = DEFAULT_TIMEOUT_MS} = {}) => {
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
        for (const group of groups) {
            const context = await browser.newContext({
                viewport: {width: WIDTHS[group.viewport] || 1200, height: 800},
                offline: true,
                javaScriptEnabled: true,
            });
            try {
                const page = await context.newPage();
                page.setDefaultTimeout(timeoutMs);
                await page.route('**/*', (route) => {
                    const url = route.request().url();
                    if (url === 'about:blank' || url.startsWith('data:')) {
                        return route.continue();
                    }
                    return route.abort();
                });
                const doc = buildProbeDocument(request.files, group.items, group.page);
                await page.setContent(doc, {waitUntil: 'load', timeout: timeoutMs});
                const result = await page.evaluate(() => window.__weblabProbeResult || {});
                Object.assign(observations, result);
            } finally {
                await context.close();
            }
        }
        return {ok: true, observations};
    } catch (e) {
        return {ok: false, error: String(e?.message || e)};
    } finally {
        if (browser) {
            await browser.close().catch(() => null);
        }
    }
};

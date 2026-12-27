// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * How the run time of a program grows with the size of its input (the complexity chart of tiny_codelab): the program is
 * compiled once and run for each size n with an input made here from a template, from the smallest. The input is a file,
 * not a pipe, and the output is thrown away, so the time is that of the program and of its runtime. Short runs are
 * repeated and the shortest time counts, since whatever else the server does can only make a run longer.
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import {closeSync, openSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {LANGUAGES, Program, clangAvailable, outOfMemory} from './sandbox.js';
import {LIMITS} from './session.js';
import {MESSAGES, clientError, logError} from './errors.js';
import {normalizeArgs} from './args.js';
import {normalizeFiles} from './files.js';
import {normalizeCompileOptions} from './compiler.js';

/** Most sizes of one measuring, the biggest size, the longest template and the largest input in bytes. */
export const MEASURE = {sizes: 12, n: 1e9, template: 2000, input: 8 * 1024 * 1024,
    // Seconds: a run this long ends the measuring (a bigger n would only wait), most for one run, most for all runs.
    enough: 1.5, run: 6, total: 25,
    // Runs of one size: as many as fit in `again` seconds, but at least one and at most `repeats`.
    repeats: 5, again: 0.6};

/** Seed of the random numbers: the same as in tiny_codelab/complexity, so both measure the same inputs. */
const SEED = 20261112;

/** Bytes of a number of an input with its space, at most ("1000 "). */
const NUMBER = 5;

/**
 * Random whole numbers from 1 to 1000, always the same for a size (Park–Miller, as in tiny_codelab/complexity).
 *
 * @param {number} n
 * @returns {Uint16Array}
 */
const randoms = (n) => {
    let state = ((SEED + n) % 2147483646) + 1;
    const out = new Uint16Array(n);
    for (let i = 0; i < n; i++) {
        state = (state * 48271) % 2147483647;
        out[i] = (state % 1000) + 1;
    }
    return out;
};

/**
 * The input of a size: {n}, {random}, {sorted} and {reversed} as in tiny_codelab/complexity.
 *
 * @param {string} template
 * @param {number} n
 * @returns {?string} null when it would be larger than MEASURE.input
 */
export const makeInput = (template, n) => {
    const lists = (template.match(/\{(random|sorted|reversed)\}/g) || []);
    if (template.length + lists.length * n * NUMBER > MEASURE.input) {
        return null;
    }
    let text = template.replace(/\{n\}/g, String(n));
    if (lists.length) {
        const numbers = randoms(n);
        const sorted = lists.some((key) => key !== '{random}') ? numbers.slice().sort() : null;
        text = text.replace(/\{random\}/g, () => numbers.join(' '))
            .replace(/\{sorted\}/g, () => sorted.join(' '))
            .replace(/\{reversed\}/g, () => sorted.slice().reverse().join(' '));
    }
    return text.endsWith('\n') ? text : `${text}\n`;
};

/**
 * The sizes of a request, sorted and without repeats, or null when they are not valid.
 *
 * @param {*} sizes
 * @returns {?number[]}
 */
export const normalizeSizes = (sizes) => {
    if (!Array.isArray(sizes) || !sizes.length || sizes.length > MEASURE.sizes ||
            !sizes.every((n) => Number.isInteger(n) && n >= 1 && n <= MEASURE.n)) {
        return null;
    }
    return [...new Set(sizes)].sort((a, b) => a - b);
};

/**
 * One run with an input file.
 *
 * @param {Program} program
 * @param {string} input path of the input file
 * @param {string[]} args
 * @param {number} seconds most seconds
 * @returns {Promise<{status: string, time: number, stderr: string}>} status ok, time, memory or runtime
 */
const runOnce = async(program, input, args, seconds) => {
    const fd = openSync(input, 'r');
    let child;
    const started = process.hrtime.bigint();
    try {
        child = program.start(Math.ceil(seconds), {args, stdio: [fd, 'ignore', 'pipe']});
    } finally {
        closeSync(fd);
    }
    let stderr = '';
    child.stderr.on('data', (chunk) => {
        // Read to the end, so the program does not wait, but only the beginning is kept.
        stderr = stderr.length < 4000 ? stderr + chunk.toString('utf8') : stderr;
    });
    let expired = false;
    const [code, signal, ended] = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            expired = true;
            child.kill('SIGKILL');
        }, seconds * 1000);
        child.on('error', (e) => {
            clearTimeout(timer);
            reject(e);
        });
        let end = null;
        child.on('exit', () => {
            end = process.hrtime.bigint();
        });
        child.on('close', (exitcode, killed) => {
            clearTimeout(timer);
            resolve([exitcode, killed, end ?? process.hrtime.bigint()]);
        });
    });
    const time = Number(ended - started) / 1e9;
    let status = 'ok';
    if (expired || code === 152 || code === 137) {
        status = 'time';
    } else if (code !== 0 || signal !== null) {
        status = outOfMemory(stderr) ? 'memory' : 'runtime';
    }
    return {status, time, stderr: stderr.slice(0, 4000)};
};

/**
 * Measure a program.
 *
 * @param {Object} request
 * @param {string} request.lang any language but SQL
 * @param {string} request.code
 * @param {{template: string, sizes: number[]}} request.measure
 * @param {Array<{name: string, text: string}>} [request.files]
 * @param {string[]} [request.args]
 * @param {string} [request.compiler]
 * @param {string} [request.std]
 * @returns {Promise<Object>} status ok (measured), compile (with cmpinfo) or error (with stderr); with ok also points:
 *     a list of {n, status, time} in the order of the sizes, status ok (time in seconds), time, memory, runtime (with
 *     stderr), toolarge (the input) or skipped (the program ran long enough for a smaller size, or an earlier size failed)
 */
export const runMeasure = async({lang, code, measure, files, args, compiler, std}) => {
    const result = {status: 'error', stdout: '', stderr: '', cmpinfo: ''};
    if (!Object.hasOwn(LANGUAGES, lang) || typeof code !== 'string' || code === '' || code.length > LIMITS.code) {
        return {...result, stderr: 'Unknown language, or the program is empty or too large.'};
    }
    if (lang === 'mysql' || lang === 'web') {
        return {...result, stderr: 'The time of this language is not measured.'};
    }
    const sizes = normalizeSizes(measure?.sizes);
    if (!sizes || typeof measure.template !== 'string' || measure.template.length > MEASURE.template) {
        return {...result, stderr: 'The sizes or the input template are not valid.'};
    }
    const checkedFiles = normalizeFiles(files);
    const checkedArgs = normalizeArgs(args, lang);
    const checkedCompile = normalizeCompileOptions(lang, {compiler, std});
    const wrong = [checkedFiles, checkedArgs, checkedCompile].find((checked) => !checked.ok);
    if (wrong) {
        return {...result, stderr: wrong.error};
    }
    if (checkedCompile.options?.compiler === 'clang' && !clangAvailable()) {
        return {...result, stderr: 'clang is not installed on this server.'};
    }
    const program = new Program(lang, code, checkedFiles.files, checkedCompile.options);
    try {
        const compiled = await program.compile();
        if (!compiled.ok) {
            return {...result, status: 'compile', cmpinfo: compiled.output};
        }
        await program.prepareWorkDir();
        const input = join(program.dir, '.codelab-input');
        const most = Math.min(LIMITS.cpu, MEASURE.run);
        const deadline = Date.now() + MEASURE.total * 1000;
        const left = () => (deadline - Date.now()) / 1000;
        const points = [];
        let stop = false;
        for (const n of sizes) {
            if (stop || left() < 0.5) {
                points.push({n, status: 'skipped'});
                continue;
            }
            const text = makeInput(measure.template, n);
            if (text === null) {
                points.push({n, status: 'toolarge'});
                stop = true;
                continue;
            }
            writeFileSync(input, text);
            if (!points.length) {
                // The first run also reads the program and its runtime from the disk: not counted.
                await runOnce(program, input, checkedArgs.args, Math.min(most, left()));
            }
            let best = await runOnce(program, input, checkedArgs.args, Math.min(most, left()));
            let spent = best.time;
            for (let i = 1; i < MEASURE.repeats && best.status === 'ok' && spent + best.time < MEASURE.again && left() > 1; i++) {
                const again = await runOnce(program, input, checkedArgs.args, Math.min(most, left()));
                spent += again.time;
                // A program that fails only sometimes (threads, random numbers) is reported as failing.
                best = again.status !== 'ok' || again.time < best.time ? again : best;
            }
            points.push({n, status: best.status, ...(best.status === 'ok' ? {time: Math.round(best.time * 1e5) / 1e5} : {}),
                ...(best.status === 'runtime' ? {stderr: best.stderr} : {})});
            stop = best.status !== 'ok' || best.time >= MEASURE.enough;
        }
        return {...result, status: 'ok', points};
    } catch (e) {
        logError('measure', e);
        return {...result, stderr: clientError(e, MESSAGES.internal)};
    } finally {
        await program.dispose();
    }
};

// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * Tests of the cache of compiled programs and of the remembered syntax checks (the tests of programs need Linux with
 * bwrap, javac and python3).
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import {after, before, test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readdir, rm, utimes, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CHECKED_MAX, cacheKey, checkPassed, prune, rememberCheck} from '../lib/cache.js';
import {Program} from '../lib/sandbox.js';

let root;

before(async() => {
    root = await mkdtemp(join(tmpdir(), 'codelab-cache-test-'));
    process.env.CODELAB_CACHE = root;
});
after(async() => {
    delete process.env.CODELAB_CACHE;
    delete process.env.CODELAB_CACHE_MB;
    await rm(root, {recursive: true, force: true});
});

test('the key depends on the language, the mode and the code', () => {
    const key = cacheKey('c', false, 'prog.c', 'int main(void) {}');
    assert.equal(key, cacheKey('c', false, 'prog.c', 'int main(void) {}'));
    assert.notEqual(key, cacheKey('cpp', false, 'prog.c', 'int main(void) {}'));
    assert.notEqual(key, cacheKey('c', true, 'prog.c', 'int main(void) {}'));
    assert.notEqual(key, cacheKey('c', false, 'prog.c', 'int main(void) { }'));
});

test('the oldest entries go when the cache is too large', async() => {
    const dir = await mkdtemp(join(tmpdir(), 'codelab-prune-'));
    try {
        for (const [name, age] of [['old', 300], ['mid', 200], ['new', 100]]) {
            await mkdir(join(dir, name));
            await writeFile(join(dir, name, 'prog'), Buffer.alloc(600 * 1024));
            const time = new Date(Date.now() - age * 1000);
            await utimes(join(dir, name), time, time);
        }
        process.env.CODELAB_CACHE_MB = '1';
        await prune(dir);
        assert.deepEqual((await readdir(dir)).sort(), ['new']);
    } finally {
        delete process.env.CODELAB_CACHE_MB;
        await rm(dir, {recursive: true, force: true});
    }
});

test('passed checks are remembered, up to a limit, and not when the cache is off', () => {
    const name = (i) => cacheKey('python', false, 'prog.py', `print(${i})`, 'check');
    assert.equal(checkPassed(name(0)), false);
    for (let i = 0; i < CHECKED_MAX; i++) {
        rememberCheck(name(i));
    }
    // Used again, so the next one is the oldest.
    assert.equal(checkPassed(name(0)), true);
    rememberCheck(name(CHECKED_MAX));
    assert.equal(checkPassed(name(0)), true);
    assert.equal(checkPassed(name(1)), false);
    assert.equal(checkPassed(name(2)), true);
    process.env.CODELAB_CACHE_MB = '0';
    try {
        assert.equal(checkPassed(name(0)), false);
        rememberCheck(name(1));
    } finally {
        delete process.env.CODELAB_CACHE_MB;
    }
    assert.equal(checkPassed(name(1)), false);
});

/**
 * Check the syntax of a program as grading does.
 *
 * @param {string} lang
 * @param {string} code
 * @param {Array<{name: string, text: string}>} [files]
 * @returns {Promise<{ok: boolean, cached: boolean, output: string}>}
 */
const check = async(lang, code, files = []) => {
    const program = new Program(lang, code, files);
    try {
        await program.compile();
        const {ok, output} = await program.check();
        return {ok, cached: Boolean(program.checkCached), output};
    } finally {
        await program.dispose();
    }
};

test('a Python program that passed is not checked again', {skip: process.platform !== 'linux'}, async() => {
    const code = 'import helper\nprint(helper.x)\n';
    const files = [{name: 'helper.py', text: 'x = 1\n'}];
    assert.deepEqual(await check('python', code, files), {ok: true, cached: false, output: ''});
    assert.deepEqual(await check('python', code, files), {ok: true, cached: true, output: ''});
    // Another program, or another module beside it, is checked.
    assert.equal((await check('python', `${code}#`, files)).cached, false);
    assert.equal((await check('python', code, [{name: 'helper.py', text: 'x = 2\n'}])).cached, false);
});

test('a syntax error is found every time', {skip: process.platform !== 'linux'}, async() => {
    for (let i = 0; i < 2; i++) {
        const {ok, cached, output} = await check('python', 'print("a"\n');
        assert.equal(ok, false);
        assert.equal(cached, false);
        assert.match(output, /SyntaxError/);
    }
});

test('a Java program is compiled once, then taken from the cache', {skip: process.platform !== 'linux'}, async() => {
    const code = 'public class Hello {\n    public static void main(String[] a) {\n        System.out.println("hi");\n    }\n}\n';
    const run = async() => {
        const program = new Program('java', code);
        const started = Date.now();
        const compiled = await program.compile();
        const ms = Date.now() - started;
        assert.equal(compiled.ok, true, compiled.output);
        const child = program.start(10);
        let out = '';
        child.stdout.on('data', (c) => (out += c));
        child.stdin.end();
        await new Promise((resolve) => child.on('close', resolve));
        await program.dispose();
        return {cached: Boolean(program.cached), ms, out};
    };
    const first = await run();
    const second = await run();
    assert.equal(first.cached, false);
    assert.equal(second.cached, true);
    assert.equal(second.out, 'hi\n');
    assert.ok(second.ms < first.ms, `${second.ms} ms from the cache, ${first.ms} ms compiling`);
    // A changed program is compiled again.
    const other = new Program('java', code.replace('hi', 'hello'));
    await other.compile();
    assert.equal(Boolean(other.cached), false);
    await other.dispose();
});

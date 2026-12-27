// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * Unit tests for input and output file handling (runs without bubblewrap).
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MAX_FILES, MAX_FILES_TOTAL, MAX_FILE_SIZE, MAX_IMAGE_SIZE, normalizeFiles, readChangedFiles, validFileName, writeInputFiles} from '../lib/files.js';

test('validFileName accepts simple names and rejects paths and special characters', () => {
    assert.equal(validFileName('input.txt'), true);
    assert.equal(validFileName('my_data_2.csv'), true);
    assert.equal(validFileName('data'), true);
    assert.equal(validFileName(''), false);
    assert.equal(validFileName('../secret'), false);
    assert.equal(validFileName('a/b.txt'), false);
    assert.equal(validFileName('.hidden'), false);
    assert.equal(validFileName('a.b.c'), false);
    assert.equal(validFileName('a-b.txt'), false);
    assert.equal(validFileName('a'.repeat(41)), false);
});

test('normalizeFiles validates count, names, duplicates and size', () => {
    assert.deepEqual(normalizeFiles(undefined), {ok: true, files: []});
    assert.deepEqual(normalizeFiles([{name: 'in.txt', text: '1 2\n'}]), {ok: true, files: [{name: 'in.txt', text: '1 2\n'}]});
    assert.equal(normalizeFiles('not-array').ok, false);
    const tooMany = Array.from({length: MAX_FILES + 1}, (_, i) => ({name: `f${i}.txt`, text: ''}));
    assert.equal(normalizeFiles(tooMany).ok, false);
    assert.equal(normalizeFiles(tooMany.slice(1)).files.length, 14);
    const full = Array.from({length: MAX_FILES_TOTAL / MAX_FILE_SIZE}, (_, i) => ({name: `g${i}.txt`, text: 'x'.repeat(MAX_FILE_SIZE)}));
    assert.equal(normalizeFiles(full).ok, true);
    assert.match(normalizeFiles([...full, {name: 'one.txt', text: 'x'}]).error, /384 KB/);
    assert.equal(normalizeFiles([{name: 'a.txt', text: '1'}, {name: 'a.txt', text: '2'}]).ok, false);
    assert.equal(normalizeFiles([{name: '../a', text: '1'}]).ok, false);
    assert.equal(normalizeFiles([{name: 'big.txt', text: 'x'.repeat(MAX_FILE_SIZE + 1)}]).ok, false);
});

test('writeInputFiles and readChangedFiles return only created or modified regular files', async() => {
    const dir = await mkdtemp(join(tmpdir(), 'codelab-files-test-'));
    try {
        const given = await writeInputFiles(dir, [
            {name: 'unchanged.txt', text: 'hello\n'},
            {name: 'edited.txt', text: 'before\n'},
        ]);
        await writeFile(join(dir, 'edited.txt'), 'after\n', 'utf8');
        await writeFile(join(dir, 'created.txt'), 'new file\n', 'utf8');
        await mkdir(join(dir, 'subdir'));
        const changed = await readChangedFiles(dir, given);
        assert.deepEqual(changed, [
            {name: 'created.txt', text: 'new file\n', size: 9},
            {name: 'edited.txt', text: 'after\n', size: 6},
        ]);
    } finally {
        await rm(dir, {recursive: true, force: true});
    }
});

test('readChangedFiles truncates files larger than MAX_FILE_SIZE and reports full size', async() => {
    const dir = await mkdtemp(join(tmpdir(), 'codelab-files-big-'));
    try {
        const big = 'a'.repeat(MAX_FILE_SIZE + 100);
        await writeFile(join(dir, 'out.txt'), big, 'utf8');
        const changed = await readChangedFiles(dir, new Map());
        assert.equal(changed.length, 1);
        assert.equal(changed[0].name, 'out.txt');
        assert.equal(changed[0].text.length, MAX_FILE_SIZE);
        assert.equal(changed[0].size, MAX_FILE_SIZE + 100);
    } finally {
        await rm(dir, {recursive: true, force: true});
    }
});

/**
 * The start of a PNG image, filled up to a size (enough for the runner, which does not decode it).
 *
 * @param {number} width
 * @param {number} height
 * @param {number} size
 * @returns {Buffer}
 */
const png = (width, height, size = 100) => {
    const buf = Buffer.alloc(size, 7);
    Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(buf);
    buf.writeUInt32BE(width, 16);
    buf.writeUInt32BE(height, 20);
    return buf;
};

test('readChangedFiles returns PNG images in base64, by their content, and leaves out the large ones', async() => {
    const dir = await mkdtemp(join(tmpdir(), 'codelab-files-png-'));
    try {
        await writeFile(join(dir, 'a.png'), png(10, 10));
        await writeFile(join(dir, 'b.png'), 'only text');
        await writeFile(join(dir, 'c.png'), png(10, 10, MAX_IMAGE_SIZE + 1));
        await writeFile(join(dir, 'd.png'), png(60000, 60000));
        const [a, b, c, d] = await readChangedFiles(dir, new Map());
        assert.deepEqual(a, {name: 'a.png', text: '', size: 100, type: 'image/png', data: png(10, 10).toString('base64')});
        assert.deepEqual(b, {name: 'b.png', text: 'only text', size: 9});
        assert.deepEqual(c, {name: 'c.png', text: '', size: MAX_IMAGE_SIZE + 1, type: 'image/png'});
        assert.deepEqual(d, {name: 'd.png', text: '', size: 100, type: 'image/png'});
    } finally {
        await rm(dir, {recursive: true, force: true});
    }
});

test('readChangedFiles limits all images together to 3 MB', async() => {
    const dir = await mkdtemp(join(tmpdir(), 'codelab-files-many-'));
    try {
        for (const name of ['1.png', '2.png', '3.png', '4.png']) {
            await writeFile(join(dir, name), png(10, 10, MAX_IMAGE_SIZE));
        }
        assert.deepEqual((await readChangedFiles(dir, new Map())).map((f) => Boolean(f.data)), [true, true, true, false]);
    } finally {
        await rm(dir, {recursive: true, force: true});
    }
});

test('readChangedFiles returns an SVG image as text, and whole in base64 when the text is cut', async() => {
    const dir = await mkdtemp(join(tmpdir(), 'codelab-files-svg-'));
    try {
        const big = `<svg>${'č'.repeat(MAX_FILE_SIZE)}</svg>`;
        await writeFile(join(dir, 'big.svg'), big);
        await writeFile(join(dir, 'small.svg'), '<svg></svg>');
        const [cut, small] = await readChangedFiles(dir, new Map());
        assert.equal(cut.text.length, MAX_FILE_SIZE);
        assert.equal(cut.type, 'image/svg+xml');
        assert.equal(Buffer.from(cut.data, 'base64').toString('utf8'), big);
        assert.deepEqual(small, {name: 'small.svg', text: '<svg></svg>', size: 11});
    } finally {
        await rm(dir, {recursive: true, force: true});
    }
});

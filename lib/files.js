// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * Input and output files of a run: validated names, size limits, writing input files into the run's working folder,
 * and reading the files the program created or changed after it ends.
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import {mkdir, open, readdir, stat, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';

/** At most this many files beside the program per run: a project of 15 files (assignsubmission_codelab); 5 before 0.44.0. */
export const MAX_FILES = 14;

/** At most this many characters per input or output file (matches tiny_codelab). */
export const MAX_FILE_SIZE = 65536;

/** At most this many characters in all input files together (a message of a session has at most 512 KB). */
export const MAX_FILES_TOTAL = 6 * MAX_FILE_SIZE;

/** At most this many folders in the path of an input file (models/shapes/Circle.java has two), since 0.46.0. */
export const MAX_FOLDERS = 3;

/** At most this many characters in the path of an input file. */
export const MAX_PATH = 100;

/** At most this many created/changed files returned after a run. */
export const MAX_OUTPUT_FILES = 20;

/** Largest image (PNG or SVG) returned after a run, in bytes. */
export const MAX_IMAGE_SIZE = 1024 * 1024;

/** Largest binary input file, and most bytes returned of a binary file after a run, since 0.48.0. */
export const MAX_BINARY_SIZE = 65536;

/** Names of files that are binary also when their bytes happen to be text (a number written with fwrite may be). */
const BINARY_NAME = /\.(bin|dat)$/i;

/** All images of a run together, in bytes. */
export const MAX_IMAGES_TOTAL = 3 * 1024 * 1024;

/** Most pixels of a PNG image: a small file can hold a picture that fills the memory of the browser. */
export const MAX_IMAGE_PIXELS = 16 * 1000 * 1000;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);

/**
 * Whether an input file name is safe: letters, digits and _, with at most one dot, at most 40 characters, no folders.
 *
 * @param {string} name
 * @returns {boolean}
 */
export const validFileName = (name) => typeof name === 'string' && name.length <= 40 &&
    /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)?$/.test(name);

/**
 * Whether the path of an input file is safe: a file name (see validFileName), or up to MAX_FOLDERS folders and a file name,
 * with / between them. A folder has letters, digits and _, no dot. The folder prog is taken: a compiler writes the program
 * there as a file.
 *
 * @param {string} path
 * @returns {boolean}
 */
export const validFilePath = (path) => {
    if (typeof path !== 'string' || path.length > MAX_PATH) {
        return false;
    }
    const folders = path.split('/');
    const name = folders.pop();
    return validFileName(name) && folders.length <= MAX_FOLDERS && folders[0] !== 'prog' &&
        folders.every((folder) => /^[A-Za-z0-9_]{1,40}$/.test(folder));
};

/**
 * The folders of a path, the outer one first: models and models/shapes for models/shapes/Circle.java.
 *
 * @param {string} path
 * @returns {string[]}
 */
const foldersOf = (path) => path.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'));

/**
 * The bytes of a binary input file, sent as base64 or as pairs of hexadecimal digits (spaces and new lines allowed).
 *
 * @param {unknown} encoding base64 or hex
 * @param {unknown} data
 * @returns {?Buffer} null when the data is not valid
 */
const decodeBinary = (encoding, data) => {
    // Longer than the largest file in hexadecimal digits with a space or a new line after each pair.
    if (typeof data !== 'string' || data.length > MAX_BINARY_SIZE * 4) {
        return null;
    }
    const compact = data.replace(/\s+/g, '');
    if (encoding === 'hex') {
        return compact.length % 2 === 0 && /^[0-9a-f]*$/i.test(compact) ? Buffer.from(compact, 'hex') : null;
    }
    return encoding === 'base64' && compact.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(compact)
        ? Buffer.from(compact, 'base64') : null;
};

/**
 * Validate and normalise the input files of a request. A text file is {name, text}, a binary file {name, encoding, data}
 * (since 0.48.0): without a text, so that an older runner refuses it instead of writing the encoded text into the file.
 *
 * @param {unknown} files
 * @returns {{ok: true, files: Array<{name: string, text: string, bytes?: Buffer}>}|{ok: false, error: string}} the text of
 *     a binary file is its base64
 */
export const normalizeFiles = (files) => {
    if (files === undefined || files === null) {
        return {ok: true, files: []};
    }
    if (!Array.isArray(files)) {
        return {ok: false, error: 'Invalid files list.'};
    }
    if (files.length > MAX_FILES) {
        return {ok: false, error: `At most ${MAX_FILES} input files are allowed.`};
    }
    const seen = new Set();
    const out = [];
    let total = 0;
    for (const file of files) {
        const binary = Boolean(file) && typeof file === 'object' && file.encoding !== undefined;
        const bytes = binary ? decodeBinary(file.encoding, file.data) : null;
        if (!file || typeof file !== 'object' || !validFilePath(file.name) ||
                (binary ? !bytes : typeof file.text !== 'string')) {
            return {ok: false, error: 'Invalid file name or content.'};
        }
        if (seen.has(file.name)) {
            return {ok: false, error: `Duplicate file name: ${file.name}.`};
        }
        const size = binary ? bytes.length : file.text.length;
        if (size > (binary ? MAX_BINARY_SIZE : MAX_FILE_SIZE)) {
            return {ok: false, error: `File ${file.name} is too large.`};
        }
        total += size;
        if (total > MAX_FILES_TOTAL) {
            return {ok: false, error: `The files together are larger than ${MAX_FILES_TOTAL / 1024} KB.`};
        }
        seen.add(file.name);
        out.push(binary ? {name: file.name, text: bytes.toString('base64'), bytes} : {name: file.name, text: file.text});
    }
    const both = out.flatMap((file) => foldersOf(file.name)).find((folder) => seen.has(folder));
    if (both) {
        return {ok: false, error: `${both} is the name of a file and of a folder.`};
    }
    return {ok: true, files: out};
};

/**
 * Write a validated input file into a folder, with the folders of its path.
 *
 * @param {string} dir
 * @param {{name: string, text: string, bytes?: Buffer}} file
 * @returns {Promise<void>}
 */
export const writeInputFile = async(dir, file) => {
    const path = join(dir, file.name);
    if (file.name.includes('/')) {
        await mkdir(dirname(path), {recursive: true});
    }
    await writeFile(path, file.bytes || file.text, 'utf8');
};

/**
 * Write validated input files into a working folder and return a map of their initial texts (bytes of a binary file).
 *
 * @param {string} dir
 * @param {Array<{name: string, text: string, bytes?: Buffer}>} files
 * @returns {Promise<Map<string, string|Buffer>>}
 */
export const writeInputFiles = async(dir, files) => {
    const given = new Map();
    for (const file of files) {
        await writeInputFile(dir, file);
        given.set(file.name, file.bytes || file.text);
    }
    return given;
};

/**
 * Read up to MAX_FILE_SIZE characters of a file without loading arbitrarily large files into memory.
 *
 * @param {string} path
 * @returns {Promise<{text: string, size: number}>}
 */
const readLimitedText = async(path) => {
    const info = await stat(path);
    // Up to 4 UTF-8 bytes per character, plus 1 byte to detect truncation.
    const limitBytes = MAX_FILE_SIZE * 4 + 1;
    const toRead = Math.min(info.size, limitBytes);
    if (toRead === 0) {
        return {text: '', size: 0};
    }
    const handle = await open(path, 'r');
    try {
        const buf = Buffer.alloc(toRead);
        const {bytesRead} = await handle.read(buf, 0, toRead, 0);
        const decoded = buf.subarray(0, bytesRead).toString('utf8');
        const text = decoded.slice(0, MAX_FILE_SIZE);
        const truncated = info.size > bytesRead || decoded.length > MAX_FILE_SIZE;
        const size = truncated ? Math.max(decoded.length, info.size) : text.length;
        return {text, size};
    } finally {
        await handle.close();
    }
};

/**
 * The first bytes of a file.
 *
 * @param {string} path
 * @param {number} length
 * @returns {Promise<Buffer>}
 */
const readStart = async(path, length) => {
    const handle = await open(path, 'r');
    try {
        const buf = Buffer.alloc(length);
        const {bytesRead} = await handle.read(buf, 0, length, 0);
        return buf.subarray(0, bytesRead);
    } finally {
        await handle.close();
    }
};

/**
 * A PNG image the program made, by its content and not by its name: the size and, unless it is too large, the image in
 * base64. Its text is empty, so a client that knows only text shows no garbage.
 *
 * @param {string} path
 * @param {number} room bytes left for the images of this run
 * @returns {Promise<?{text: string, size: number, type: string, data?: string}>} null when the file is no PNG image
 */
const readPng = async(path, room) => {
    const start = await readStart(path, 24);
    if (start.length < 24 || !start.subarray(0, 8).equals(PNG_SIGNATURE) || start.toString('latin1', 12, 16) !== 'IHDR') {
        return null;
    }
    const {size} = await stat(path);
    const pixels = start.readUInt32BE(16) * start.readUInt32BE(20);
    const fits = size <= Math.min(MAX_IMAGE_SIZE, room) && pixels <= MAX_IMAGE_PIXELS;
    return {text: '', size, type: 'image/png', ...(fits ? {data: (await readStart(path, size)).toString('base64')} : {})};
};

/**
 * Whether bytes are no text: they are not UTF-8, or have control characters that no text has (a number written with
 * fwrite has zeros).
 *
 * @param {Buffer} bytes
 * @param {boolean} cut the bytes are only the start of the file, so the last letter may be cut
 * @returns {boolean}
 */
export const isBinary = (bytes, cut = false) => {
    try {
        const text = new TextDecoder('utf-8', {fatal: true}).decode(bytes, {stream: cut});
        // eslint-disable-next-line no-control-regex
        return /[\x00-\x06\x0E-\x1A\x1C-\x1F]/.test(text);
    } catch {
        return true;
    }
};

/**
 * A binary file the program made: its first MAX_BINARY_SIZE bytes in base64 and its size in bytes. The text is empty,
 * except for a .bin or .dat file with a text inside.
 *
 * @param {string} path
 * @param {string} name
 * @returns {Promise<?{text: string, size: number, type: string, data: string}>} null when the file is text
 */
const readBinary = async(path, name) => {
    const {size} = await stat(path);
    const start = await readStart(path, Math.min(size, MAX_BINARY_SIZE));
    const binary = isBinary(start, size > start.length);
    if (!binary && !BINARY_NAME.test(name)) {
        return null;
    }
    return {text: binary ? '' : start.toString('utf8'), size, type: 'application/octet-stream', data: start.toString('base64')};
};

/**
 * Whether an input file still has the bytes it was given with.
 *
 * @param {string} path
 * @param {string|Buffer|undefined} given undefined: no input file of this name
 * @returns {Promise<boolean>}
 */
const unchanged = async(path, given) => {
    if (given === undefined) {
        return false;
    }
    const bytes = Buffer.from(given);
    return (await stat(path)).size === bytes.length && (await readStart(path, bytes.length)).equals(bytes);
};

/**
 * Return regular files in dir (not in its folders) that were created or changed relative to given, sorted by name. A PNG image has a type and
 * data (base64, see readPng), an SVG image only when its text is cut: else the text is the image. An image that is too
 * large has a type and no data. A binary file (see readBinary) has the type application/octet-stream and data, only for a
 * client that asks for them: an older one takes a file with an unknown type for an image that is too large.
 *
 * @param {string} dir
 * @param {Map<string, string|Buffer>} given
 * @param {boolean} [binary] the client knows binary files
 * @returns {Promise<Array<{name: string, text: string, size: number, type?: string, data?: string}>>}
 */
export const readChangedFiles = async(dir, given, binary = false) => {
    const entries = await readdir(dir, {withFileTypes: true});
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const out = [];
    let room = MAX_IMAGES_TOTAL;
    for (const entry of entries) {
        if (!entry.isFile() || out.length >= MAX_OUTPUT_FILES) {
            continue;
        }
        try {
            const path = join(dir, entry.name);
            if (await unchanged(path, given.get(entry.name))) {
                continue;
            }
            const png = await readPng(path, room);
            if (png) {
                room -= png.data ? png.size : 0;
                out.push({name: entry.name, ...png});
                continue;
            }
            const bytes = binary ? await readBinary(path, entry.name) : null;
            if (bytes) {
                out.push({name: entry.name, ...bytes});
                continue;
            }
            const {text, size} = await readLimitedText(path);
            const file = {name: entry.name, text, size};
            if (size > text.length && /\.svg$/i.test(entry.name)) {
                file.type = 'image/svg+xml';
                const length = (await stat(path)).size;
                if (length <= Math.min(MAX_IMAGE_SIZE, room)) {
                    file.data = (await readStart(path, length)).toString('base64');
                    room -= length;
                }
            }
            out.push(file);
        } catch {
            // Skip unreadable entries.
        }
    }
    return out;
};

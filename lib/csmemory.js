// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * The objects of a paused C# program with their identity, for the memory view (runner 0.43.0): the variables are given to
 * CodeLabRunner.Memory, a class compiled into the program for Step (csharp-debugger/CodeLabMemory.cs).
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import {readFileSync} from 'node:fs';

/** Name of the class file in the folder of the program. */
export const MEMORY_FILE = 'codelab-memory.cs';

/** The class. */
export const MEMORY_CODE = readFileSync(new URL('../csharp-debugger/CodeLabMemory.cs', import.meta.url), 'utf8');

/** Type of the parameter of Main without arguments: no object to look at. */
export const EMPTY = '{}';

/** Most variables given at one stop, innermost frames first; the others keep their text. */
const MAX_VARIABLES = 60;

/** Element types whose arrays have a method of their own in the class. */
const PLAIN = new Set(['int', 'long', 'double', 'string', 'bool', 'char', 'float', 'decimal', 'byte', 'object']);

/** A variable of the program (this too), and a type netcoredbg can read in <...>. */
const NAME = /^[\p{L}_][\p{L}\p{N}_]*$/u;
const TYPE = /^[\p{L}_][\p{L}\p{N}_.]*(?:<[\p{L}\p{N}_.<>, ]*>)?$/u;

/**
 * The call that gives a variable of a type to the helper, or null when netcoredbg cannot make it.
 *
 * @param {string} name
 * @param {string} type as netcoredbg names it: Node, System.Collections.Generic.List<int>, int[], int[,], Node[][]
 * @returns {?string}
 */
export const addCall = (name, type) => {
    if (!NAME.test(name)) {
        return null;
    }
    const form = /(?:\[,*\])+$/.exec(type)?.[0] ?? '';
    const method = {'': 'Add', '[]': 'Add1', '[,]': 'Add2', '[][]': 'Add3', '[][][]': 'Add4'}[form];
    const element = type.slice(0, type.length - form.length);
    if (method && form && PLAIN.has(element)) {
        return `CodeLabRunner.Memory.Array(${name})`;
    }
    return method && TYPE.test(element) ? `CodeLabRunner.Memory.${method}<${element}>(${name})` : null;
};

/**
 * The text of a string value of netcoredbg ("..." with escapes), or null.
 *
 * @param {?string} value
 * @returns {?string}
 */
const unquote = (value) => {
    try {
        const text = JSON.parse(value);
        return typeof text === 'string' ? text : null;
    } catch {
        return null;
    }
};

/**
 * The objects of the variables of the frames.
 *
 * @param {import('./csvalues.js').CsValues} values reader of this stop
 * @param {Array<{level: number, objects: Map<string, ?string>}>} frames innermost first; objects: the variables that hold
 *     an object, name: type (null when it was not read yet)
 * @returns {Promise<?{refs: Array<Object<string, Object>>, heap: Object<string, Object>}>} the reference of each variable
 *     by frame (a variable that is not there has only its text), or null
 */
export const csharpMemory = async(values, frames) => {
    const read = (expression, level) => {
        values.budget = Math.max(values.budget, 1);
        return values.create(expression, level);
    };
    const call = async(expression, level) => unquote((await read(expression, level))?.value);
    let left = MAX_VARIABLES;
    const refs = [];
    for (const frame of frames) {
        const own = {};
        for (const [name, type] of frame.objects) {
            if (type === EMPTY) {
                own[name] = {v: '{}'};
                continue;
            }
            if (left <= 0) {
                break;
            }
            left--;
            const expression = addCall(name, type ?? (await read(name, frame.level))?.type ?? '');
            if (expression) {
                const ref = await call(expression, frame.level);
                if (ref) {
                    own[name] = JSON.parse(ref);
                }
            }
        }
        refs.push(own);
    }
    if (left === MAX_VARIABLES) {
        return {refs, heap: {}};
    }
    const heap = await call('CodeLabRunner.Memory.Take()', frames[0].level);
    return heap ? {refs, heap: JSON.parse(heap)} : null;
};

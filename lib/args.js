// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * Command line arguments of a program (argv in C and C++, args of Main in Java and C#, sys.argv in Python, ...):
 * validation, and quoting for the shell commands of the debuggers.
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/** At most this many arguments per run (matches tiny_codelab). */
export const MAX_ARGS = 16;

/** At most this many characters per argument (matches tiny_codelab). */
export const MAX_ARG_LENGTH = 256;

/**
 * Validate the command line arguments of a request: an array of strings without NUL characters.
 *
 * @param {unknown} args undefined or null means none
 * @param {string} lang the language: SQL has no program arguments
 * @returns {{ok: true, args: string[]}|{ok: false, error: string}}
 */
export const normalizeArgs = (args, lang) => {
    if (args === undefined || args === null || (Array.isArray(args) && args.length === 0)) {
        return {ok: true, args: []};
    }
    if (lang === 'mysql') {
        return {ok: false, error: 'SQL has no command line arguments.'};
    }
    if (!Array.isArray(args) || args.length > MAX_ARGS) {
        return {ok: false, error: `At most ${MAX_ARGS} command line arguments, as a list.`};
    }
    for (const arg of args) {
        if (typeof arg !== 'string' || arg.length > MAX_ARG_LENGTH || arg.includes('\0')) {
            return {ok: false, error: `Each command line argument is text of at most ${MAX_ARG_LENGTH} characters.`};
        }
    }
    return {ok: true, args: [...args]};
};

/**
 * Quote one argument for /bin/sh: in single quotes, a single quote written as '\''.
 *
 * @param {string} arg
 * @returns {string}
 */
export const shellQuote = (arg) => `'${arg.replaceAll('\'', '\'\\\'\'')}'`;

/**
 * The arguments as the tail of a shell command line, each one quoted, with a leading space; empty without arguments.
 *
 * @param {string[]} args
 * @returns {string}
 */
export const shellTail = (args) => args.map((arg) => ` ${shellQuote(arg)}`).join('');

/**
 * Escape text for the quoted string of a gdb machine interface command.
 *
 * @param {string} text
 * @returns {string}
 */
export const miEscape = (text) => text.replaceAll('\\', '\\\\').replaceAll('"', '\\"');

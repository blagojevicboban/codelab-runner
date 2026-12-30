// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * C# with a database (ADO.NET): a program with sqlSetup gets a MariaDB database of its own (lib/mysql.js), prepared by
 * that SQL, and its connection string in the environment variable CODELAB_DB. The library is MySqlConnector, published
 * with the C# analyzer (roslyn/publish/adonet: net471 for Run and grading on Mono, net8.0 for Step on .NET). The sandbox
 * has no network; the program reaches MariaDB through its socket.
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import {existsSync, readdirSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {mysqlConfigured, mysqlSocket} from './mysql.js';

/** Where the folder of the library is in the sandbox. */
export const ADONET_PLACE = '/adonet';

const ADONET_DIR = join(dirname(dirname(fileURLToPath(import.meta.url))), 'roslyn', 'publish', 'adonet');

/** The class library of Mono (package libmono-system-data4.0-cil adds System.Data and System.Transactions). */
const MONO_DIR = '/usr/lib/mono/4.5';

/** Connections of a program: up to four of its own, and one for the watchdog of the database. */
export const PROGRAM_CONNECTIONS = 5;

/** What a program or one of its files names when it needs the references of ADO.NET. */
const USES = /\b(?:System\s*\.\s*Data|MySqlConnector)\b/;

/**
 * Whether a C# program uses ADO.NET: only then is it compiled with its libraries, so other programs stay as they were.
 *
 * @param {string} code
 * @param {Array<{name: string, text: string}>} [files]
 * @returns {boolean}
 */
export const usesAdoNet = (code, files = []) => USES.test(code)
    || files.some((f) => /\.cs$/i.test(f.name) && USES.test(f.text || ''));

/**
 * The folder with MySqlConnector and what it needs, '' when it was not published.
 *
 * @param {string} framework net471 (Mono) or net8.0 (Step)
 * @returns {string}
 */
export const adoNetDir = (framework) => {
    const dir = join(ADONET_DIR, framework);
    return existsSync(join(dir, 'MySqlConnector.dll')) ? dir : '';
};

/**
 * Whether Mono has System.Data and System.Transactions.
 *
 * @returns {boolean}
 */
export const monoDataAvailable = () => ['System.Data.dll', 'System.Transactions.dll']
    .every((name) => existsSync(join(MONO_DIR, name)));

/**
 * What mcs and mono need for a program with ADO.NET: the references, the environment and the folder to mount. Without
 * the package of Mono nothing is added, and the compiler says what is missing.
 *
 * @returns {{refs: string[], env: Object<string, string>, binds: Array<string[]>}}
 */
export const monoAdoNet = () => {
    if (!monoDataAvailable()) {
        return {refs: [], env: {}, binds: []};
    }
    const dir = adoNetDir('net471');
    return dir ? {refs: ['-r:System.Data.dll', `-lib:${ADONET_PLACE}`, '-r:MySqlConnector.dll'],
        env: {MONO_PATH: ADONET_PLACE}, binds: [[dir, ADONET_PLACE]]}
        : {refs: ['-r:System.Data.dll'], env: {}, binds: []};
};

/**
 * The libraries of Step (.NET 8, which has System.Data itself): files copied beside the compiled program, where .NET
 * looks for them.
 *
 * @returns {Array<{name: string, path: string}>}
 */
export const dotnetAdoNet = () => {
    const dir = adoNetDir('net8.0');
    return dir ? readdirSync(dir).filter((n) => n.endsWith('.dll')).map((name) => ({name, path: join(dir, name)})) : [];
};

/**
 * Whether C# programs can have a database on this server.
 *
 * @returns {boolean}
 */
export const csharpDatabaseAvailable = () => mysqlConfigured() && monoDataAvailable() && adoNetDir('net471') !== '';

/**
 * Check the field sqlSetup of a request: with it, also when it is empty, a C# program gets a database.
 *
 * @param {*} sqlSetup
 * @param {string} lang
 * @param {number} max largest length
 * @returns {{ok: boolean, wanted: boolean, error: string}}
 */
export const checkSqlSetup = (sqlSetup, lang, max) => {
    if (sqlSetup === undefined || sqlSetup === null) {
        return {ok: true, wanted: false, error: ''};
    }
    const refuse = (error) => ({ok: false, wanted: false, error});
    if (lang !== 'csharp') {
        return refuse('A database for the program is only for C#.');
    }
    if (typeof sqlSetup !== 'string' || sqlSetup.length > max) {
        return refuse('The SQL setup is not valid.');
    }
    return csharpDatabaseAvailable() ? {ok: true, wanted: true, error: ''}
        : refuse('C# with a database is not set up on this server.');
};

/**
 * What a program with a database gets when it starts: the connection string and the folder of the socket. TLS is off:
 * the connection does not leave the computer, and under Mono an ended TLS connection hides the message of MariaDB
 * (a wrong password, for example).
 *
 * @param {import('./mysql.js').SessionDatabase} database
 * @returns {{env: Object<string, string>, binds: string[]}}
 */
export const databaseAccess = (database) => ({
    env: {CODELAB_DB: `Server=${mysqlSocket()};Protocol=unix;Database=${database.name};User ID=${database.name};` +
        `Password=${database.password};SslMode=None`},
    binds: [dirname(mysqlSocket())],
});

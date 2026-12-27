// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * Copies the grader of filter_netlab, and the modules of the simulator it imports, into vendor/netlab/src.
 *
 * The plugin imports its modules the Moodle way (without .js); the extension is added here, nothing else is changed. Run
 * it after a release of filter_netlab that changes the simulator or adds a kind of check, so that the server gives the
 * same grade as the browser:
 *
 *     node vendor/netlab/update.mjs ../moodle-filter_netlab
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import {mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, join, posix} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const plugin = process.argv[2] || join(here, '..', '..', '..', 'moodle-filter_netlab');
const release = readFileSync(join(plugin, 'version.php'), 'utf8').match(/\$plugin->release\s*=\s*'([^']+)'/)[1];
const out = join(here, 'src');

const files = new Map();
const add = (path) => {
    if (files.has(path)) {
        return;
    }
    const wanted = [];
    const code = readFileSync(join(plugin, 'amd', 'src', path), 'utf8').replace(/\r\n/g, '\n')
        .replace(/(\bfrom\s+')(\.{1,2}\/[^'\n]+)(';)/g, (all, before, name, after) => {
            const file = /\.js$/.test(name) ? name : `${name}.js`;
            wanted.push(posix.join(posix.dirname(path), file));
            return `${before}${file}${after}`;
        });
    files.set(path, code);
    wanted.forEach(add);
};
add('grader-lazy.js');

rmSync(out, {recursive: true, force: true});
for (const [path, code] of files) {
    mkdirSync(dirname(join(out, path)), {recursive: true});
    writeFileSync(join(out, path), code);
}
writeFileSync(join(here, 'VERSION'), `${release}\n`);
console.log(`${files.size} modules of filter_netlab ${release}`);

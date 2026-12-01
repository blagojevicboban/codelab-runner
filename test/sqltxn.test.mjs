// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * Tests of the output of the panes of an SQL transaction session (lib/sqltxn.js), with the output of mariadb -vv as
 * MariaDB 11.4 writes it.
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PaneOutput, withMarker} from '../lib/sqltxn.js';

const MARKER = (n) => `--------------\nSELECT 'CODELAB-END-${n}' AS codelab_end\n--------------\n\n` +
    '+---------------+\n| codelab_end   |\n+---------------+\n' + `| CODELAB-END-${n} |\n` +
    '+---------------+\n1 row in set (0.000 sec)\n\n';
const UPDATE = '--------------\nUPDATE t SET n = 2 WHERE id = 1\n--------------\n\nQuery OK, 1 row affected (0.001 sec)\n' +
    'Rows matched: 1  Changed: 1  Warnings: 0\n\n';

test('the marker goes after the code, with a semicolon when the code has none', () => {
    assert.equal(withMarker('BEGIN', 1), "BEGIN;\nSELECT 'CODELAB-END-1' AS codelab_end;\n");
    assert.equal(withMarker('COMMIT;\n\n', 2), "COMMIT;\nSELECT 'CODELAB-END-2' AS codelab_end;\n");
});

test('the text goes on and the marker becomes done, also when it comes in small pieces', () => {
    for (const size of [1, 7, 64, 10000]) {
        let text = '';
        const done = [];
        const pane = new PaneOutput((t) => (text += t), (n) => done.push(n));
        const all = UPDATE + MARKER(1) + UPDATE + MARKER(2);
        for (let i = 0; i < all.length; i += size) {
            pane.push(all.slice(i, i + size));
        }
        assert.equal(text, UPDATE + UPDATE, `size ${size}`);
        assert.deepEqual(done, [1, 2], `size ${size}`);
    }
});

test('a statement that waits for a lock: its echo is shown, the pane is not done until the marker comes', () => {
    let text = '';
    const done = [];
    const pane = new PaneOutput((t) => (text += t), (n) => done.push(n));
    pane.push(UPDATE.slice(0, UPDATE.indexOf('Query OK')));
    assert.ok(text.includes('UPDATE t SET n = 2'));
    assert.deepEqual(done, []);
    pane.push(UPDATE.slice(UPDATE.indexOf('Query OK')) + MARKER(3));
    assert.deepEqual(done, [3]);
});

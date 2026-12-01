// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * SQL with two sessions on one database (transactions): each pane (A and B) is a mariadb client that stays open. A
 * marker statement after the code of each request tells when the request is done: while a statement waits for a lock,
 * the marker waits too, so the pane is "busy" until the lock is released. The marker and its output are cut from what
 * the client sees.
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

/** Seconds a statement may run in a transaction session (a statement may wait for the lock of the other pane). */
export const TXN_STATEMENT_SECONDS = Number(process.env.CODELAB_TXN_STATEMENT_SECONDS || 60);

/** Seconds a statement waits for a lock before MariaDB gives up (error 1205). */
export const TXN_LOCK_SECONDS = Number(process.env.CODELAB_TXN_LOCK_SECONDS || 20);

/** Seconds a transaction session lasts. */
export const TXN_SECONDS = Number(process.env.CODELAB_TXN_SECONDS || 900);

/** The names of the panes. */
export const PANES = ['A', 'B'];

/** The echo of the marker statement by mariadb -vv. */
const MARKER_ECHO = "--------------\nSELECT 'CODELAB-END-";

/** The whole output of the marker statement: its echo and its one-row table. */
const MARKER_BLOCK = new RegExp('^-{14}\\nSELECT \'CODELAB-END-(\\d+)\' AS codelab_end\\n-{14}\\n\\n' +
    '\\+[-+]+\\+\\n\\|[^\\n]*\\n\\+[-+]+\\+\\n\\|[^\\n]*\\n\\+[-+]+\\+\\n\\d+ rows? in set[^\\n]*\\n\\n');

/**
 * The code of a request with the marker statement after it.
 *
 * @param {string} code
 * @param {number} n number of the request
 * @returns {string}
 */
export const withMarker = (code, n) => {
    let text = String(code).replace(/\s+$/, '');
    if (!text.endsWith(';')) {
        text += ';';
    }
    return `${text}\nSELECT 'CODELAB-END-${n}' AS codelab_end;\n`;
};

/**
 * The output of one pane: the text goes on as it comes, the marker of each request becomes a "done".
 */
export class PaneOutput {
    /**
     * @param {function(string): void} onText
     * @param {function(number): void} onDone
     */
    constructor(onText, onDone) {
        this.onText = onText;
        this.onDone = onDone;
        this.buffer = '';
    }

    /**
     * A piece of the output of the client.
     *
     * @param {string} chunk
     */
    push(chunk) {
        this.buffer += chunk;
        for (;;) {
            const at = this.buffer.indexOf(MARKER_ECHO);
            if (at < 0) {
                // Keep an end that may be the start of the marker.
                let keep = 0;
                for (let k = Math.min(MARKER_ECHO.length - 1, this.buffer.length); k > 0; k--) {
                    if (MARKER_ECHO.startsWith(this.buffer.slice(-k))) {
                        keep = k;
                        break;
                    }
                }
                this.emit(this.buffer.length - keep);
                return;
            }
            this.emit(at);
            const block = this.buffer.match(MARKER_BLOCK);
            if (!block) {
                // The rest of the marker has not come yet.
                return;
            }
            this.buffer = this.buffer.slice(block[0].length);
            this.onDone(Number(block[1]));
        }
    }

    /**
     * Send the first characters of the buffer as text.
     *
     * @param {number} length
     */
    emit(length) {
        if (length > 0) {
            this.onText(this.buffer.slice(0, length));
            this.buffer = this.buffer.slice(length);
        }
    }
}

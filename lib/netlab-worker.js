// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

/**
 * The thread that simulates one NetLab topology (started by lib/netlab.js, ended after its answer).
 *
 * It says "ready" when the simulator is loaded: a failure before that is a fault of the server, a failure after it
 * comes from the topology.
 *
 * @copyright  2026 Boban Blagojević
 * @license    http://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
import {parentPort} from 'node:worker_threads';
import {gradeTopology} from '../vendor/netlab/src/grader-lazy.js';

parentPort.once('message', ({topology, tests}) => {
    parentPort.postMessage({results: gradeTopology(topology, tests).results
        .map(({passed, detail}) => ({passed: passed === true, detail: String(detail ?? '')}))});
});
parentPort.postMessage({ready: true});

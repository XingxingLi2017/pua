'use strict';
let exitCode = 0;
try { exitCode = require('./pua-common.js').postToolFailure(); } catch { exitCode = 0; }
process.exit(exitCode === 2 ? 2 : 0);

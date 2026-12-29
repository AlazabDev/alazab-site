'use strict';
require('./smoke-test').main().catch(e=>{ console.error(e.message); process.exitCode=1; });

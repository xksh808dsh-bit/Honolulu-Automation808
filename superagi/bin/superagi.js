#!/usr/bin/env node
'use strict';
require('../src/cli').main(process.argv.slice(2)).catch((err) => {
  console.error('\n[superagi] fatal:', err && err.stack ? err.stack : err);
  process.exit(1);
});

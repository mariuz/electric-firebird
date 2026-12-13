'use strict';

const path = require('node:path');

const glueFilename = 'firebird-embedded.js';
const wasmFilename = 'firebird-embedded.wasm';
const gluePath = path.join(__dirname, 'wasm', glueFilename);
const wasmPath = path.join(__dirname, 'wasm', wasmFilename);

function loadFactory() {
  return require('./wasm/firebird-embedded.js');
}

module.exports = {
  variant: 'mt',
  threads: true,
  glueFilename,
  wasmFilename,
  gluePath,
  wasmPath,
  loadFactory,
};

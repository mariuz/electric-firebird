'use strict';

const path = require('node:path');

const glueFilename = 'firebird-embedded-st.js';
const wasmFilename = 'firebird-embedded-st.wasm';
const gluePath = path.join(__dirname, 'wasm', glueFilename);
const wasmPath = path.join(__dirname, 'wasm', wasmFilename);

function loadFactory() {
  return require('./wasm/firebird-embedded-st.js');
}

module.exports = {
  variant: 'st',
  threads: false,
  glueFilename,
  wasmFilename,
  gluePath,
  wasmPath,
  loadFactory,
};

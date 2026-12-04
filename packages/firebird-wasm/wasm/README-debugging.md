# Debugging the WASM build

## Getting a useful stack trace

The release build strips names and inlines aggressively, so a trap reports
little more than "function signature mismatch". Rebuild with assertions:

```bash
source third_party/emsdk/emsdk_env.sh
cd packages/firebird-wasm/wasm
emcmake cmake -B build -S . \
  -DFIREBIRD_SRC="$PWD/firebird-src" \
  -DFB_EPP_GENERATED_DIR="$PWD/build-native-config/epp-generated" \
  -DFB_WASM_DEBUG=ON
cmake --build build -j$(nproc)
```

`FB_WASM_DEBUG` adds `-sASSERTIONS=2`, `--profiling-funcs` (function names in
traces) and `-g`.

Line numbers need DWARF, which is far too large for the whole engine. Name
just the files under investigation:

```bash
emcmake cmake -B build -S . ... -DFB_WASM_DEBUG=ON \
  -DFB_WASM_DEBUG_SOURCES="$PWD/firebird-src/src/jrd/jrd.cpp;$PWD/firebird-src/src/jrd/Database.cpp"
```

Then map a trap address from the stack trace to a source line:

```bash
emsymbolizer -s dwarf build/firebird-embedded.wasm 0x1c4d36
```

It prints the full inline chain, innermost first.

## A debug build in one step

```bash
source third_party/emsdk/emsdk_env.sh
cd packages/firebird-wasm/wasm
./build.sh --variant single --debug      # or --variant threads, or both
```

`--debug` builds with `FB_WASM_DEBUG=ON` and `FB_WASM_SANITIZE=safe-heap-wasm` into
build trees of its own (`build-debug`, `build-st-debug`), so the release build's objects
stay as they are, and writes to `dist/wasm-debug/`. The engine there is a drop-in for the
release one, about 32 MB of `.wasm` against 9.4, with function names in stack traces and
every load and store checked: an out-of-bounds or null access stops with a message at the
instruction that made it, instead of trapping wherever the bad pointer leads.

`safe-heap-wasm` is `SAFE_HEAP=2`, not `safe-heap`'s `SAFE_HEAP=1`. The stricter level
also traps on misaligned accesses, and the engine makes one while it starts
(`Aborted(alignment fault)` before the first query), so `SAFE_HEAP=1` never gets
further. A misaligned access is legal in WebAssembly, only slower, so the bounds-only level
is the one that can find a memory-safety bug.



The artifact runs under Node (`ENVIRONMENT` includes `node`), which iterates
far faster than Playwright:

```js
const createFirebirdModule = require('./build/firebird-embedded.js');
const mod = await createFirebirdModule();
console.log(mod._fb_init());          // 0 = ok
// _fb_last_error() carries the engine's own message
```

## Which threads the engine starts

`./trace-threads.sh` relinks the existing `build/` tree with function names
into `build-trace/` (half a minute, no recompile), makes the glue log a stack
at every `pthread_create`, and prints the threads each C API call starts,
once per `firebird.conf` given:

```bash
./trace-threads.sh "" "GCPolicy = cooperative"
```

This build reads `firebird.conf` from `/usr/local/firebird/` (`FB_PREFIX`),
not from `$FIREBIRD`; the script writes it there in MEMFS before `fb_init`.
What the trace found is in `docs/plans/sab-free-build.md`.

## Known WASM-hostile constructs

- `invoke()` in `fun.epp` (legacy UDF dispatch) calls function pointers of
  varying arity. This makes `-sEMULATE_FUNCTION_POINTER_CASTS=1` fail Binaryen
  validation, so that flag is not usable as a blanket workaround. UDFs are
  meaningless in a browser and the path is a candidate for exclusion.
- `autoconfig.h` is generated for the 64-bit host and then patched for the
  32-bit target (`SIZEOF_LONG` 8 → 4, among others). Size and alignment
  assumptions that survive that patch are a plausible source of memory
  corruption.

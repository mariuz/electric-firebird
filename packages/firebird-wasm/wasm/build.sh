#!/usr/bin/env bash
# build.sh – Build Firebird Embedded as a WASM module via Emscripten
#
# Usage:
#   ./build.sh [--firebird-src <path>] [--output <dir>] [--variant all|threads|single] [--debug]
#
#   --variant threads  firebird-embedded.{js,wasm}: pthreads over Web Workers,
#                      needs SharedArrayBuffer (cross-origin isolation)
#   --variant single   firebird-embedded-st.{js,wasm}: no threads, a plain
#                      ArrayBuffer heap (FB_WASM_THREADS=OFF)
#   --variant all      both (the default)
#   --debug            a build to find a trap with: Emscripten's assertions, function names in
#                      stack traces, and SAFE_HEAP=2 (every load and store checked: an out-of-bounds
#                      or null access stops at the instruction that made it, not wherever it lands;
#                      misaligned ones, legal in WebAssembly, pass – the engine makes one at start). Its
#                      own build trees (build-debug, build-st-debug), so the release build's
#                      objects stay as they are, and dist/wasm-debug unless --output says else.
#                      Larger and slower than the release build; not for shipping.
#
# Requirements:
#   - Emscripten SDK (emsdk) must be activated  (source emsdk_env.sh)
#   - git, cmake ≥ 3.20, make / ninja
#   - A host C++ compiler (gcc/clang) for the native bootstrap step
#
# The script will:
#   1. Initialise the Firebird git submodule (tracks upstream master)
#   2. Apply WASM / ICU patches from wasm/patches/
#   3. Bootstrap Firebird: run a native cmake configure to generate autoconfig.h
#   4. Build the btyacc parser generator and run it to produce parse.h/parse.cpp
#   5. Run the Emscripten CMake build
#   6. Copy the resulting .wasm + .js artefacts to the output directory

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../.." && pwd)"
FIREBIRD_SRC="${SCRIPT_DIR}/firebird-src"
OUTPUT_DIR="${SCRIPT_DIR}/../dist/wasm"
PATCHES_DIR="${SCRIPT_DIR}/patches"
VARIANT="all"
FB_GIT_REF="${FB_GIT_REF:-}"
DEBUG=0
OUTPUT_SET=0

# ── Parse arguments ──────────────────────────────────────────────────────────
while [[ $# -gt 0 ]]; do
  case "$1" in
    --firebird-src) FIREBIRD_SRC="$2"; shift 2 ;;
    --output)       OUTPUT_DIR="$2"; OUTPUT_SET=1; shift 2 ;;
    --debug)        DEBUG=1;           shift ;;
    --variant)      VARIANT="$2";      shift 2 ;;
    --firebird-ref) FB_GIT_REF="$2";   shift 2 ;;
    -h|--help)
      echo "Usage: $0 [--firebird-src <path>] [--firebird-ref <ref>] [--output <dir>] [--variant all|threads|single] [--debug]"
      exit 0
      ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done
case "${VARIANT}" in
  all|threads|single) ;;
  *) echo "Unknown variant: ${VARIANT} (all, threads or single)" >&2; exit 1 ;;
esac
# (--debug: build trees of its own, and its own output unless one was named)
BUILD_SUFFIX=""
DEBUG_CMAKE_ARGS=()
if [[ "${DEBUG}" == "1" ]]; then
  BUILD_SUFFIX="-debug"
  DEBUG_CMAKE_ARGS=(-DFB_WASM_DEBUG=ON -DFB_WASM_SANITIZE=safe-heap-wasm)
  if [[ "${OUTPUT_SET}" == "0" ]]; then OUTPUT_DIR="${SCRIPT_DIR}/../dist/wasm-debug"; fi
fi

# ── Verify Emscripten ────────────────────────────────────────────────────────
if ! command -v emcc &>/dev/null; then
  echo "Error: emcc not found. Activate Emscripten SDK first:" >&2
  echo "  source <emsdk>/emsdk_env.sh" >&2
  exit 1
fi

echo "Using Emscripten: $(emcc --version | head -1)"

# ── Verify the host's ICU headers ────────────────────────────────────────────
# The native bootstrap (gpre_boot, below) compiles Firebird's unicode_util.cpp with the host
# compiler, which needs ICU's headers.  Without them the build used to die deep inside that compile
# with "unicode/ucnv.h: No such file"; say what is missing before spending minutes on the rest.
if [[ ! -f /usr/include/unicode/ucnv.h ]]; then
  echo "Error: the host's ICU headers are missing (/usr/include/unicode/ucnv.h)." >&2
  echo "       The native bootstrap compiles Firebird's unicode support with the host compiler." >&2
  echo "       Install them: apt-get install libicu-dev (Debian/Ubuntu), dnf install libicu-devel," >&2
  echo "       brew install icu4c (and point ICU_INCLUDE_DIR at its include directory)." >&2
  exit 1
fi

# ── Verify the Emscripten version ────────────────────────────────────────────
# The toolchain version is not a detail here.  CI once built against a
# different Emscripten from the vendored one and produced an artifact that
# compiled and linked cleanly, passed every check that did not touch the
# engine, and then aborted inside fb_create_database.  A mismatch does not
# announce itself at build time, so it is checked here instead.
EMSDK_VERSION_FILE="${SCRIPT_DIR}/emsdk-version.txt"
if [[ -f "${EMSDK_VERSION_FILE}" ]]; then
  EXPECTED_EMSDK="$(tr -d '[:space:]' < "${EMSDK_VERSION_FILE}")"
  ACTUAL_EMSDK="$(emcc --version | head -1 | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)"

  if [[ "${ACTUAL_EMSDK}" != "${EXPECTED_EMSDK}" ]]; then
    if [[ "${FB_WASM_ALLOW_EMSDK_MISMATCH:-0}" == "1" ]]; then
      echo "Warning: Emscripten ${ACTUAL_EMSDK} != pinned ${EXPECTED_EMSDK};" >&2
      echo "         continuing because FB_WASM_ALLOW_EMSDK_MISMATCH=1." >&2
    else
      echo "Error: Emscripten ${ACTUAL_EMSDK} does not match the pinned" >&2
      echo "       version ${EXPECTED_EMSDK} (${EMSDK_VERSION_FILE})." >&2
      echo >&2
      echo "       Use the vendored SDK:" >&2
      echo "         cd third_party/emsdk" >&2
      echo "         ./emsdk install ${EXPECTED_EMSDK}" >&2
      echo "         ./emsdk activate ${EXPECTED_EMSDK}" >&2
      echo "         source ./emsdk_env.sh" >&2
      echo >&2
      echo "       Or set FB_WASM_ALLOW_EMSDK_MISMATCH=1 to build anyway." >&2
      exit 1
    fi
  fi
fi

# ── Initialise Firebird submodule if needed ──────────────────────────────────
if [[ ! -d "${FIREBIRD_SRC}/src" ]]; then
  echo "Initialising Firebird submodule…"
  git -C "${REPO_ROOT}" submodule update --init --depth 1 \
    packages/firebird-wasm/wasm/firebird-src
fi

# ── Resolve & checkout optional --firebird-ref / FB_GIT_REF ──────────────────
# Supports building against either Firebird 6.0 (master, ODS 14.0) or
# Firebird 5.0 LTS (v5.0-release / B5_0_Release, ODS 13.1).
if [[ -n "${FB_GIT_REF}" ]]; then
  case "${FB_GIT_REF}" in
    5|5.0|v5.0|B5_0_Release|v5.0-release) FB_GIT_REF="v5.0-release" ;;
    6|6.0|v6.0|master)                    FB_GIT_REF="master" ;;
  esac
  LAST_REF_FILE="${FIREBIRD_SRC}/.wasm-firebird-ref"
  LAST_REF="$(cat "${LAST_REF_FILE}" 2>/dev/null || true)"
  if [[ "${LAST_REF}" != "${FB_GIT_REF}" ]]; then
    echo "Switching Firebird source tree to ref '${FB_GIT_REF}'…"
    rm -f "${FIREBIRD_SRC}/.wasm-patches-applied"
    git -C "${FIREBIRD_SRC}" checkout -- . 2>/dev/null || true
    git -C "${FIREBIRD_SRC}" clean -fd 2>/dev/null || true
    git -C "${FIREBIRD_SRC}" fetch --depth 1 origin "${FB_GIT_REF}"
    git -C "${FIREBIRD_SRC}" checkout --detach FETCH_HEAD
    echo "${FB_GIT_REF}" > "${LAST_REF_FILE}"
  fi
fi

# Detect Firebird major version (5 for v5.0-release, 6 for master).
FB_MAJOR_VER="6"
if [[ -f "${FIREBIRD_SRC}/src/misc/writeBuildNum.sh" ]]; then
  FB_MAJOR_VER="$(grep -E '^MajorVer=[0-9]+' "${FIREBIRD_SRC}/src/misc/writeBuildNum.sh" | head -1 | cut -d= -f2 || echo 6)"
fi
FB_HEAD_SHA="$(git -C "${FIREBIRD_SRC}" rev-parse HEAD 2>/dev/null || echo unknown)"
echo "Targeting Firebird ${FB_MAJOR_VER}.x (HEAD=${FB_HEAD_SHA})"

# If the checked-out Firebird revision changed since the last build, invalidate
# native bootstrap and Emscripten object directories so 5.0 and 6.0 artifacts
# never mix.
HEAD_STAMP_FILE="${SCRIPT_DIR}/build-native-config/.firebird-head"
if [[ -f "${HEAD_STAMP_FILE}" && "$(cat "${HEAD_STAMP_FILE}" 2>/dev/null || true)" != "${FB_HEAD_SHA}" ]]; then
  echo "Firebird HEAD changed ($(cat "${HEAD_STAMP_FILE}") -> ${FB_HEAD_SHA}); cleaning build caches…"
  rm -rf "${SCRIPT_DIR}/build-native-config" "${SCRIPT_DIR}/build-epp-cache" \
         "${SCRIPT_DIR}/build" "${SCRIPT_DIR}/build-st" "${SCRIPT_DIR}/build-debug" "${SCRIPT_DIR}/build-st-debug"
fi

# ── Apply WASM / ICU patches ────────────────────────────────────────────────
# Patches in wasm/patches/ modify the Firebird source so it can be compiled
# with ICU support and loaded as a static library under Emscripten/WASM.
# Each patch is applied once; a marker file tracks what has already been
# applied so that re-running the build is idempotent.
# Validate every patch file first, whether or not they have been applied.
#
# A patch with more than one "diff --git" line for the same file is malformed,
# and git rejects the whole thing as "patch with only garbage". It happens when
# a patch is regenerated by concatenating a prose header onto a fresh
# `git diff` with the header cut a line or two late, taking the start of the
# old diff with it. That has now happened twice.
#
# Deliberately outside the marker check below: a tree that already has the
# patches applied skips them entirely, so a malformed file stays invisible
# locally and fails only on a clean checkout — which is to say, only in CI.
for p in "${PATCHES_DIR}"/00*.patch; do
  [[ -f "$p" ]] || continue
  headers=$(grep -c "^diff --git" "$p" || true)
  distinct=$(grep "^diff --git" "$p" | sort -u | wc -l)
  if (( headers > distinct )); then
    echo "Error: $(basename "$p") repeats a 'diff --git' header ($headers lines, $distinct distinct)." >&2
    echo "       git will reject it as \"patch with only garbage\"." >&2
    echo "       Regenerate with the prose header cut at the FIRST 'diff --git'," >&2
    echo "       followed by the output of git diff." >&2
    exit 1
  fi
done

PATCH_MARKER="${FIREBIRD_SRC}/.wasm-patches-applied"
if [[ ! -f "${PATCH_MARKER}" ]]; then
  echo "Applying WASM / ICU patches…"
  for p in "${PATCHES_DIR}"/00*.patch; do
    [[ -f "$p" ]] || continue
    patch_file="$p"
    if [[ -f "${PATCHES_DIR}/v${FB_MAJOR_VER}.0/$(basename "$p")" ]]; then
      patch_file="${PATCHES_DIR}/v${FB_MAJOR_VER}.0/$(basename "$p")"
    fi
    echo "  → $(basename "${patch_file}")"


    if git -C "${FIREBIRD_SRC}" apply --whitespace=nowarn "${patch_file}" 2>/dev/null || \
       git -C "${FIREBIRD_SRC}" apply -C1 --whitespace=nowarn "${patch_file}" 2>/dev/null; then
      continue
    fi

    # Already applied?  `git apply --reverse --check` succeeding means the
    # change is present, which is fine on a re-run.
    if git -C "${FIREBIRD_SRC}" apply --reverse --check -C1 "${patch_file}" 2>/dev/null; then
      echo "    (already applied)"
      continue
    fi

    # Anything else is a genuine failure.  This used to be swallowed with a
    # "skipping" message, which is how two of these patches went unnoticed
    # for so long: 0002 was structurally corrupt and 0003 had drifted, so
    # neither had ever been applied to the tree being compiled.
    echo "Error: patch $(basename "$p") does not apply to ${FIREBIRD_SRC}." >&2
    echo "       Firebird has moved on; regenerate the patch against the" >&2
    echo "       current submodule revision:" >&2
    echo "         (cd ${FIREBIRD_SRC} && \$EDITOR <file> && git diff <file>)" >&2
    git -C "${FIREBIRD_SRC}" apply --whitespace=nowarn "${patch_file}" >&2 || true
    exit 1
  done
  touch "${PATCH_MARKER}"
fi

# ── Bootstrap: native (host) CMake configure ─────────────────────────────────
# Firebird's source tree requires a configure step to produce
# src/include/gen/autoconfig.h before any compilation (including
# cross-compilation with Emscripten) can succeed.
#
# The same native build directory is also used to build the btyacc parser
# generator tool and run the "parse" target to produce parse.h / parse.cpp.
#
# The Firebird cmake checks for ICU headers on UNIX and exits with
# FATAL_ERROR if they are not found.  We pass -DICU_INCLUDE_DIR=/usr/include
# to satisfy that check without requiring the full libicu-dev package.
#
# Some optional build targets (makeHeader, message databases) reference
# generated files that are absent from the source tree.  CMake's Generate
# step fails entirely if add_executable / add_custom_target references
# source files that do not exist, which prevents *any* Makefile from being
# produced (even for targets we *do* need, like "parse").
# Create minimal stubs so the cmake Generate step succeeds.
if [[ ! -f "${FIREBIRD_SRC}/src/misc/makeHeader.cpp" ]]; then
  mkdir -p "${FIREBIRD_SRC}/src/misc"
  echo 'int main() { return 0; }' > "${FIREBIRD_SRC}/src/misc/makeHeader.cpp"
fi
# src/CMakeLists.txt lists the message-database SQL inputs as sources of a
# custom target, and CMake's Generate step fails outright if any are missing.
# Most are produced by a full Firebird build, which we do not run.  Create
# empty placeholders for whichever are absent — the message database is not
# built here, so their content is irrelevant.  Enumerated from the target's
# source list rather than named one at a time, because the list grows between
# Firebird versions (6.0 added history2.sql).
mkdir -p "${FIREBIRD_SRC}/src/msgs"
for msg_sql in facilities2 history2 locales messages2 msg symbols2 \
               system_errors2 transmsgs.de_DE2 transmsgs.fr_FR2; do
  [[ -f "${FIREBIRD_SRC}/src/msgs/${msg_sql}.sql" ]] || \
    touch "${FIREBIRD_SRC}/src/msgs/${msg_sql}.sql"
done

NATIVE_BUILD_DIR="${SCRIPT_DIR}/build-native-config"
AUTOCONFIG_NATIVE="${NATIVE_BUILD_DIR}/src/include/gen/autoconfig.h"
AUTOCONFIG_SRC="${FIREBIRD_SRC}/src/include/gen/autoconfig.h"
PARSE_H_NATIVE="${NATIVE_BUILD_DIR}/src/include/gen/parse.h"
PARSE_H_SRC="${FIREBIRD_SRC}/src/include/gen/parse.h"
PARSE_CPP_NATIVE="${NATIVE_BUILD_DIR}/src/dsql/parse.cpp"
PARSE_CPP_SRC="${FIREBIRD_SRC}/src/dsql/parse.cpp"

# Ensure native build directory is configured (needed for both autoconfig.h
# generation and the parse target).  We keep `|| true` as a safety net in
# case other optional cmake targets fail, but the stubs above should allow
# the Generate step to succeed and produce valid Makefiles.
#
# A failed configure still leaves a CMakeCache.txt behind, which would make
# every later run skip this step and fail further down with a confusing
# "did not produce autoconfig.h".  Treat a cache without autoconfig.h as
# evidence of a failed configure and start over.
if [[ -f "${NATIVE_BUILD_DIR}/CMakeCache.txt" && ! -f "${AUTOCONFIG_NATIVE}" ]]; then
  echo "Discarding incomplete native build directory…"
  rm -rf "${NATIVE_BUILD_DIR}"
fi

if [[ ! -f "${NATIVE_BUILD_DIR}/CMakeCache.txt" ]]; then
  echo "Configuring native Firebird build (host compiler)…"
  mkdir -p "${NATIVE_BUILD_DIR}"
  echo "${FB_HEAD_SHA}" > "${HEAD_STAMP_FILE}"
  # engine_common lists dsql/parse.cpp, which the "parse" target generates into the build
  # directory later.  CMake 3.28's Generate step checks the file exists and stops ("Cannot find
  # source file … parse.cpp", "No SOURCES given to target: engine_common"), leaving no Makefile at
  # all; newer CMake versions accept it.  An empty placeholder satisfies the check, and the parse
  # target overwrites it (Step 2 refuses to copy it while it is still empty).
  mkdir -p "${NATIVE_BUILD_DIR}/src/dsql"
  [[ -f "${NATIVE_BUILD_DIR}/src/dsql/parse.cpp" ]] || : > "${NATIVE_BUILD_DIR}/src/dsql/parse.cpp"
  # Firebird's top-level CMakeLists.txt still declares
  # cmake_minimum_required(VERSION 2.8.12).  CMake 4 removed compatibility
  # with < 3.5 and refuses to configure at all.  CMAKE_POLICY_VERSION_MINIMUM
  # tells it to assume 3.5 policies instead, which keeps the fix on our side
  # rather than patching upstream Firebird.
  # The extra -I flags let the *native* build compile too, not just configure:
  # Firebird's own CMake does not put its vendored extern/ headers on the
  # include path, and TimeZoneUtil.cpp needs FB_TZDATADIR at compile time.
  # gpre_boot (below) is a real native binary, so it needs all of this.
  cmake \
    -B "${NATIVE_BUILD_DIR}" \
    -S "${FIREBIRD_SRC}" \
    -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_POLICY_VERSION_MINIMUM=3.5 \
    -DICU_INCLUDE_DIR=/usr/include \
    -DCMAKE_C_FLAGS="-std=gnu11 -Wno-implicit-int" \
    -DCMAKE_CXX_FLAGS="-I${FIREBIRD_SRC}/extern/re2 -I${FIREBIRD_SRC}/extern/libcds -I${FIREBIRD_SRC}/extern/boost -DFB_TZDATADIR=\\\"\\\"" \
    -Wno-dev 2>&1 || true

  # The configure step mis-detects gettimeofday() as taking one argument on
  # this platform, which then fails to compile.  Patch the *native*
  # autoconfig.h; the WASM copy is taken from it further down and needs the
  # same fix anyway.  Must run after configure, which regenerates the file.
  if [[ -f "${AUTOCONFIG_NATIVE}" ]]; then
    sed -i 's|^#define GETTIMEOFDAY(x) gettimeofday((x))[[:space:]]*$|#define GETTIMEOFDAY(x) gettimeofday((x), (struct timezone *)0)|' \
      "${AUTOCONFIG_NATIVE}"
  fi
fi

# ── Step 1: autoconfig.h ─────────────────────────────────────────────────────
# Copied from the native build on every run, not only when absent.  The copy in the source tree
# is edited for 32-bit WASM after Step 3 (SIZEOF_LONG 4 and the rest), and it is git-ignored, so
# it survives a cleaned submodule: a rebuild that had to make gpre_boot again (build-native-config
# deleted, say) then compiled that native tool against the 32-bit edits and failed with
# "conflicting declaration 'typedef int ISC_LONG'".  The edits below are idempotent and run on
# every build, so refreshing the native copy here costs nothing.
#
# Save any existing 32-bit WASM autoconfig.h (preserving its mtime with cp -p)
# before temporarily placing the 64-bit host autoconfig.h in the source tree
# for native bootstrap targets (btyacc/parse and gpre_boot).  After the 32-bit
# WASM edits are applied below, if the resulting header is byte-for-byte
# identical to the previous WASM header, restoring the saved file preserves its
# timestamp so incremental Emscripten builds do not recompile every translation
# unit that includes firebird.h / autoconfig.h.
AUTOCONFIG_PREV="${NATIVE_BUILD_DIR}/.autoconfig.h.wasm-prev"
if [[ -f "${AUTOCONFIG_SRC}" ]]; then
  cp -p "${AUTOCONFIG_SRC}" "${AUTOCONFIG_PREV}"
else
  rm -f "${AUTOCONFIG_PREV}"
fi
if [[ -f "${AUTOCONFIG_NATIVE}" ]]; then
  mkdir -p "${FIREBIRD_SRC}/src/include/gen"
  cp "${AUTOCONFIG_NATIVE}" "${AUTOCONFIG_SRC}"
  echo "autoconfig.h copied from the native build (the WASM edits follow after Step 3)."
else
  echo "Error: native CMake configure did not produce autoconfig.h." >&2
  echo "       Ensure cmake and a host C++ compiler (gcc/clang) are installed." >&2
  exit 1
fi

# ── Step 2: parse.h + parse.cpp (btyacc parser generation) ──────────────────
# Firebird's SQL parser is generated from src/dsql/parse.y by the btyacc
# (backtracking YACC) tool that ships in extern/btyacc/.  The upstream
# CMakeLists.txt defines a "parse" custom target that:
#   1. Builds the btyacc executable from extern/btyacc/*.c
#   2. Runs btyacc on parse.y with the Firebird skeleton (btyacc_fb.ske)
#   3. Post-processes token defines to add TOK_ prefixes
#   4. Copies the result to include/gen/parse.h and dsql/parse.cpp
#
# We build only the "parse" target (and its btyacc dependency) using the
# native host compiler.  The generated files are then copied into the
# source tree so the Emscripten cross-compilation can find them.
if [[ ! -f "${PARSE_H_SRC}" || ! -f "${PARSE_H_NATIVE}" ]]; then
  echo "Generating parse.h and parse.cpp (building btyacc + parse target)…"
  cmake --build "${NATIVE_BUILD_DIR}" --target parse -j"$(nproc)" 2>&1 || true

  if [[ -f "${PARSE_H_NATIVE}" ]]; then
    mkdir -p "${FIREBIRD_SRC}/src/include/gen"
    if [[ ! -f "${PARSE_H_SRC}" ]] || ! cmp -s "${PARSE_H_NATIVE}" "${PARSE_H_SRC}"; then
      cp "${PARSE_H_NATIVE}" "${PARSE_H_SRC}"
    fi
    echo "parse.h generated and copied to source tree."
  else
    echo "Error: native build did not produce parse.h." >&2
    echo "       Ensure a host C compiler is installed (btyacc is built from C)." >&2
    exit 1
  fi

  if [[ -s "${PARSE_CPP_NATIVE}" ]]; then   # -s: not the empty placeholder the configure step left
    if [[ ! -f "${PARSE_CPP_SRC}" ]] || ! cmp -s "${PARSE_CPP_NATIVE}" "${PARSE_CPP_SRC}"; then
      cp "${PARSE_CPP_NATIVE}" "${PARSE_CPP_SRC}"
    fi
    echo "parse.cpp generated and copied to source tree."
  else
    echo "Error: native build did not produce parse.cpp." >&2
    exit 1
  fi
fi

# ── Step 3: preprocess the .epp sources with the boot gpre ──────────────────
# Firebird's metadata layer (met.epp, metd.epp, DdlNodes.epp, scl.epp, …) is
# written in embedded SQL and preprocessed into C++ by gpre.  It used to be
# stubbed out here on the assumption that gpre needs a running database.  It
# does not: upstream's src/CMakeLists.txt runs a *boot* pass,
#
#     epp_process(boot epp_boot_gds_files ${GPRE_BOOT_CMD} -n -ids -gds_cxx)
#
# where gpre_boot resolves system tables from compiled-in definitions.  That
# is exactly how Firebird bootstraps itself, and it is what makes a WASM build
# that can actually touch metadata possible — stubs would link but fault on
# first use.
#
# This must run before the WASM-specific autoconfig.h edits below: those
# describe a 32-bit target and would break the native compile of gpre_boot.
GPRE_BOOT="${NATIVE_BUILD_DIR}/src/bin/gpre_boot"
EPP_OUT_DIR="${NATIVE_BUILD_DIR}/epp-generated"
EPP_CACHE_DIR="${SCRIPT_DIR}/build-epp-cache"
GPRE_REBUILT=0

# Every .epp under src/jrd and src/dsql, all of which upstream preprocesses
# with the same -n -ids -gds_cxx boot flags.
#
# Deliberately globbed rather than copied from epp_boot_gds_files in upstream's
# src/CMakeLists.txt: that list is stale.  It omits jrd/Package.epp and
# jrd/SystemTriggers.epp, both of which the engine links against (CMake is not
# Firebird's primary build system, so its file lists lag the autotools build).
mapfile -t EPP_GDS_FILES < <(
  cd "${FIREBIRD_SRC}/src" && ls jrd/*.epp dsql/*.epp 2>/dev/null
)

if [[ ! -f "${GPRE_BOOT}" ]]; then
  echo "Building gpre_boot (embedded-SQL preprocessor)…"
  cmake --build "${NATIVE_BUILD_DIR}" --target gpre_boot -j"$(nproc)"
  GPRE_REBUILT=1
fi

if [[ ! -f "${GPRE_BOOT}" ]]; then
  echo "Error: native build did not produce gpre_boot." >&2
  exit 1
fi

# If build-native-config was wiped during an incremental rebuild, seed
# epp-generated from build-epp-cache (preserving mtimes) so unchanged .epp
# outputs do not force Emscripten to recompile all 14 metadata units.
if [[ ! -d "${EPP_OUT_DIR}" && -d "${EPP_CACHE_DIR}" ]]; then
  cp -rp "${EPP_CACHE_DIR}" "${EPP_OUT_DIR}"
fi

echo "Preprocessing .epp sources with gpre_boot…"
mkdir -p "${EPP_OUT_DIR}"
for epp in "${EPP_GDS_FILES[@]}"; do
  out="${EPP_OUT_DIR}/$(basename "${epp}" .epp).cpp"
  if [[ "${GPRE_REBUILT}" -eq 0 && -f "${out}" && "${out}" -nt "${FIREBIRD_SRC}/src/${epp}" ]]; then
    continue
  fi
  echo "  → ${epp}"
  # gpre resolves includes relative to the working directory.
  ( cd "${FIREBIRD_SRC}/src" && "${GPRE_BOOT}" -n -ids -gds_cxx "${epp}" "${out}.tmp" )
  if [[ -f "${out}" && "${out}" -nt "${FIREBIRD_SRC}/src/${epp}" ]] && cmp -s "${out}.tmp" "${out}"; then
    rm -f "${out}.tmp"
  else
    mv -f "${out}.tmp" "${out}"
  fi
done

# ── Patch autoconfig.h for 32-bit WASM ──────────────────────────────────────
# autoconfig.h is generated on a 64-bit host where sizeof(long)==8, so it
# contains "#define SIZEOF_LONG 8".  Emscripten targets 32-bit WASM where
# sizeof(long)==4.  Without this patch fb_types.h defines SLONG as `int`,
# while types_pub.h (which doesn't see _LP64) redefines ISC_LONG as
# `signed long`, causing a "typedef redefinition with different types" error.
# No backup is needed: this file is a generated copy we placed here ourselves;
# the canonical source is ${NATIVE_BUILD_DIR}/src/include/gen/autoconfig.h.
# The substitution is idempotent (no-op if already patched to 4).
rm -rf "${EPP_CACHE_DIR}"
cp -rp "${EPP_OUT_DIR}" "${EPP_CACHE_DIR}"

sed -i 's/^#define SIZEOF_LONG[[:space:]]*8/#define SIZEOF_LONG 4/' "${AUTOCONFIG_SRC}"

# ── Patch SIZEOF_VOID_P / SIZEOF_SIZE_T for 32-bit WASM ─────────────────────
# Same root problem as SIZEOF_LONG: these are measured on the 64-bit host but
# wasm32 has 4-byte pointers and size_t.  Getting SIZEOF_VOID_P wrong is not
# cosmetic — common/classes/alloc.cpp sizes its allocator header with
#
#     #elif (SIZEOF_VOID_P == 4)
#         FB_UINT64 dummyAlign;
#
# so with the host's value of 8 the padding is omitted and MemHeader is 8 bytes
# instead of 16.  Every pool allocation then comes back 8 bytes off a 16-byte
# boundary (ALLOC_ALIGNMENT is 16) and the block arithmetic writes past the end
# of live blocks.  That corrupted the engine's JProvider and made
# fb_create_database() trap.  Both substitutions are idempotent.
sed -i 's/^#define SIZEOF_VOID_P[[:space:]]*8/#define SIZEOF_VOID_P 4/' "${AUTOCONFIG_SRC}"
sed -i 's/^#define SIZEOF_SIZE_T[[:space:]]*8/#define SIZEOF_SIZE_T 4/' "${AUTOCONFIG_SRC}"

# ── Patch GETTIMEOFDAY for Emscripten ────────────────────────────────────────
# The native cmake configure detects that gettimeofday() does NOT accept a
# second (timezone) argument, so autoconfig.h ends up with:
#   #define GETTIMEOFDAY(x) gettimeofday((x))
# However Emscripten's gettimeofday() *requires* two arguments (the second
# may be NULL).  Replace the 1-arg form with a 2-arg form.
# The substitution is idempotent.
sed -i 's|^#define GETTIMEOFDAY(x) gettimeofday((x))[[:space:]]*$|#define GETTIMEOFDAY(x) gettimeofday((x), (struct timezone *)0)|' "${AUTOCONFIG_SRC}"

# ── Remove HAVE_ZLIB_H for Emscripten ───────────────────────────────────────
# The native configure detects zlib on the host and sets HAVE_ZLIB_H, which
# causes zip.h to #include <zlib.h>.  Emscripten does not ship zlib headers.
# ZIP compression is used for wire-protocol compression (client ↔ server),
# which is irrelevant for the embedded WASM engine.  Both zip.h and zip.cpp
# guard their content with #ifdef HAVE_ZLIB_H, so removing the define makes
# them compile to empty stubs.  The deletion is idempotent.
sed -i '/^#define HAVE_ZLIB_H/d' "${AUTOCONFIG_SRC}"

# ── Remove HAVE_AIO_H for Emscripten ─────────────────────────────────────────
# The native configure detects <aio.h> on Linux and sets HAVE_AIO_H.
# Emscripten does not provide <aio.h> (async I/O is Linux-kernel-specific).
# unix.cpp guards #include <aio.h> with #ifdef HAVE_AIO_H, and the actual
# aio_read/aio_write calls are further guarded by
# #if !(defined HAVE_PREAD && defined HAVE_PWRITE) – since Emscripten provides
# both pread and pwrite, that code is excluded anyway.  Removing HAVE_AIO_H
# prevents the stray #include <aio.h> from failing compilation.
sed -i '/^#define HAVE_AIO_H/d' "${AUTOCONFIG_SRC}"

# ── Remove HAVE_LINUX_FALLOC_H for Emscripten ────────────────────────────────
# The native configure may detect <linux/falloc.h> and set HAVE_LINUX_FALLOC_H.
# Emscripten does not provide Linux kernel headers.
# unix.cpp guards both #include <linux/falloc.h> and the fallocate() call with
# #ifdef HAVE_LINUX_FALLOC_H, so removing the define skips both cleanly.
# (A no-op fallocate() stub in fb_wasm_stubs.cpp handles any other callers.)
sed -i '/^#define HAVE_LINUX_FALLOC_H/d' "${AUTOCONFIG_SRC}"

# ── Remove SUPPORT_RAW_DEVICES for Emscripten ────────────────────────────────
# The native configure on Linux may detect raw-device support and set
# SUPPORT_RAW_DEVICES.  unix.cpp guards a block with this define that
# includes <sys/ioctl.h> and (when LINUX is also defined) <linux/fs.h>.
# Emscripten does not ship Linux kernel headers, so <linux/fs.h> is not
# available.  Raw-device databases (using a block device as a database
# file) are not supported in the WASM build; removing the define fully
# disables that code path.  The PIO functions provided by unix.cpp are
# still compiled and provide real in-memory I/O via Emscripten's MEMFS.
sed -i '/^#define SUPPORT_RAW_DEVICES/d' "${AUTOCONFIG_SRC}"

# Restore the previous 32-bit WASM autoconfig.h (and its original mtime) if
# the patched contents are byte-for-byte identical.
if [[ -f "${AUTOCONFIG_PREV}" ]]; then
  if cmp -s "${AUTOCONFIG_SRC}" "${AUTOCONFIG_PREV}"; then
    mv -f "${AUTOCONFIG_PREV}" "${AUTOCONFIG_SRC}"
  else
    rm -f "${AUTOCONFIG_PREV}"
  fi
fi

# ── CMake configure + build ──────────────────────────────────────────────────
# NOTE: The CMakeLists.txt uses -sUSE_ICU=1 which causes Emscripten to
# download, build, and link ICU automatically (both common and i18n
# libraries).  This provides full Unicode support (collation, case
# mapping, calendar functions) for the embedded engine.
#
# ICU Data File (icudt):
# Emscripten's ICU port embeds a minimal ICU data set into the compiled
# WASM binary.  If your application requires additional locale data beyond
# the default, you may need to package a full icudt*.dat file using
# Emscripten's --preload-file flag.  If you see U_MISSING_RESOURCE_ERROR
# at runtime, this is the likely cause.  Add to EMSCRIPTEN_LINK_FLAGS in
# CMakeLists.txt:
#   "--preload-file /path/to/icudt<ver>l.dat@/usr/share/icu/<ver>/icudt<ver>l.dat"
# One build tree per variant: -pthread changes how every object is compiled,
# so the two cannot share objects.
if [[ ! -f "${SCRIPT_DIR}/icu-data/icudt68l.dat" ]]; then
  echo "Generating ICU collation data package (icudt68l.dat)…"
  bash "${SCRIPT_DIR}/tools/build-icu-data.sh"
fi

build_variant() {
  local threads="$1" build_dir="$2" name="$3"

  echo "Configuring ${name} with Emscripten CMake toolchain…"
  emcmake cmake \
    -B "${build_dir}" \
    -S "${SCRIPT_DIR}" \
    -DFIREBIRD_SRC="${FIREBIRD_SRC}" \
    -DFB_EPP_GENERATED_DIR="${EPP_OUT_DIR}" \
    -DFB_WASM_THREADS="${threads}" \
    -DCMAKE_BUILD_TYPE=Release \
    ${DEBUG_CMAKE_ARGS[@]+"${DEBUG_CMAKE_ARGS[@]}"}

  echo "Building ${name}…"
  cmake --build "${build_dir}" -j"$(nproc)"

  mkdir -p "${OUTPUT_DIR}"
  cp "${build_dir}/${name}.js"   "${OUTPUT_DIR}/"
  cp "${build_dir}/${name}.wasm" "${OUTPUT_DIR}/"
}

if [[ "${VARIANT}" == "all" || "${VARIANT}" == "threads" ]]; then
  build_variant ON "${SCRIPT_DIR}/build${BUILD_SUFFIX}" firebird-embedded
fi
if [[ "${VARIANT}" == "all" || "${VARIANT}" == "single" ]]; then
  build_variant OFF "${SCRIPT_DIR}/build-st${BUILD_SUFFIX}" firebird-embedded-st
fi

echo ""
echo "Build complete:"
ls -lh "${OUTPUT_DIR}/firebird-embedded"*.js "${OUTPUT_DIR}/firebird-embedded"*.wasm

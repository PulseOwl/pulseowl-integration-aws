#!/bin/bash
set -e # Exit immediately if a command exits with a non-zero status.

# --- Argument Validation ---
if [ -z "$1" ]; then
  echo "Error: Major version argument is required. Usage: $0 vX (e.g., v1)" >&2
  exit 1
fi

MAJOR_VERSION="$1"

# Validate vX format (e.g., v1, v12)
if ! echo "$MAJOR_VERSION" | grep -Eq '^v[0-9]+$'; then
  echo "Error: Major version argument must be in vX format (e.g., v1). Got: $MAJOR_VERSION" >&2
  exit 1
fi

# --- Variables ---
# Resolve package root relative to this script so it works from any working directory
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "${SCRIPT_DIR}/.."

SOURCE_FILE_BASENAME="pulseowl-collector-${MAJOR_VERSION}.js"
SOURCE_FILE_PATH="src/collectors/${SOURCE_FILE_BASENAME}"
BUNDLE_DIR="dist"

# --- Precondition: Check if source file exists ---
if [ ! -f "$SOURCE_FILE_PATH" ]; then
  echo "Error: Source file '${SOURCE_FILE_PATH}' not found for major version '${MAJOR_VERSION}'." >&2
  echo "Please ensure it exists and the version argument is correct." >&2
  exit 1
fi

# --- Full version from COLLECTOR_VERSION, so the ZIP name always matches the bundled code ---
COLLECTOR_VERSION_PATTERN="^const COLLECTOR_VERSION = '([0-9]+\.[0-9]+\.[0-9]+)';$"
VERSION_MATCH_COUNT="$(grep -cE "$COLLECTOR_VERSION_PATTERN" "$SOURCE_FILE_PATH" || true)"
if [ "$VERSION_MATCH_COUNT" != "1" ]; then
  echo "Error: Expected exactly one \"const COLLECTOR_VERSION = 'X.Y.Z';\" line in '${SOURCE_FILE_PATH}', found ${VERSION_MATCH_COUNT}." >&2
  exit 1
fi
COLLECTOR_VERSION="$(sed -nE "s/${COLLECTOR_VERSION_PATTERN}/\1/p" "$SOURCE_FILE_PATH")"

if [ "v${COLLECTOR_VERSION%%.*}" != "$MAJOR_VERSION" ]; then
  echo "Error: COLLECTOR_VERSION '${COLLECTOR_VERSION}' does not belong to major version '${MAJOR_VERSION}'." >&2
  exit 1
fi

ZIP_FILE_NAME="pulseowl-collector-v${COLLECTOR_VERSION}.zip" # Created inside BUNDLE_DIR (dist/)

# --- Commands ---
echo "Bundling collector ${COLLECTOR_VERSION} (source: ${SOURCE_FILE_BASENAME})..."
echo "Source file: ${SOURCE_FILE_PATH}"
echo "Output ZIP: ${ZIP_FILE_NAME}"

echo "Cleaning up old bundle directory '${BUNDLE_DIR}'..."
rm -rf "${BUNDLE_DIR}"
mkdir -p "${BUNDLE_DIR}"

echo "Copying source code ('${SOURCE_FILE_BASENAME}' as index.js) and 'package.json' to '${BUNDLE_DIR}'..."
cp "${SOURCE_FILE_PATH}" "${BUNDLE_DIR}/index.js"
cp "package.json" "${BUNDLE_DIR}/package.json"

PNPM_INSTALL_ARGS=(--prod --no-optional --ignore-scripts --config.node-linker=hoisted)
# With a lockfile (the public repo), install exactly the dependency tree of the published ZIP.
# Without one (a new release), dependencies are resolved and the generated lockfile is bundled.
if [ -f "pnpm-lock.yaml" ]; then
  echo "Using 'pnpm-lock.yaml' with --frozen-lockfile..."
  cp "pnpm-lock.yaml" "${BUNDLE_DIR}/pnpm-lock.yaml"
  PNPM_INSTALL_ARGS+=(--frozen-lockfile)
fi

echo "Installing production dependencies in '${BUNDLE_DIR}'..."
# Create an empty pnpm-workspace.yaml file to isolate the workspace
(cd "${BUNDLE_DIR}" && touch pnpm-workspace.yaml)
# Use a subshell for 'cd' to keep the main script's CWD unchanged
(cd "${BUNDLE_DIR}" && pnpm install "${PNPM_INSTALL_ARGS[@]}")

echo "Cleaning up unnecessary files in '${BUNDLE_DIR}'..."
rm -rf "${BUNDLE_DIR}/.pnpm-store" || true
rm -f "${BUNDLE_DIR}/pnpm-workspace.yaml"
# pnpm state files are not used at runtime and contain build timestamps and absolute build paths
rm -f "${BUNDLE_DIR}/node_modules/.modules.yaml" "${BUNDLE_DIR}/node_modules/.pnpm-workspace-state-v1.json"

# Additional files to include in the bundle
echo "Copy additional files to '${BUNDLE_DIR}'..."
cp "LICENSE" "${BUNDLE_DIR}/LICENSE"
cp "README.md" "${BUNDLE_DIR}/README.md"

echo "Creating ZIP file '${ZIP_FILE_NAME}'..."
# 'cd' into BUNDLE_DIR so archive paths start at the Lambda root
(cd "${BUNDLE_DIR}" && zip -r -q "./${ZIP_FILE_NAME}" ./*)

SHA256_HEX="$(openssl dgst -sha256 -r "${BUNDLE_DIR}/${ZIP_FILE_NAME}" | cut -d' ' -f1)"
CODE_SHA256="$(openssl dgst -sha256 -binary "${BUNDLE_DIR}/${ZIP_FILE_NAME}" | openssl base64)"

echo "Lambda bundle for collector ${COLLECTOR_VERSION} created at ./${BUNDLE_DIR}/${ZIP_FILE_NAME}"
echo "  SHA-256 (hex):              ${SHA256_HEX}"
echo "  AWS Lambda CodeSha256:      ${CODE_SHA256}"
echo "Bundle complete."

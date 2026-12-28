#!/bin/bash
set -e # Exit immediately if a command exits with a non-zero status.

# --- Argument Validation ---
if [ -z "$1" ]; then
  echo "Error: Version argument is required. Usage: $0 vX (e.g., v1)" >&2
  exit 1
fi

VERSION_ARG="$1"

# Validate vX format (e.g., v1, v12)
if ! echo "$VERSION_ARG" | grep -Eq '^v[0-9]+$'; then
  echo "Error: Version argument must be in vX format (e.g., v1). Got: $VERSION_ARG" >&2
  exit 1
fi

VERSION="$VERSION_ARG" # Use the validated argument

# --- Variables ---
# Resolve package root relative to this script so it works from any working directory
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "${SCRIPT_DIR}/.."

SOURCE_FILE_BASENAME="pulseowl-collector-${VERSION}.js"
SOURCE_FILE_PATH="src/collectors/${SOURCE_FILE_BASENAME}"
BUNDLE_DIR="dist"
ZIP_FILE_NAME="pulseowl-collector-${VERSION}.x.x.zip" # Created inside BUNDLE_DIR (dist/)

# --- Precondition: Check if source file exists ---
if [ ! -f "$SOURCE_FILE_PATH" ]; then
  echo "Error: Source file '${SOURCE_FILE_PATH}' not found for version '${VERSION}'." >&2
  echo "Please ensure it exists and the version argument is correct." >&2
  exit 1
fi

# --- Commands ---
echo "Bundling collector version based on ${VERSION} (source: ${SOURCE_FILE_BASENAME})..."
echo "Source file: ${SOURCE_FILE_PATH}"
echo "Output ZIP: ${ZIP_FILE_NAME}"

echo "Cleaning up old bundle directory '${BUNDLE_DIR}'..."
rm -rf "${BUNDLE_DIR}"
mkdir -p "${BUNDLE_DIR}"

echo "Copying source code ('${SOURCE_FILE_BASENAME}' as index.js) and 'package.json' to '${BUNDLE_DIR}'..."
cp "${SOURCE_FILE_PATH}" "${BUNDLE_DIR}/index.js"
cp "package.json" "${BUNDLE_DIR}/package.json"

echo "Installing production dependencies in '${BUNDLE_DIR}'..."
# Create an empty pnpm-workspace.yaml file to isolate the workspace
(cd "${BUNDLE_DIR}" && touch pnpm-workspace.yaml)
# Use a subshell for 'cd' to keep the main script's CWD unchanged
(cd "${BUNDLE_DIR}" && pnpm install --prod --no-optional --ignore-scripts --config.node-linker=hoisted)

echo "Cleaning up unnecessary files in '${BUNDLE_DIR}'..."
rm -rf "${BUNDLE_DIR}/.pnpm-store" || true
rm -f "${BUNDLE_DIR}/pnpm-workspace.yaml"

# Additional files to include in the bundle
echo "Copy additional files to '${BUNDLE_DIR}'..."
cp "LICENSE" "${BUNDLE_DIR}/LICENSE"
cp "README.md" "${BUNDLE_DIR}/README.md"

echo "Creating ZIP file '${ZIP_FILE_NAME}'..."
# 'cd' into BUNDLE_DIR so archive paths start at the Lambda root
(cd "${BUNDLE_DIR}" && zip -r -q "./${ZIP_FILE_NAME}" ./*)

echo "Lambda bundle for version ${VERSION} (as ${ZIP_FILE_NAME}) created at ./${BUNDLE_DIR}/${ZIP_FILE_NAME}"
echo "Bundle complete."

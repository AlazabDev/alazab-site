#!/usr/bin/env bash
set -euo pipefail
ROOT=$(cd -- "$(dirname -- "$0")" && pwd)
DEST=${1:?Usage: bash deploy.sh /absolute/path/to/public}
[[ "$DEST" = /* && -d "$DEST" ]] || { echo "Existing absolute public directory required" >&2; exit 1; }
[[ ! -e "$DEST/brand" && ! -L "$DEST/brand" ]] || { echo "brand already exists; no overwrite performed" >&2; exit 1; }
(cd "$ROOT/brand" && sha256sum -c SHA256SUMS)
STAGE=$(mktemp -d "$DEST/.brand-stage.XXXXXXXX")
trap 'rm -rf -- "$STAGE"' EXIT
cp -a "$ROOT/brand/." "$STAGE/"
find "$STAGE" -type d -exec chmod 755 {} +
find "$STAGE" -type f -exec chmod 644 {} +
mv -T --no-clobber "$STAGE" "$DEST/brand"
[[ ! -d "$STAGE" ]] || { echo "Target appeared during deployment; stopped" >&2; exit 1; }
echo "Published files at $DEST/brand (HTTP verification still required)"

#!/usr/bin/env bash
# Stable entrypoint. The registry and checker share all service and file paths.
set -Eeuo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec node "$ROOT/scripts/link-audit.js" "$@"

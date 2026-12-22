#!/usr/bin/env bash
# Cache key of packages/wink's threads build, from its tracked inputs. Run from the repository root.
set -euo pipefail

inputs=(packages/wink packages/webgpu-sdk/include packages/webgpu-sdk/scripts)
inputs+=(tools/offline/checkout-paths.ts tools/notices tools/json-strict.ts tools/program-spdx.ts)
inputs+=(waffle-sdk.lock.json bun.lock .github/actions/wasi-sdk)
digest="$(git ls-files -s "${inputs[@]}" | sha256sum | cut -d' ' -f1)"
echo "wink-threads-${RUNNER_OS}-${digest}"

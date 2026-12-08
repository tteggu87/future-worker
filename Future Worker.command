#!/bin/bash
set -u

fail() {
  printf 'Future Worker: %s\n' "$1" >&2
  exit 1
}

cd -- "$(dirname -- "$0")" || fail 'Could not open the Future Worker folder.'
export PATH="${PATH:-/usr/bin:/bin:/usr/sbin:/sbin}:/opt/homebrew/bin:/usr/local/bin"
command -v node >/dev/null && command -v npm >/dev/null || fail 'Install Node.js 24 or newer from nodejs.org, then reopen this launcher.'
node -e 'process.exit(Number(process.versions.node.split(".")[0]) < 24 ? 1 : 0)' || fail 'Future Worker requires Node.js 24 or newer.'

if [[ ! -f node_modules/.package-lock.json || ! -f node_modules/typescript/bin/tsc || package-lock.json -nt node_modules/.package-lock.json ]]; then
  npm ci --no-audit --no-fund || fail 'Dependency installation failed.'
fi
npm run build || fail 'The build failed.'
exec node bin/future-worker.mjs setup

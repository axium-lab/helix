#!/usr/bin/env bash
#
# Publish the version in package.json as a beta: same flow as release.sh (tag,
# push, publish) but under the `beta` dist-tag, so `latest` keeps pointing at
# the current stable release and only `npm install <name>@beta` picks it up.
#
#   ./scripts/release-beta.sh            # ask before the two irreversible steps
#   ./scripts/release-beta.sh --yes      # no prompts (CI)
#   ./scripts/release-beta.sh --dry-run  # print what it would do, touch nothing
#
# The version must already be a beta prerelease (`X.Y.Z-beta.N`). Bump it
# without creating a commit or tag, then commit and run this script:
#
#   npm version preminor   --preid beta --no-git-tag-version   # 0.4.0 -> 0.5.0-beta.0
#   npm version prerelease --preid beta --no-git-tag-version   # 0.5.0-beta.0 -> 0.5.0-beta.1
#
# When the beta is good enough, promote it instead of republishing:
#
#   npm dist-tag add <name>@X.Y.Z-beta.N latest
#
# or bump to the stable X.Y.Z and run ./scripts/release.sh as usual.

set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

die() { printf '\033[1;31m✗\033[0m %s\n' "$*" >&2; exit 1; }

command -v node >/dev/null || die 'node not found'

VERSION=$(node -p "require('./package.json').version")
case "$VERSION" in
  *-beta.*) ;;
  *) die "package.json version is ${VERSION}, not a beta — run: npm version preminor --preid beta --no-git-tag-version" ;;
esac

for arg in "$@"; do
  case "$arg" in
    --tag=*) die 'release-beta.sh always uses --tag=beta; call release.sh directly for another dist-tag' ;;
  esac
done

exec ./scripts/release.sh --tag=beta "$@"

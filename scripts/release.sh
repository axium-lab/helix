#!/usr/bin/env bash
#
# Tag the version in package.json, push it, and publish to npm.
#
#   ./scripts/release.sh            # ask before the two irreversible steps
#   ./scripts/release.sh --yes      # no prompts (CI)
#   ./scripts/release.sh --dry-run  # print what it would do, touch nothing
#   ./scripts/release.sh --tag=beta # publish under a dist-tag other than latest
#                                   # (prefer ./scripts/release-beta.sh)
#
# The dist-tag and the version must agree: a prerelease (`1.2.3-beta.0`) is
# refused under `latest`, and a stable version is refused under anything else.
# Either mistake is cheap to make and awkward to undo, so the script checks.
#
# Order is deliberate: tag and push first, publish last. A tag is deletable; a
# published version is not — npm refuses to reuse `name@version` even after an
# unpublish, so the tag going out first means a failure at that stage costs
# nothing, while a failure after `npm publish` leaves the registry ahead of git
# rather than behind it.
#
# Assumes you are already logged in (`npm whoami` is checked, not `npm login`).

set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

ASSUME_YES=0
DRY_RUN=0
DIST_TAG=latest
for arg in "$@"; do
  case "$arg" in
    --yes|-y) ASSUME_YES=1 ;;
    --dry-run|-n) DRY_RUN=1 ;;
    --tag=*) DIST_TAG="${arg#--tag=}" ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done
[ -n "$DIST_TAG" ] || { echo '--tag= needs a value' >&2; exit 2; }

info() { printf '\033[1;34m→\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m✗\033[0m %s\n' "$*" >&2; exit 1; }

run() {
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '\033[2m  would run: %s\033[0m\n' "$*"
  else
    "$@"
  fi
}

confirm() {
  [ "$ASSUME_YES" -eq 1 ] && return 0
  [ "$DRY_RUN" -eq 1 ] && return 0
  local reply
  read -r -p "$1 [y/N] " reply
  [[ "$reply" =~ ^[yY]$ ]] || die 'aborted'
}

# ---------------------------------------------------------------- preflight --

command -v node >/dev/null || die 'node not found'
command -v npm  >/dev/null || die 'npm not found'
command -v git  >/dev/null || die 'git not found'

NAME=$(node -p "require('./package.json').name")
VERSION=$(node -p "require('./package.json').version")
TAG="v${VERSION}"
BRANCH=$(git rev-parse --abbrev-ref HEAD)

[ -n "$VERSION" ] || die 'no version in package.json'

# Semver: anything after a hyphen is a prerelease identifier.
case "$VERSION" in
  *-*) IS_PRERELEASE=1 ;;
  *)   IS_PRERELEASE=0 ;;
esac
if [ "$DIST_TAG" = latest ] && [ "$IS_PRERELEASE" -eq 1 ]; then
  die "${VERSION} is a prerelease — publishing it as 'latest' would hand it to every plain 'npm install'; use ./scripts/release-beta.sh"
fi
if [ "$DIST_TAG" != latest ] && [ "$IS_PRERELEASE" -eq 0 ]; then
  die "${VERSION} is a stable version — publishing it under '${DIST_TAG}' would hide it from 'npm install'; use ./scripts/release.sh"
fi

info "${NAME}@${VERSION}  (tag ${TAG}, dist-tag ${DIST_TAG}, branch ${BRANCH})"

# A dirty tree means the tag would not describe what gets published: `npm
# publish` packs the working directory, not the commit.
if [ -n "$(git status --porcelain)" ]; then
  git status --short
  die 'working tree is dirty — commit or stash before releasing'
fi

# Re-tagging a published version is the one mistake this script cannot undo for
# you, so it refuses rather than moving the tag.
if git rev-parse -q --verify "refs/tags/${TAG}" >/dev/null; then
  die "tag ${TAG} already exists locally — bump the version in package.json first"
fi
if git ls-remote --exit-code --tags origin "refs/tags/${TAG}" >/dev/null 2>&1; then
  die "tag ${TAG} already exists on origin"
fi

# Same check against the registry: catches a version published from another
# machine before the build spends two minutes on something npm will reject.
if npm view "${NAME}@${VERSION}" version >/dev/null 2>&1; then
  die "${NAME}@${VERSION} is already published — npm never allows reusing a version"
fi

npm whoami >/dev/null 2>&1 || die 'not logged in to npm — run `npm login` first'

grep -qF "## [${VERSION}]" CHANGELOG.md \
  || warn "CHANGELOG.md has no '## [${VERSION}]' section"

if [ "$BRANCH" != 'main' ]; then
  warn "releasing from '${BRANCH}', not 'main'"
  confirm 'continue anyway?'
fi

# ------------------------------------------------------------ build & tests --

info 'typecheck'
run npm run typecheck

info 'tests'
run npm test

# `files` in package.json ships only `dist`, so a stale or missing dist is what
# gets published. Build from clean rather than trusting whatever is there.
info 'build (clean)'
run npm run clean
run npm run build

# --------------------------------------------------------------- tag & push --

confirm "tag ${TAG} and push it to origin/${BRANCH}?"

info "tagging ${TAG}"
run git tag -a "${TAG}" -m "${NAME}@${VERSION}"

info "pushing ${BRANCH} and ${TAG}"
run git push origin "${BRANCH}"
run git push origin "${TAG}"

# ------------------------------------------------------------------ publish --

confirm "publish ${NAME}@${VERSION} to npm under dist-tag '${DIST_TAG}' (public, irreversible)?"

info 'publishing'
# `access` comes from publishConfig in package.json; --provenance is omitted
# because it only works from a CI runner with an OIDC token. --tag is always
# passed explicitly so a stray `publishConfig.tag` can never override it.
run npm publish --tag "${DIST_TAG}"

info "done — ${NAME}@${VERSION} published as '${DIST_TAG}' and tagged ${TAG}"
if [ "$DIST_TAG" != latest ]; then
  info "install with: npm install ${NAME}@${DIST_TAG}"
  info "promote later with: npm dist-tag add ${NAME}@${VERSION} latest"
fi

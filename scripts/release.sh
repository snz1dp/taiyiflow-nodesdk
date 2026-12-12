#!/usr/bin/env bash
# Release helper: bump the version, run every quality gate, build and verify the
# artifacts. Nothing is committed, tagged or published unless the matching flag is given.
#
#   scripts/release.sh <version>             rehearse: run every step, keep dist/, restore the version files
#   scripts/release.sh <version> --tag       additionally commit the version files and create tag v<version>
#   scripts/release.sh <version> --tag --publish   additionally publish the tarball with npm
#
# The script never pushes. Npm credentials come from the environment or the npm profile;
# do not write them into the repository.

set -euo pipefail

usage() {
  sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
}

VERSION=""
TAG=0
PUBLISH=0
for argument in "$@"; do
  case "$argument" in
    --tag) TAG=1 ;;
    --publish) PUBLISH=1 ;;
    -h | --help)
      usage
      exit 0
      ;;
    -*)
      echo "Unknown option: $argument" >&2
      usage >&2
      exit 2
      ;;
    *)
      if [ -n "$VERSION" ]; then
        echo "Only one version is allowed" >&2
        exit 2
      fi
      VERSION="$argument"
      ;;
  esac
done

if [ -z "$VERSION" ]; then
  usage >&2
  exit 2
fi
if [ "$PUBLISH" = 1 ] && [ "$TAG" = 0 ]; then
  echo "--publish requires --tag" >&2
  exit 2
fi
if ! printf '%s' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+([0-9A-Za-z.-]+)?$'; then
  echo "Not a semantic version: $VERSION" >&2
  exit 2
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
VERSION_FILES=(package.json package-lock.json CHANGELOG.md)

step() {
  printf '\n==> %s\n' "$1"
}

restore_versions() {
  git restore --worktree -- "${VERSION_FILES[@]}" 2>/dev/null || true
}

step "Check branch and working tree"
[ "$(git branch --show-current)" = "main" ] || {
  echo "Releases are cut from main" >&2
  exit 1
}
[ -z "$(git status --porcelain)" ] || {
  echo "Working tree is not clean; commit or stash first" >&2
  exit 1
}
if git rev-parse -q --verify "refs/tags/v$VERSION" > /dev/null; then
  echo "Tag v$VERSION already exists" >&2
  exit 1
fi

step "Set version $VERSION"
node - "$VERSION" "$(date +%Y-%m-%d)" <<'JS'
const fs = require("node:fs");
const [version, today] = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
if (pkg.version === version) {
  process.exit(`package.json already is ${version}`);
}
pkg.version = version;
lock.version = version;
lock.packages[""].version = version;
fs.writeFileSync("package.json", `${JSON.stringify(pkg, null, 2)}\n`);
fs.writeFileSync("package-lock.json", `${JSON.stringify(lock, null, 2)}\n`);

const changelog = fs.readFileSync("CHANGELOG.md", "utf8");
const heading = `## [${version}] - ${today}`;
if (changelog.includes(heading)) {
  process.exit(`CHANGELOG.md already has ${heading}`);
}
const marker = "## [Unreleased]\n";
if (!changelog.includes(marker)) {
  process.exit("CHANGELOG.md has no [Unreleased] section");
}
fs.writeFileSync("CHANGELOG.md", changelog.replace(marker, `${marker}\n${heading}\n`));
JS
# Everything below runs on the bumped version; a rehearsal that fails early restores the files.
KEEP_VERSIONS=0
trap '[ "$KEEP_VERSIONS" = 1 ] || restore_versions' EXIT

step "Lint and type check"
npm run lint
npm run format:check
npm run typecheck

step "Tests with coverage gate"
npm run test:coverage

step "Build and install the packed artifact in a clean directory"
npm run build
npm run smoke:pack

step "Package, SBOM and artifact checks"
rm -rf dist-tarball && mkdir dist-tarball
TARBALL="$(npm pack --pack-destination dist-tarball --silent)"
node -e '
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const [file, version] = process.argv.slice(1);
const pkg = JSON.parse(execFileSync("tar", ["-xOf", file, "package/package.json"], { encoding: "utf8" }));
if (pkg.version !== version) {
  process.exit(`tarball is ${pkg.version}, expected ${version}`);
}
console.log("tarball:", pkg.name, pkg.version);
' "$TARBALL" "$VERSION"
npm sbom --sbom-format cyclonedx > dist-tarball/sbom.cdx.json

if [ "$TAG" = 0 ]; then
  printf '\nPrepared %s: every gate passed, dist/ and dist-tarball/ hold the artifacts and the version files were restored. Rerun with --tag to cut the release.\n' "$VERSION"
  exit 0
fi

step "Commit version files and create tag v$VERSION"
KEEP_VERSIONS=1
git add "${VERSION_FILES[@]}"
git commit -m "chore: 发布 v$VERSION"
git tag -a "v$VERSION" -m "v$VERSION"

if [ "$PUBLISH" = 0 ]; then
  printf '\nTagged v%s. Push the commit and the tag; dist-tarball/ holds the artifacts. Rerun with --publish to publish.\n' "$VERSION"
  exit 0
fi

step "Publish with npm"
npm publish "$TARBALL"

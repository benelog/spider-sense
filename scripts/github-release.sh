#!/bin/sh
# Publishes the GitHub release of a version: builds the single jar from the
# commit the tag vx.y.z names, writes its SHA-256 beside it, and creates the
# release vx.y.z with both attached (RELEASING.md, install.adoc#download).
# The jar is built here and not in CI, because the build resolves Spider Silk
# from mavenLocal until the version it needs is on Maven Central.
#
#   scripts/github-release.sh x.y.z [notes.md]
#
# Without a notes file the release notes are GitHub's generated ones.
set -e
version=$1
notes=$2
if [ -z "$version" ]; then
  echo "usage: $0 x.y.z [notes.md]" >&2
  exit 1
fi
tag="v$version"
jar="spider-sense-$version.jar"
libs=spider-sense-agent/build/libs

fail() {
  echo "$0: $*" >&2
  exit 1
}

cd "$(git rev-parse --show-toplevel)"
grep -qx "version=$version" gradle.properties || fail "gradle.properties does not say version=$version"
git rev-parse -q --verify "refs/tags/$tag" >/dev/null || fail "there is no tag $tag; tag the release commit first"
[ "$(git rev-parse HEAD)" = "$(git rev-parse "$tag^{commit}")" ] || fail "HEAD is not the commit $tag names; check out $tag first"
[ -z "$(git status --porcelain)" ] || fail "the working tree has changes; the jar must be built from $tag as committed"
git ls-remote --exit-code --tags origin "refs/tags/$tag" >/dev/null || fail "$tag is not on origin; git push origin $tag first"
if gh release view "$tag" >/dev/null 2>&1; then
  fail "the release $tag exists already; gh release upload $tag <file> --clobber replaces an asset"
fi
if [ -n "$notes" ] && [ ! -f "$notes" ]; then
  fail "no notes file at $notes"
fi

./gradlew -q :spider-sense-agent:senseJar
[ -f "$libs/$jar" ] || fail "the build did not write $libs/$jar"
printed=$(java -jar "$libs/$jar" --version)
case "$printed" in
  *"$version"*) ;;
  *) fail "the jar says '$printed', not $version" ;;
esac
(cd "$libs" && sha256sum "$jar" > "$jar.sha256")

if [ -n "$notes" ]; then
  set -- --notes-file "$notes"
else
  set -- --generate-notes
fi
gh release create "$tag" "$libs/$jar" "$libs/$jar.sha256" \
  --verify-tag --latest --title "Spider Sense $version" "$@"

# Download what was published and check it against the jar it came from.
check=$(mktemp -d)
gh release download "$tag" --dir "$check" --pattern "$jar*"
(cd "$check" && sha256sum -c "$jar.sha256")
rm -rf "$check"
echo "https://github.com/$(gh repo view --json nameWithOwner -q .nameWithOwner)/releases/tag/$tag"

---
name: release
description: Release a version of Spider Sense from this repository - bump the version everywhere it is written, build and test, commit and push, tag vX.Y.Z, publish the GitHub release with the jar and its SHA-256 attached, cut the docs/X.Y.Z branch of the manual, and say what remains for Maven Central. Use this skill whenever the user asks to release, cut, tag or publish a version of Spider Sense (for example "release 1.1.0", "v1.0.1로 릴리즈해줘", "make a GitHub release"), to attach the jar to a release, or asks how a release is done here.
---

# Releasing Spider Sense

`RELEASING.md` at the repository root is the procedure; this skill is how an agent runs it.
Read it first, and when the two disagree, `RELEASING.md` wins and this file is fixed in the same commit.

A tag, a GitHub release and a docs branch are public the moment they are pushed.
The user's request to release a version is the authorization for every step below; anything else that is public (Maven Central, an announcement) is not, and is left to the user.

## 0. Before anything

```bash
git status --short            # must be empty
git fetch -q && git status -sb | head -1   # main, level with origin/main
git tag --list 'v*'           # the previous release, if any
gh auth status                # gh can create releases
ps aux | grep '[s]pider-sense' # a running demo dies with SIGBUS if its jar is rebuilt: stop it first, or ask
```

The version is the one the user named, written `X.Y.Z` (the tag is `vX.Y.Z`).
If it already exists as a tag or a release, stop and say so.

## 1. Bump the version

1. `version=X.Y.Z` in `gradle.properties`.
2. Every file that writes the old version out, found with `git grep -n '<old>'`:
   - `manual/antora.yml` `project-version`
   - `README.md`: the `curl` download line, the `-javaagent` line, the "is not on Maven Central yet" sentence, the plugin block
   - `skills/spider-sense/SKILL.md` and `skills/spider-sense-sql-tuning/SKILL.md` `metadata.version`, and the plugin line in the table of the first
   - `skills/spider-sense/references/running.md` and `references/cli.md`
   - the examples' READMEs and `examples/spring-orders/.../IndexController.java`, which print `spider-sense-<old>.jar` or `spring-orders-<old>.jar`
   - sample output in `manual/modules/ROOT/pages/cli.adoc`, `modes.adoc`, `pages.adoc`, and `VERSION` in `public/assets/js/dev/mock.js`
3. Leave alone: test fixtures (`*Test.java`, `*.test.js`) and the fictional application jars (`orders-0.1.0.jar`, `my-app-0.1.0.jar`) the manual uses to explain service names.

## 2. Build, commit, push

```bash
./gradlew build
npm test
npm run docs          # fails on a broken xref
```

All three must pass; a failure is fixed, not skipped.
Commit with a plain subject such as `Release 1.1.0` (no conventional-commit prefix, no issue reference), and push to `main`.

## 3. Tag

```bash
git tag -a vX.Y.Z -m "Spider Sense X.Y.Z"
git push origin vX.Y.Z
```

## 4. Release notes

Write them to a file in the scratchpad, not the repository.
Start from what changed since the previous tag: `git log --oneline <previous-tag>..vX.Y.Z`, or for the first release the manual's Introduction.
Group the changes for a user (what is new, what changed, what was fixed), lead with the download, and end with the links:

```markdown
Download `spider-sense-X.Y.Z.jar` below; `spider-sense-X.Y.Z.jar.sha256` is its checksum.

    curl -fLO https://github.com/benelog/spider-sense/releases/download/vX.Y.Z/spider-sense-X.Y.Z.jar
    java -javaagent:spider-sense-X.Y.Z.jar -jar your-app.jar

…

The manual: https://spider-sense.benelog.net
```

Say whether the version is on Maven Central; until it is, the Gradle plugin and the Maven coordinates do not resolve, and the notes must not suggest they do.

## 5. Publish the GitHub release

```bash
scripts/github-release.sh X.Y.Z /path/to/notes.md
```

The script refuses unless `HEAD` is the tagged commit, the tree is clean, the tag is on origin, and no release of that tag exists.
It builds the jar, checks `--version`, writes the `.sha256`, creates the release with both files as the latest one, and downloads them back to verify the checksum.
If it fails after the release was created, fix the asset with `gh release upload vX.Y.Z <file> --clobber` rather than deleting the release.

## 6. Cut the docs branch

```bash
scripts/docs-branch.sh X.Y.Z
```

It pushes `docs/X.Y.Z`, and the Docs workflow republishes the site with that version at its root.
Watch it with `gh run list --workflow docs.yml --limit 3` and `gh run watch <id>`.

## 7. Verify and report

```bash
gh release view vX.Y.Z
curl -fsSLo /dev/null -w '%{http_code}\n' https://github.com/benelog/spider-sense/releases/download/vX.Y.Z/spider-sense-X.Y.Z.jar
curl -fsS https://spider-sense.benelog.net/ | grep -o 'X\.Y\.Z' | head -1   # after the Docs run
```

Report the release URL, the jar's size and SHA-256, the docs run's result, and what is left to the user: Maven Central (the "Maven Central" section of `RELEASING.md`, which needs the signing password and the Central Portal), and removing the "not on Maven Central yet" notes once it is there.

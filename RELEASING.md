# Releasing

A release is one version in `gradle.properties`, tagged `v<version>`, and it reaches users in two places: the GitHub release of that tag, which carries the jar, and Maven Central, where the jar (`net.benelog.spidersense:spider-sense`) and the Gradle plugin with its marker are one signed bundle at that version ([Installation](manual/modules/ROOT/pages/install.adoc) in the manual).
A tag, a GitHub release and a version on Central are all public, and the version on Central is permanent, so every step before them is a check that nothing is left behind.
The `release` skill under `.claude/skills/release/` runs these steps for an agent.

## Every release

1. Set `version` in `gradle.properties`.
   It is the one place the build reads the version from; the plugin's included build reads it from there too, and the plugin's default for the jar it resolves is the same value.
2. Edit by hand every file that writes the version out: `README.md` (the download lines and the plugin block), `manual/antora.yml` (`project-version`, which every manual page reads), both skills' `metadata.version`, the plugin line in the table of `skills/spider-sense/SKILL.md`, and `skills/spider-sense/references/running.md`.
   `git grep -n '<old version>'` names them; the examples' READMEs print the jar's file name too, while a fictional `orders-0.1.0.jar` in the manual and the version fixtures in the tests stay as they are.
3. Run `./gradlew build` and `npm test`, commit, and push to `main`.
   When `protobufVersion` in `spider-sense-server/build.gradle` changed, run an application under the new jar on Java 25: once the four `sun.misc.Unsafe` warning lines no longer appear, drop their row from the table in [When it does not work](manual/modules/ROOT/pages/modes.adoc#when-it-does-not-work) and the sentence in Agent that points to it.
   If the UI, the API or the queries changed since the demo was recorded (the Docs build warns when they did), record it again with `scripts/demo-site.sh record`, and the agent demo with `scripts/agent-demo.sh record` for each agent and language, then `scripts/agent-demo.sh push` ([The published demo](manual/modules/ROOT/pages/design.adoc#the-published-demo)).
4. Tag the commit and push the tag:
   ```bash
   git tag -a v<version> -m "Spider Sense <version>"
   git push origin v<version>
   ```
5. Publish the GitHub release, with the release notes in a file:
   ```bash
   scripts/github-release.sh <version> notes.md
   ```
   It refuses unless `HEAD` is the tagged commit with a clean tree and the tag is on origin, builds `spider-sense-<version>.jar` with `:spider-sense-agent:senseJar`, checks that `--version` prints the version, writes `spider-sense-<version>.jar.sha256`, creates the release `v<version>` with both attached and marked latest, and downloads them back to check the checksum.
   The jar is built locally and not in CI, because the build resolves Spider Silk from `mavenLocal()` until the version it needs is on Maven Central.
   Without a notes file the notes are GitHub's generated ones.
6. Cut the docs branch of the release:
   ```bash
   scripts/docs-branch.sh <version>
   ```
   It creates `docs/<version>` from the tag with the manual versioned as `<version>`, pushes it, and the Docs workflow publishes it at <https://spider-sense.benelog.net> as the latest version, at the site root.
   `main` goes on being built as `main (unreleased)`.
7. Check what a user sees: <https://github.com/benelog/spider-sense/releases/latest> names the version, the `curl` line in `README.md` downloads the jar, and the site root shows the new manual once the Docs workflow has run (`gh run list --workflow docs.yml`).

## Maven Central

The bundle needs the signing key and its password, and the Central Portal is pressed by hand, so this part is the maintainer's.
Until a version is on Central, the IMPORTANT notes in `install.adoc` and `agent-quickstart.adoc`, and the sentence under Quick start in `README.md`, say so; once it is, they come out.

1. Build the bundle from the tagged commit, in two commands because nothing orders the plugin build's publish against the clean:
   ```bash
   export SIGNING_KEY="$(cat .secrets/signing-key.asc)" SIGNING_PASSWORD='…'
   ./gradlew cleanStagingRepository
   ./gradlew centralBundle
   ```
   `build/central-bundle-<version>.zip` holds `net/benelog/spidersense/spider-sense/`, `spider-sense-gradle-plugin/` and `net.benelog.spidersense.gradle.plugin/`, each jar and POM with its `.asc`.
   Without `SIGNING_KEY` the signing tasks are skipped and the bundle is unsigned, which Central rejects; that is the dry run.
2. Upload the zip on the Central Portal (<https://central.sonatype.com/publishing>, **Publish Component**), wait for `VALIDATED`, check the component list, press **Publish**.
   **Drop** discards it instead.
3. Publication takes up to half an hour.
   It is done once <https://repo1.maven.org/maven2/net/benelog/spidersense/spider-sense/> lists the version; the Gradle Plugin Portal proxies Central, so `id 'net.benelog.spidersense' version '<version>'` resolves as soon as it does.

## Trying a version before it is released

`./gradlew publishToMavenLocal` puts the same three artifacts, unsigned, into `~/.m2`.
A project with `mavenLocal()` in `repositories` and in `pluginManagement.repositories` then resolves them like a release, which is the end-to-end test of the plugin outside this repository.

## One-time setup

The namespace `net.benelog` is verified on the Central Portal for the sibling project Spider Silk, and it covers `net.benelog.spidersense`.
The signing key, the portal token and where they live are described in Spider Silk's `RELEASING.md`; this repository uses the same key and the same account.

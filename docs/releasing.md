# Releasing

One version number covers the engine, the API document, the TypeScript, Python and Go SDKs, the integration packages
(`integrations/`), the CLI, the engine image, the all-in-one image and the Helm chart. A release is one tag, `vX.Y.Z`
(or `vX.Y.Z-rc.N`), on a commit of `main`, or on the tip of `release/X.Y.Z` for
[a fix release from its own branch](#a-fix-release-from-its-own-branch). Pushing it runs
[`.github/workflows/release.yml`](../.github/workflows/release.yml). Apart from the first version of a new npm package
(One-time setup, step 5), no one uploads anything by hand, and only the Docker Hub copy uses a stored registry token.

After `verify`, two lines run side by side. The image does not wait for the packages or their approvals, but every
job that publishes a package (`pypi`, `npm`, `cli-npm`, `go-sdk`, `pypi-integrations`, `npm-integrations`, and through
them `cli` and the Homebrew tap) waits for `image`. A release whose image fails a check therefore publishes no package:
0.11.5 put the CLI on npm while its arm64 image failed the vulnerability scan, and `npm install` gave a CLI one version
ahead of the engine, the SDKs and Homebrew.

| Job | Publishes | Guard |
| --- | --- | --- |
| `verify` | nothing | The tag's version is in every package manifest (the integrations' too, whose SDK range must take the SDK of this release), `apps/mirabase-engine/src/version.ts`, `sdk/src/developer/version.ts`, `sdk-python` (`X.Y.ZrcN` spelling), `sdk-go/version.go`, the API document (`schema/developer.tsp`, `schema/package.json`), the MCP Registry entry (`server.json`), the chart's `appVersion`, the AWS template's default image and the engine image of the two Compose files (built from the checkout, or this release's image by tag); the README files and `docs/sdks.md` name no release candidate but this one, and no `@next` in a final release; `CHANGELOG.md` has a dated entry with "Breaking changes" and "Migrations", and `sdk-go/CHANGELOG.md` a heading `## X.Y.Z`; the CLI's GoReleaser configuration is valid (`goreleaser check`); the commit is on `main`, or is the tip of `release/X.Y.Z`, and the CI workflow has passed on it (a run of a pull request does not count). While a CI run of the commit is queued or in progress, or none has started yet, it waits up to 45 minutes; when every run has ended and none passed, it fails at once |
| **Image line** | | |
| `image` ([`release-image.yml`](../.github/workflows/release-image.yml)) | `ghcr.io/<owner>/mirabase-engine:X.Y.Z` (and `X.Y`, `latest` for final versions that are the newest in their line, or overall), for amd64 and arm64 | Each platform is built on a runner of that platform by a job that can only read the repository (`check`): scanned layer by layer for secrets (`release-scan.sh --image`), scanned by Trivy (a fixable critical or high vulnerability stops the release), and started with the README quickstart, all before anything is pushed. A second job (`index`), the first with write access to the registry, pushes exactly those bytes by digest, joins them into one index, and signs and attests the index. Both platforms then pull the index by digest without logging in and run the quickstart. Only after that do the tags appear. An existing `X.Y.Z` is never replaced |
| `dockerhub-engine`, `dockerhub-all-in-one` | the same digests, tags and signatures as `docker.io/<namespace>/mirabase-engine` and `docker.io/<namespace>/mirabase` (namespace: the variable `DOCKERHUB_NAMESPACE`, `mirabase` when unset) | Each runs after its image has its tags, in the environment `dockerhub`. `scripts/publish/dockerhub-sync.mjs` verifies that the release workflow signed the digest for this version, copies the index and its signature by digest (no rebuild, no new signature), and reads both back logged out. An existing `X.Y.Z` that points elsewhere is never replaced, and `latest` never goes back. When the copy fails, or a final release finds no credentials, the job and the run are red; only the release notes wait for it, so every package, the chart and ghcr.io are out all the same: see [Docker Hub](#docker-hub) |
| `image-all-in-one` ([`release-image-all-in-one.yml`](../.github/workflows/release-image-all-in-one.yml)) | `ghcr.io/<owner>/mirabase:X.Y.Z` (and `X.Y`, `latest` as for the engine), for amd64 and arm64 | The all-in-one image (`deploy/all-in-one/Dockerfile`: the engine, PostgreSQL and the embedding model in one container, for trying Mirabase out). Runs after `image` has its tags and builds on the engine digest that `image` signed, never on the Dockerfile's default (`ENGINE_IMAGE`): it first checks the signature and that the engine's `X.Y.Z` points at that digest. Then the same jobs as the engine image: a read-only `check` per platform (secret scan of every layer, Trivy, and `deploy/all-in-one/smoke.sh`: `/health` within 180 seconds, a written file found by search, and an MCP `initialize` answered in `mcp-stdio` mode), `index` (push by digest, sign, attest), the logged-out `smoke` per platform, and `tag` in the `images` environment (a second approval). Only its Docker Hub copy and its notes wait for it: when it fails, the run shows it, the engine, chart and packages are out all the same, and "Re-run failed jobs" retries it |
| `chart` | the Helm chart `oci://ghcr.io/<owner>/charts/mirabase`, version `X.Y.Z`, signed | Runs after the image has its tags; the chart's default image is that tag. A chart version already in the registry is kept. The published chart must render for someone who is not logged in |
| `install-script` | nothing | Runs after the image has its tags, for release candidates too: the tag's `scripts/install.sh` the way a user runs it, logged out of ghcr.io and with `MIRABASE_IMAGE` unset, then the quickstart smoke test on what it installed. It fails when the script does not print "Using the published engine image", meaning it built the engine from the download instead of pulling the tagged image (the package is still private: One-time setup, step 9). While it is red or skipped, `cli` does not start, because the release carries the script, and `install-notes` leaves out the installer line |
| **Package line** | | |
| `notes` | a draft GitHub release: the changelog entry and the notes generated from merged pull requests (notes over 100,000 bytes keep the entry only up to its first list of changes and link to the rest, because GitHub refuses more than 125,000 characters) | an existing draft is reused |
| `sdk` | nothing | Both SDKs are tested and built reproducibly (`scripts/publish/build-sdk.sh`); `scripts/publish/guard.py published` compares every file with PyPI, npm and the website's `SHA256SUMS`: absent is published, identical is skipped, different stops the release; `scripts/publish/release-scan.sh` scans the tarball, wheel and sdist for secrets and internal data and stops the release on a finding |
| `pypi`, `npm` | `mirabase` on PyPI, `@mirabase/sdk` on npm (with provenance) | Trusted publishing; each job waits for `image`, then for approval in its environment |
| `go-sdk` | the tags sdk-go/vX.Y.Z and clients/mirabase-cli/vX.Y.Z (`go get` of the SDK, `go install` of the CLI) | Version, changelog and tests of `sdk-go/`; the CLI's `go.mod` has no `replace` (`go install` would refuse it); an existing tag must point at the same commit |
| `cli-build` | nothing | The before hooks of the CLI's `.goreleaser.yaml` (`go mod verify`, `go test ./...` and the shell completions), in a job without credentials; gives the SHA-256 of the completions' `SHA256SUMS` as an output |
| `cli` | CLI archives (with shell completions), `install.sh` (the tag's `scripts/install.sh`) and `mirabase_X.Y.Z_SHA256SUMS` on the draft GitHub release, the cask in `mirabase/homebrew-tap` | Takes the completions from `cli-build` after checking them against that digest, and runs GoReleaser without its before hooks (`--skip=before`), so no code of the repository or its dependencies runs next to the tap token and the signing credentials. GoReleaser leaves the release a draft (`cli-bundle` publishes it) and never replaces an uploaded file, so once it has uploaded the archives this job cannot run again (Every release, step 3); release candidates do not update the tap. The cask is pushed before the release is public: until `cli-bundle` has published it, a `brew install` of the new version fails to download. CI already built a snapshot of all of it on macOS, and ran the darwin binary (`ci.yml`, job `cli-release`) |
| `cli-attest` | one build provenance attestation, signed with Sigstore, for every file on the release: the CLI archives, `install.sh`, the SDK's npm tarball, wheel and sdist, and both checksum files | Takes `mirabase_X.Y.Z_SHA256SUMS` from `cli` and the SDK's `SHA256SUMS` from `sdk` (the draft is not visible to a token that only reads the repository) and checks each against the digest its job gave, then attests every file they list and the two files themselves. A job of its own, so that a failure (Sigstore is a service of its own) can be re-run without `cli` |
| `cli-bundle` | `mirabase_X.Y.Z.sigstore.json` and `mirabase_X.Y.Z.intoto.jsonl` (the same Sigstore bundle; the second name is the in-toto one that OpenSSF Scorecard and other tools look for) on the GitHub release, then the release itself | Verifies the signed bundle against every file on the draft, the release workflow, tag and commit; a file on the release that the bundle does not cover stops the job. Attaches the bundle and only then publishes the release, so nothing is attached after publication (an immutable release takes no new files). A retry accepts an identical attachment, refuses to replace a different one, and publishes a release that is still a draft |
| `cli-latest` | nothing | Final versions: once the release is published, the repository's `releases/latest` must lead to `vX.Y.Z`, because `scripts/install.sh` without `MIRABASE_VERSION` installs that release. If it does not, open the release, choose Edit, tick "Set as the latest release" and save, then "Re-run failed jobs": this job runs alone |
| `homebrew-verify` ([`homebrew-verify.yml`](../.github/workflows/homebrew-verify.yml)) | nothing | Final versions, once the tap is set up: `brew install` of the cask on macOS (Apple silicon and Intel) and Linux; the installed CLI must report this version, refuse to run without a key, have its completions, and on macOS carry no quarantine attribute. The Intel leg runs but does not decide the result (Homebrew no longer supports macOS on Intel), so the Homebrew line of the notes keys on Apple silicon and Linux |
| `announce` | a discussion in Announcements, linked to a final release (release candidates get none) | Runs once `cli-bundle` has published the release. First runs on the first final release, so it is untested until then. When GitHub refuses (no Announcements category, or one in the Announcement format, which GitHub has refused for release discussions before), the job passes with a warning: open the release, choose Edit, and start the discussion there |
| `cli-npm-build`, `cli-npm` | `@mirabase/cli` and its four platform packages on npm (with provenance), with the tag's version | Built by a job without credentials (Go tests, `packaging/npm/build.mjs --strict`, an install test of the packed files), published, once `image` has passed, by a job in the `npm` environment that first checks the files against the build job's `SHA256SUMS`; platform packages first, so the launcher's optional dependencies resolve at once; a version already on npm with the same bytes is skipped, with other bytes the job stops |
| `mcp-registry` ([`mcp-registry.yml`](../.github/workflows/mcp-registry.yml)) | `server.json`, Mirabase Cloud's MCP endpoint, in the official MCP Registry as `io.github.mirabase/mirabase` | Final versions only, and only once Mirabase Cloud reports this version on `/health` (otherwise a warning; the workflow's daily run publishes it once Cloud has caught up). The name is proved by the workflow's GitHub OIDC token; `server.json` carries the tag's version (`verify` checks it). Off until `MCP_REGISTRY=enabled` |
| `integrations` | nothing | The TypeScript integration packages are built, type-checked and tested against the SDK tarball of this release; the Python ones were tested by CI on the tagged commit. All are packed reproducibly (`scripts/publish/build-integrations.sh`); `guard.py published --integrations` compares each file with npm and PyPI the same way; `release-scan.sh` scans every tarball, wheel and sdist |
| `integrations-check` | nothing | Installs each built package the way its users will, with the SDK of this release and its framework from PyPI or npm, imports it and runs its commands (`scripts/publish/check-integrations.sh`); `twine check --strict` on the Python files. A job of its own because what it downloads is not pinned. Code in a job can replace the run's artifacts, so every job that takes the built files (the SDK's, the integrations', the image files) first checks them against the SHA-256 the job that built them gave as an output |
| `pypi-integrations`, `npm-integrations` | the five Python integrations on PyPI, the seven TypeScript ones on npm (with provenance) | Trusted publishing in the `pypi` and `npm` environments. They start when `image` and `integrations-check` passed and both SDK jobs are done, or were skipped because the SDK files are already out (a re-run), so the SDK is on the registry before anything that requires it; both ask for approval together. `go-sdk` and `cli` do not wait for them |
| **Last** | | |
| `image-notes` | the image digest, the command that verifies its signature, and the chart, in the release notes | Runs when both lines have ended, so it never edits the notes while GoReleaser is adding the archives to the draft (`cli`). Publishing (`cli-bundle`) changes only the draft flag, so the two may run at the same time |
| `install-notes` | "Install this version" in the release notes: a line for each package, Go tag, CLI channel and the installer | Each line is checked first (npm, PyPI, the tags, the release's files, the `install-script` and `homebrew-verify` jobs); a registry that answers anything but found or not found stops the job. A re-run replaces the section |
| `all-in-one-notes` | the all-in-one image's digest, a `docker run` line and the command that verifies its signature, in the release notes | Runs after `install-notes` and only when `image-all-in-one` passed, so the other notes never wait for it |

On npm, a release candidate of a package that already has a final version goes to the dist-tag `next`, so a plain
`npm install` keeps the final one; a package with candidates only takes `latest`, or a plain install would keep
resolving the candidate its first publish tagged (`scripts/publish/guard.py`, `npm_dist_tag`, chooses per package).
Release candidates are pre-releases on PyPI and GitHub, leave the Homebrew tap alone,
and get only their own image tag: `X.Y` and `latest` do not move. Helm installs a release candidate of the chart only
when its version is named (`--version X.Y.Z-rc.N`).

## Where releases go

| What | Where | How |
| --- | --- | --- |
| Source, tags, release notes, CLI archives, the installer (`install.sh`) | `github.com/mirabase/mirabase` | `release.yml` on a `vX.Y.Z` tag |
| Engine image | `ghcr.io/mirabase/mirabase-engine` | `release-image.yml`, on every release tag |
| Engine image, second registry | `docker.io/mirabase/mirabase-engine` (Docker Hub), same digest | `release.yml`, job `dockerhub-engine`; `docker-hub-sync.yml` for whatever is missing |
| All-in-one image | `ghcr.io/mirabase/mirabase` | `release-image-all-in-one.yml`, on every release tag, after the engine image |
| All-in-one image, second registry | `docker.io/mirabase/mirabase` (Docker Hub), same digest | `release.yml`, job `dockerhub-all-in-one`; `docker-hub-sync.yml` for whatever is missing |
| Helm chart | `oci://ghcr.io/mirabase/charts/mirabase` | `release.yml`, after the image |
| TypeScript SDK | `@mirabase/sdk` on npm, in the `mirabase` organization | Trusted publishing (OIDC) from `release.yml`, with provenance |
| Python SDK | `mirabase` on PyPI, owned by the project's PyPI organization | Trusted publishing (OIDC) from `release.yml` |
| Go SDK | the tag sdk-go/vX.Y.Z | `release-go-sdk.yml` |
| CLI on npm | `@mirabase/cli` and its platform packages | Trusted publishing (OIDC) from `release.yml`, with provenance, same version as the tag |
| TypeScript integrations | `@mirabase/langchain`, `@mirabase/langgraph`, `@mirabase/mastra`, `@mirabase/openai-agents`, `@mirabase/vercel-ai`, `@mirabase/mcp` and `@mirabase/migrate` on npm | Trusted publishing (OIDC) from `release.yml`, with provenance |
| Python integrations | `mirabase-langchain`, `mirabase-langgraph`, `mirabase-llamaindex`, `mirabase-crewai` and `mirabase-openai-agents` on PyPI | Trusted publishing (OIDC) from `release.yml` |

What follows a release by itself, and what does not:

| Channel | After the tag and the approvals | When it stays behind |
| --- | --- | --- |
| ghcr.io images, Helm chart, npm, PyPI, Go tags, CLI archives | published by the release run | the run is red; "Re-run failed jobs" |
| Docker Hub, both images | copied by the release run | `docker-hub-sync.yml` copies it after the run and every day; one issue is open while it cannot |
| Homebrew cask | written by the job `cli` of a final release | `published-versions.yml` reports it every day; "Every release", step 3, says what to do by hand |
| MCP Registry | published by the run once Mirabase Cloud has the version | the daily run of `mcp-registry.yml` publishes it after the Cloud upgrade |
| Compose defaults and the versions in the README files | nothing moves them | step 4 of "Every release" (`pin-image.sh`), a reviewed change; `published-versions.yml` reports the Docker Hub lines that stay behind |
| The website's self-hosting pages (`git clone --branch vX.Y.Z`) | nothing moves them: the website is another repository | step 5 of "Every release"; `published-versions.yml` reports it every day until the site names the release |

The publishing accounts are owned by the project's organizations, with two-factor authentication; no workflow holds a
registry token, except the Docker Hub copy: Docker Hub takes GitHub's OIDC identity only from organizations on a Team
or Business plan, so the jobs in the `dockerhub` environment log in with an access token (One-time setup, step 12) and
push nothing but copies of the signed ghcr.io digests. The publishing workflow is switched on (the repository variable `MIRABASE_RELEASE` is `enabled`); each
publishing job waits for approval in its environment. Every npm and PyPI package in the table except
`mirabase-openai-agents` was first published by hand (`@mirabase/sdk` and `mirabase` at 0.4.0, the CLI, its platform
packages and the integrations at 0.11.0-rc.1), so a trusted publisher that has not yet published through the workflow
can expire on npm (One-time setup, step 5); the first release through the workflow creates `mirabase-openai-agents`
on PyPI (One-time setup, step 4). Versions and tags are never re-used: 0.11.0-rc.1 is taken, `v0.11.0-rc.2` was
cancelled (it published no package and tagged no image), `v0.11.0-rc.3` and `v0.11.0-rc.4` are tagged, and `v0.11.0` is the first final version.

`v0.11.0-rc.3` was tagged before the per-package dist-tag above, so its run publishes every npm package under `next`.
The twelve packages that have candidates only (the seven TypeScript integrations, the CLI and its four platform
packages) then keep `latest` on 0.11.0-rc.1, and six of them require an SDK version that was never published. Once
that run's `npm`, `cli-npm` and `npm-integrations` jobs have succeeded, a member of the `mirabase` npm organization, with
two-factor authentication, moves `latest` and deprecates those six by hand. `v0.11.0-rc.4` was tagged with the per-package
dist-tag, so once its run has published, `latest` of those twelve is 0.11.0-rc.4 and only the `npm deprecate` lines are
still needed:

```sh
for p in langchain langgraph mastra openai-agents vercel-ai mcp migrate cli cli-darwin-arm64 cli-darwin-x64 cli-linux-arm64 cli-linux-x64; do
  npm dist-tag add "@mirabase/$p@0.11.0-rc.3" latest
done
for p in langchain langgraph mastra openai-agents vercel-ai migrate; do
  npm deprecate "@mirabase/$p@0.11.0-rc.1" "Needs @mirabase/sdk 0.11.0-rc.1, which was never published. Install 0.11.0-rc.3 or later."
done
```

After 0.11.0, the same member deprecates the `0.0.0-stage` placeholder of all thirteen packages
(`npm deprecate "<package>@0.0.0-stage" "A placeholder. Install the current version."`), and removes the notes on
release candidates from this section.

## Verify a file of a release

For releases that include a Sigstore bundle, use a current GitHub CLI to verify a file before you unpack or install
it. The bundle, `mirabase_X.Y.Z.sigstore.json`, is the signed build provenance of every file on the release: the CLI
archives, the SDK's npm tarball, wheel and sdist, both checksum files, and after 0.11.8 the installer, `install.sh`.
Set `tag` to the release you chose and `file` to the file you want.

```sh
tag=vX.Y.Z
file="mirabase_${tag#v}_linux_amd64.tar.gz"
bundle="mirabase_${tag#v}.sigstore.json"
gh release download "$tag" --repo mirabase/mirabase --pattern "$file" --pattern "$bundle"
gh attestation verify "$file" --bundle "$bundle" --repo mirabase/mirabase \
  --signer-workflow mirabase/mirabase/.github/workflows/release.yml --source-ref "refs/tags/$tag"
```

The same bundle is also attached as `mirabase_X.Y.Z.intoto.jsonl`, the in-toto name for a file of attestations (one
Sigstore bundle per line), which OpenSSF Scorecard and other tools look for; `--bundle` takes either file.
`slsa-verifier` does not accept it: it trusts only provenance from the builders of slsa-github-generator, and this
provenance names the release workflow of this repository as its builder. Without `--bundle`, `gh attestation verify`
fetches the same attestation from GitHub; that also works for older releases that have attestations but no bundle.

A release published while the repository has immutable releases on also carries GitHub's release attestation:
`gh release verify "$tag" --repo mirabase/mirabase` checks the release, and
`gh release verify-asset "$tag" "$file" --repo mirabase/mirabase` checks that a downloaded file is the one published.

## Every release

0. Before the version change, read the pins by hand: the action SHAs in `.github/workflows/` (here and in
   `mirabase/skills`), the scanner versions and checksums in `release-image.yml` and `scripts/publish/`, the base
   image digest in the Dockerfile, and the third-party images of the Compose files (`docker-compose.yml`,
   `compose.quickstart.yml`, `scripts/dev/docker-compose.object-store-test.yml`, `scripts/dev/docker-compose.test.yml`,
   `scripts/dev/docker-compose.dev.yml`), with the copies of them in `.github/workflows/ci.yml` and in
   the chart's `embeddings` values. Dependabot proposes the actions, the npm, uv and Go dependencies, the base images and the Compose images
   every week (`.github/dependabot.yml`), and `.github/workflows/apk-pins-refresh.yml` the Alpine package revisions
   every day: merge or close their open pull requests first. While the repository App is not set up, the Alpine run opens
   an issue instead ("The Alpine package pins of the images are out of date") with a link that opens the pull request. Nothing proposes the scanner versions and checksums, so
   read those by hand. If `.github/workflows/published-versions.yml` has an issue open, read it: it says which
   published image or package main and the registries disagree on. While Dependabot security updates are off
   (One-time setup, step 3), also read the open alerts (Security → Dependabot): fix each in a pull request or dismiss
   it with a reason.
   Check the model presets the same way ([Model presets](#model-presets)): each model in `deploy/models/presets.json`
   against its provider's public pages, then, with a key for each provider,
   `./scripts/setup-models.sh --provider <id> --yes` on the starter (it ends with the deep check: a summary and a memory
   extraction). Set `checked_at`, update the table in that section, and set `verified_at` for each preset whose check
   passed; a preset that fails gets a new model in the same change. Paste one real check into the sample output of
   [Configuration](configuration.md#one-command).
1. In one change to `main`, with the title `chore(release): X.Y.Z` (for now made in the maintainers' repository and
   exported, like every change:
   [CONTRIBUTING.md](../CONTRIBUTING.md#how-approved-pull-requests-reach-main-for-now)): set the version everywhere
   `verify` checks (`python3 -I scripts/publish/guard.py versions --tag vX.Y.Z` lists what does not match), regenerate the API document and the SDK types, and move "Unreleased" in
   `CHANGELOG.md` under `## [X.Y.Z] - YYYY-MM-DD` (and add `## X.Y.Z` to `sdk-go/CHANGELOG.md`). Run `uv lock` in
   each `integrations/python/<package>/`: the lockfile records the version of the package and of the SDK, and CI
   checks it (`UV_LOCKED=1`). **From the second release on**, in the same change, name the release's own image in
   the Compose files: `scripts/publish/pin-image.sh --tag-only X.Y.Z` sets `ghcr.io/mirabase/mirabase-engine:X.Y.Z`
   (tag only) in both, where `main` still names the previous release's image by digest. `verify` refuses a tag whose
   Compose files name another release's image: a checkout of it, and `scripts/install.sh`, would start that engine
   and its migrations. Until the image is published, `main` and a checkout of the tag build it from the source (the
   image line keeps its `build:`): `docker compose up` ignores the failed pull of a service that can be built, and
   `up --build` does not pull it. CI checks both on every commit (job `deploy-templates`, "Compose builds an engine
   image it cannot pull"), so the green run of step 2 has checked them; if that check is ever red, do not name the
   unpublished image: leave the Compose files building from the checkout (`mirabase-engine:local` with
   `pull_policy: never`, as in the first release; `verify` accepts it) and name the image in step 4 only.
   **First release:** the tree carries `0.11.0-rc.3` (`0.11.0rc3` for Python) in every one of those files. A further
   candidate (see "Rehearsing a release") sets `0.11.0-rc.N` everywhere and gets its own changelog entry; `v0.11.0`
   sets 0.11.0 everywhere and gets its own dated `## [0.11.0]` entry (`guard.py versions --tag v0.11.0` lists every
   file still on the candidate). Leave the Compose files alone: they build the image locally until step 4.
2. Tag only after CI is green on that commit of `main`. `verify` waits up to 45 minutes for a CI run that is still
   going, but refuses a commit whose CI runs have all ended without passing. A commit on `main` whose subject starts
   with `chore(release)` (step 1) gets a CI run of its own, which no later push cancels or replaces; of other commits
   that reach `main` while a run is going, only the newest gets one. A commit with another subject may have had its
   waiting run replaced: re-run it when no other run on `main` is going. If the run was cancelled or failed for a reason
   outside the commit (a runner, the network), open it and use "Re-run all jobs" (a job that got no runner starts again
   by itself, at most twice: `retry-lost-jobs.yml`); if the tag is already pushed and `verify` failed on it, re-run the
   release's failed jobs once CI is green.
   Tag the commit that carries the version and the dated changelog, and push the tag, after the preflight passes:
   ```sh
   scripts/publish/preflight.sh vX.Y.Z
   git tag -a vX.Y.Z -m "Mirabase X.Y.Z" && git push origin vX.Y.Z
   ```
   A tag can never move, so the preflight checks first what `verify` checks: `guard.py versions --tag`, that the
   commit is on `main` (or is the tip of `release/X.Y.Z`), and that the latest `ci.yml` run for it has completed and
   passed; it refuses while that run is queued, in progress, failed or cancelled (0.11.2 was lost to a tag pushed while
   CI was still running). It also warns, without refusing, when the all-in-one package cannot be pulled logged out
   (One-time setup, step 9). It refuses while the images pin an Alpine revision that Alpine no longer serves, because the
   image could not be built. It needs `gh` logged in and Node.js, and changes nothing.
   **First release:** just before the tag, recreate every npm trusted publisher that has not published yet (One-time
   setup, step 5), so that each has the full 48 hours; then tag and approve within them.
3. The image line asks first, in the `images` environment, after every scan and both quickstart runs have passed;
   approve it to give the image its tags. Only then do `pypi`, `npm` and `cli-npm` ask under the run's "Review
   deployments"; approve them, and then `pypi-integrations` and `npm-integrations`, which ask together once both SDK
   jobs are done. If the image fails, nothing asks and no package is published: fix the cause and re-run the failed
   jobs, or, when the fix needs a new commit, release the next patch version (a tag never moves). If a job fails, fix the cause and use
   "Re-run failed jobs": jobs that passed do not run again, a job that runs again runs all its steps and skips what
   is already published, and the image has no tag until every check on it has passed. Never "Re-run all jobs": a build on a newer runner image can give other bytes, and a version that is
   partly published cannot change. If `integrations-check` fails because a framework's newest release is broken (the
   SDK still goes out), re-run it once the framework is fixed, or release the integrations with the next patch version.
   **`cli` is the exception**: once GoReleaser has uploaded the archives to the draft, a second run stops on the
   archives already uploaded (`replace_existing_artifacts: false`). The jobs `cli-attest`, `cli-bundle` and
   `cli-latest` can each be retried without rebuilding the archives; until `cli-bundle` has passed, the release stays
   a draft. If `cli` itself failed after uploading (for example while pushing the cask), a re-run fails the same way,
   and the jobs after it were skipped: the archives and `install.sh` of that version keep no provenance attestation,
   the release is still a draft, and a cask that was not pushed comes with the next final version (One-time setup,
   step 6). A published release takes no new files, so first check that the draft has `install.sh`; if it does not, run
   `gh release upload vX.Y.Z scripts/install.sh` in a checkout of the tag, or `releases/latest/download/install.sh`
   answers 404. Then publish the draft from the release's Edit page (for a final version, with "Set as the latest
   release"). For a final version, then finish the rest by hand:
   - Run `homebrew-verify` (if the cask was pushed) and `mcp-registry`: Actions → the workflow → Run workflow, with
     the version. Once `homebrew-verify` has passed, add its Homebrew line to "Install this version".
   - Start the Announcements discussion from the release's Edit page.
   - Check that `releases/latest` leads to the release (see `cli-latest` in the table above).

   **The Homebrew window.** For a final version, `cli` pushes the cask while the release is still a draft, so
   a `brew install` of the new version fails to download it until `cli-bundle` has published the release. If
   `cli-attest` or `cli-bundle` cannot pass soon, do one of these:
   - Fix the cause and "Re-run failed jobs"; `cli-bundle` publishes the release when it passes.
   - Publish the draft by hand from its Edit page, with "Set as the latest release". The release then has no
     provenance, and once releases are immutable it never gets any: nothing can be attached after publication.
   - Revert the tap's commit for this version in `mirabase/homebrew-tap`, so the cask installs the previous version
     until the release is out; revert that revert once `cli-bundle` has published it.

   **A retry that refuses a different bundle.** `cli-bundle` never replaces a bundle already on the release. If a
   re-run stops on "A different mirabase_X.Y.Z.sigstore.json (or .intoto.jsonl) is already on the release" while the
   release is still a draft, delete `mirabase_X.Y.Z.sigstore.json` and `mirabase_X.Y.Z.intoto.jsonl` from the draft
   (Edit, then the delete button next to each file) and "Re-run failed jobs".
4. **After the image is out** (the `image` job is green and the release notes show the digest), point the Compose files
   at it in a follow-up change to `main`, pinned by digest:
   ```sh
   scripts/publish/pin-image.sh X.Y.Z sha256:<digest from the release notes>
   ```
   The script first asks the registry, without credentials, whether that digest can be pulled and whether `X.Y.Z`
   points at it, and changes nothing otherwise. It sets the default image in `compose.quickstart.yml` and
   `docker-compose.yml` and removes `pull_policy: never`, so both pull the published image (to run an image built
   from the checkout, set `MIRABASE_IMAGE=mirabase-engine:local` and use `up -d --build`). **First release only**, in the same change: update the comment above each image line and the
   sentences the script lists (the READMEs in every language, `AGENTS.md`, `CONTRIBUTING.md`, the pages under `docs/`
   and the package READMEs) that say the first start builds the image, that an image setting is "required until the
   first release", or that a package is to be built from the checkout until the version is published. This is never
   part of step 1: until the digest exists, a fresh clone of `main` must keep building the image, or it cannot start. Release candidates skip this step.
   The same command moves the engine's Docker Hub lines (`docker.io/mirabase/mirabase-engine:X.Y.Z` in the README
   files and `docs/troubleshooting.md`), but only when Docker Hub, asked logged out, serves `X.Y.Z` at the same
   digest: otherwise it leaves them on the version they name and says so, and running it again once the copy is there
   moves them. It never fails on Docker Hub.
   For a final version, the same command moves the clone lines of the README files and `docs/`
   (`git clone --branch vX.Y.Z --depth 1 …`) to this release. They name the newest release whose image is published,
   and only this step moves them: a clone of a tag whose image is not out, or of `main` between step 1 and this step,
   builds the engine from the source, which takes 6 to 15 minutes.
   The same command also moves the default engine of the all-in-one image (`ARG ENGINE_IMAGE` in
   `deploy/all-in-one/Dockerfile`), so that a build from `main` without arguments starts from this release. Then the
   `docker run` line under "Run it in one container" in the README files (all seven languages): it names the Docker
   Hub copy, `mirabase/mirabase:X.Y.Z`. The same command moves it too, when Docker Hub serves that version at the digest
   ghcr.io has; otherwise get the copy there first ([Docker Hub](#docker-hub)) and run the command again. Before you
   merge, run the line once as written, with the bundled embedding model, on amd64 and on arm64 (`deploy/all-in-one/smoke.sh`
   in the release runs with `MIRABASE_EMBEDDING=hash` and never downloads the model). The daily check `published-versions.yml` reports a README or
   troubleshooting line that stays behind once Docker Hub has the release.
   **Final versions:** once npm serves `@mirabase/mcp@X.Y.Z`, set `INSTALLER_VERSION` in
   `apps/developer-console/src/agent-prompt.ts` to `X.Y.Z` in the same follow-up change (or one of its own, if the
   image is late). The console's agent prompts run that exact installer; CI fails while npm does not serve it or its
   installer does not take `--auth` (`node apps/developer-console/scripts/check-installer-pin.mjs`), so never set it
   in step 1. In the same way, once npm serves `@mirabase/migrate@X.Y.Z`, set that version in
   `examples/migrate-from-mem0/run.sh`.
5. Copy the three SDK files from the GitHub release to the website (`public/sdk/`, byte for byte) and append the SDK
   lines shown in the run summary to its `SHA256SUMS`. For a final version, also move the release its self-hosting pages
   name (`git clone --branch vX.Y.Z`) and publish it.
6. **Final versions:** tag the plugin repository, `mirabase/skills`, with the same `vX.Y.Z` at the commit whose
   `.claude-plugin/plugin.json` carries `X.Y.Z` (its CI fails a tag that names another version), and publish a GitHub
   release from that tag. Users pin the plugin by that tag ([MCP, Claude Code](mcp.md#claude-code)), so every final
   version needs one. Before tagging, check the skills' install and status sentences (the CLI paragraph of
   `skills/mirabase-sync/SKILL.md`) against what this release published on npm, Homebrew and the GitHub release:
   neither the sentences `pin-image.sh` lists (step 4) nor `guard.py` cover that repository.
7. **Final versions:** move the npm dist-tag `next` of every package whose `next` is an older release candidate to
   this version, so `npm install <package>@next` does not install a candidate older than `latest`. The workflow cannot
   do it: the trusted publishers allow `npm publish` only (One-time setup, step 5). Once `npm`, `cli-npm` and
   `npm-integrations` have succeeded, a member of the `mirabase` organization, with two-factor authentication, runs:
   ```sh
   V=X.Y.Z
   for p in sdk cli cli-darwin-arm64 cli-darwin-x64 cli-linux-arm64 cli-linux-x64 \
            langchain langgraph mastra openai-agents vercel-ai mcp migrate; do
     next=$(npm view "@mirabase/$p" dist-tags.next 2>/dev/null) || continue
     # Only a candidate of this version or an earlier one; a candidate of a later version keeps `next`.
     [ -n "$next" ] && [ "$next" != "$V" ] && [ "$(printf '%s\n' "${next%%-*}" "$V" | sort -V | tail -n 1)" = "$V" ] &&
       npm dist-tag add "@mirabase/$p@$V" next
   done
   ```

A version that is out cannot be changed or re-used. If something is wrong, deprecate it on npm, yank it on PyPI and
release the next patch version. For a vulnerability, follow [SECURITY.md](../SECURITY.md#how-a-fix-is-released):
fix it in the advisory's private fork, release the patch version, then publish the advisory with the affected and
fixed versions, mark the vulnerable GitHub releases as such in their notes, and deprecate or yank the vulnerable
packages. Image tags of a vulnerable version stay (deployments pinned to them must keep pulling); `X.Y` and `latest`
move to the fixed version with its release. A run that failed part-way can be re-run: jobs that passed do not run
again, and a job that runs again skips what it already published (except `cli`, see step 3).

### A fix release from its own branch

Use this when `main` holds work that has to wait for the next minor version, and a security or bug fix cannot wait. The
release then has only the fixes.

A vulnerability that is not public yet does not go to `main` first: fix it in the private fork of its advisory
([SECURITY.md](../SECURITY.md#how-a-fix-is-released)) and publish the fix with the release. Do steps 1 to 3
without it and push the release branch before you create the fork. GitHub runs no CI there, so run the checks on your
machine. It merges all open pull requests of an advisory at once and only when none has a conflict: open exactly one for
`main` (GitHub blocks the merge when there are two) and one for the release branch. The merge makes the fix public while
CI, the approvals and the release still lie ahead, so merge only when you can go straight on: add the `CHANGELOG.md`
entries, then do steps 4 to 6.

1. Create the branch from the last release and pick the fixes from `main`, the oldest first:
   ```sh
   git switch -c release/X.Y.Z vA.B.C
   git cherry-pick -x <commit>
   ```
   Also pick the follow-up change of vA.B.C (its step 4): the tag is older than it, so its README files and the
   all-in-one Dockerfile still name the release before. A release runs the workflow and the scripts of the tagged commit,
   and those of v0.11.8 and older accept only commits of `main`: on a branch from one of them, also pick the change that
   added `scripts/publish/release-commit.sh` ([#461](https://github.com/mirabase/mirabase/pull/461)). Leave out every fix that would stop something users do today. A
   fix with a migration goes out only together with every earlier unreleased migration on `main`, under the same numbers
   ([Numbering](../apps/mirabase-engine/src/migrations/README.md#numbering)); otherwise it waits for the next minor
   version. Give each pick only its own changelog entry: Git may merge entries of other changes into `CHANGELOG.md`.
   When the author of a fix is not a maintainer, end the message of the pick with a `Co-authored-by` line for them: the
   release notes list the contributors from those lines.
2. The daily jobs that watch the Alpine and Node.js pins look only at `main`. On the branch, run
   `node scripts/quality/apk-pins-refresh.mjs --write`, which moves the Alpine pins, and
   `node scripts/quality/node-security-pin.mjs`, which only checks: when it names a newer Node.js security release, move
   every `node:` base to it, by tag and digest, or pick the change that did so on `main`.
3. Do steps 0 and 1 of [Every release](#every-release) on the branch, then push it.
4. A push to a release branch starts no CI. Start it by hand, with the builds of the images and the test of the chart:
   ```sh
   for workflow in ci.yml image-cold-build.yml release-image.yml helm-kind.yml; do
     gh workflow run $workflow --ref release/X.Y.Z
   done
   ```
   Wait until all four have passed: `preflight.sh` and `verify` look only at `ci.yml`. If the branch has
   `rolling-upgrade.yml` and a fix touches migrations, jobs or ingest, start that one too.
5. Have a second person read `git diff vA.B.C release/X.Y.Z`.
6. Go on with step 2 of [Every release](#every-release) and tag the tip of the branch. `preflight.sh` and `verify`
   accept that commit and no other commit of the branch. Then push nothing more to the branch, and do not delete it,
   until the release run has ended: `verify` compares the tag with the tip every time it runs, and GitHub lets the
   workflow token push the Go tags only while the workflow files of the tagged commit are on a branch. If GitHub refuses
   them all the same (the job `go-sdk` fails in its step "Tag"), push both yourself, then use "Re-run failed jobs"; the
   job accepts tags that already point at this commit:
   ```sh
   for tag in sdk-go/vX.Y.Z clients/mirabase-cli/vX.Y.Z; do
     git push origin "vX.Y.Z^{commit}:refs/tags/$tag"
   done
   ```
7. The follow-up change of step 4 goes to `main`. In the same change, copy the dated section of `CHANGELOG.md` and the
   `## X.Y.Z` entry of `sdk-go/CHANGELOG.md` to `main`, and remove from "Unreleased" what this release shipped. Also set
   `version` and `appVersion` in `deploy/helm/mirabase/Chart.yaml` and the default image in `deploy/aws/mirabase.yaml`
   to X.Y.Z: in a normal release step 1 moves them on `main`, and `pin-image.sh` does not, so a checkout of `main`
   would go on installing the engine without the fixes. Then read what `git grep -nF A.B.C -- '*.md'` still finds: the
   `go get` lines (the README files in every language, `docs/sdks.md`, `sdk-go/README.md`) and the two versions in
   `docs/self-hosting.md` move to X.Y.Z, and a sentence about what the published A.B.C image lacks names X.Y.Z when that
   image lacks it too.

Publish the fix release before the next version from `main`: npm's `latest`, the Homebrew cask and `releases/latest`
(the version `scripts/install.sh` installs) name the final version that was published last, even when its number is
lower. The image tags `X.Y` and `latest` go by the number instead.

### Model presets

`deploy/models/presets.json` records two dates. `checked_at` is the day every model name was last looked up on the
provider's own public pages below, which needs no key. `verified_at`, per preset, is the day a maintainer ran the preset
with a live key and the deep check passed; it stays empty until then, and the setup says so.

| Preset | Model | Checked on 2026-12-24 against |
|---|---|---|
| openai | `gpt-6-luna`; transcription `whisper-1` | OpenAI's [deprecations page](https://developers.openai.com/api/docs/deprecations): `gpt-6-luna` is the replacement it names for `gpt-5-nano`, which shut down on 2026-12-11, and for `gpt-4o-mini` and `gpt-4.1-mini`, which shut down on 2027-01-14; `gpt-5-mini`, the earlier preset, shut down on 2026-12-11 too, and `whisper-1` shuts down on 2027-02-26. The [model page](https://developers.openai.com/api/docs/models/gpt-6-luna): Chat Completions, image input, reasoning effort `none`, `low`, `medium`, `high`, `xhigh`, `max` |
| anthropic | `claude-haiku-4-5` | Anthropic's [model deprecations page](https://platform.claude.com/docs/en/about-claude/model-deprecations): `claude-haiku-4-5-20251001` active |
| gemini | `gemini-3.5-flash-lite` | Google's [Gemini models page](https://aistudio.google.com/docs/models): stable |
| dashscope | `qwen3.7-flash` | Alibaba Cloud Model Studio's [pricing page](https://www.alibabacloud.com/help/en/model-studio/model-pricing), International (Singapore): listed, the same as `qwen3.7-flash-2026-07-15` |
| openrouter | `openai/gpt-6-luna` | OpenRouter's [model page](https://openrouter.ai/openai/gpt-6-luna) |
| deepseek | `deepseek-flash` | DeepSeek's [pricing page](https://api-docs.deepseek.com/quick_start/pricing): listed, thinking by default |
| groq | `openai/gpt-oss-120b`; transcription `whisper-large-v3-turbo` | Groq's [models page](https://console.groq.com/docs/models): both production models |
| mistral | `mistral-small-latest` | Mistral's [Small 4 announcement](https://mistral.ai/news/mistral-small-4/) (`mistral-small-2603`, text and image input). The alias itself is not on Mistral's models page; only a live check confirms it |

### Rehearsing a release

Two ways to try the pipeline before a final version, from the cheapest:

- **Dry run of the image** (publishes nothing, needs no setup, any branch): Actions → `release-image` → "Run
  workflow". It builds both platforms on their own runners, runs both scans and the quickstart on each, and stops
  before the first push. Actions → `release-image-all-in-one` → "Run workflow" does the same for the all-in-one
  image, built on the Dockerfile's default engine (the last published one). While that default is 0.11.8 or older, its
  secret scan fails on files of the Node image in the engine's lower layers; run `image-cold-build` instead.
- **A release candidate** (`vX.Y.Z-rc.N`, the whole pipeline): the tree must carry `X.Y.Z-rc.N` in every file `verify`
  checks and `CHANGELOG.md` an entry `## [X.Y.Z-rc.N] - YYYY-MM-DD`. Everything is published for real, under
  pre-release names: npm `next`, a PyPI pre-release, a GitHub pre-release, the image tag `X.Y.Z-rc.N` alone, the chart
  version `X.Y.Z-rc.N`. A candidate's version cannot be re-used either; the next attempt is `-rc.N+1`.

The first tag pushed to a new repository stops twice, by design: at `image` → "Anonymous pull" and at `chart` → "The
chart installs for someone who is not logged in". The registry creates both of these packages as private. The first tag after
the all-in-one image joined the release stops a third time, at `image-all-in-one` → "Anonymous pull", for the package
`mirabase`. Make each public
(One-time setup, step 9) and use "Re-run failed jobs"; at that point the image is signed but has no tag yet, so
nothing has to be repeated. Do this with a release candidate, not with the first final version.

How anyone verifies what a release published is in
[Self-hosting, "Verify a release"](self-hosting.md#verify-a-release); run those commands on the first candidate.

### The release scan

`scripts/publish/release-scan.sh` runs gitleaks (default rules plus `scripts/publish/gitleaks-release.toml`) and
trufflehog (never verifying candidates against third parties) over every package and every image layer (a file removed
by a later layer still ships in the lower one), and flags files that must not ship: environment files, logs, databases,
credentials and source maps of our own code. A finding that is not a secret is added to
`scripts/publish/release-scan-allowlist.tsv` with the reason, after a maintainer has read it; project rules are never
allowlisted. A real secret is rotated first, then removed from the build, then the release is built and scanned again.
Run it locally the same way. Build the packages first, in a full (not shallow) clone:

```sh
python3 -m venv .venv-release && .venv-release/bin/pip install --only-binary :all: --require-hashes -r scripts/publish/python-build-requirements.txt
.venv-release/bin/pip install twine==6.2.0
pnpm install --frozen-lockfile
PYTHON=.venv-release/bin/python scripts/publish/build-sdk.sh release
python3 -m venv .venv-integrations && .venv-integrations/bin/pip install --only-binary :all: --require-hashes -r scripts/publish/integrations-build-requirements.txt
PYTHON=.venv-integrations/bin/python scripts/publish/build-integrations.sh release/mirabase-sdk-X.Y.Z.tgz release-integrations
PYTHON=python3.13 scripts/publish/check-integrations.sh release release-integrations   # Python 3.11 to 3.13; installs from PyPI and npm into temporary folders
docker build -f apps/mirabase-engine/Dockerfile -t mirabase-engine:local .
```

`build-integrations.sh` links the integrations to the release's SDK in place of the one packed from `sdk/`; run
`node integrations/scripts/sdk.mjs` afterwards to develop against the checkout's SDK again.

Then scan them:

```sh
scripts/publish/release-scan.sh --out /tmp/scan --npm release/mirabase-sdk-X.Y.Z.tgz \
  --wheel release/mirabase-X.Y.Z-py3-none-any.whl --sdist release/mirabase-X.Y.Z.tar.gz --image mirabase-engine:local
```

`--npm`, `--wheel` and `--sdist` can be repeated; the `integrations` job passes every file of `release-integrations/`.

The workflows print and upload only `SUMMARY.md`, which anyone can read: counts per category and the result, never a
matched value, a file, a private rule name or an e-mail address. When a scan fails in CI, run it locally on the same
files with the same command and the same private rules (a file with `--private-rules`, or the file's content in
`MIRABASE_RELEASE_SCAN_RULES`), and read the rule, file and line of each finding in `reports/DETAIL.md` under `--out`.
E-mail addresses never fail the scan, so CI shows only how many there are: before tagging, run the scan locally and
read them in `reports/DETAIL.md`.

## One-time setup

Done once by an owner of the GitHub organization and of the PyPI and npm projects.

1. **Repository variables**: `MIRABASE_RELEASE=enabled` (nothing runs without it), `MIRABASE_SITE_SUMS_URL`
   (the website's `SHA256SUMS`; leave it empty to skip that comparison), `HOMEBREW_TAP_APP_ID`.
2. **Environments** (Settings → Environments), each limited to tags matching `v*`, and `dockerhub` to the branch `main` as
   well (under "Deployment branches and tags" choose "Selected branches and tags" and add the tag rule `v*`; without it
   any branch could use the environment and its publisher identity):
   - `pypi` and `npm`: required reviewers (the maintainers); turn on "Prevent self-review" once there are two or more.
   - `homebrew`: no reviewers; secret `HOMEBREW_TAP_APP_PRIVATE_KEY`.
   - `images`: used by the last job of the image line, the one that gives the checked and signed image its tags.
     Required reviewers: the project lead (and, once there are two or more, the maintainers, with "Prevent
     self-review"), so that a pushed tag never makes `X.Y.Z` and `latest` appear without a person confirming. The
     approval comes after every scan and both quickstart runs.
   - `dockerhub`: the Docker Hub credentials (step 12). No reviewers. The one environment that also accepts the branch
     `main`, because the daily `docker-hub-sync.yml` runs there.
3. **Rulesets** (Settings → Rules → Rulesets):
   - Tags `v*`, `sdk-go/*` and `clients/mirabase-cli/*`: nobody updates or deletes them, and only maintainers create
     `v*`. `sdk-go/*` and `clients/mirabase-cli/*` have no creation rule: the release creates them with the workflow
     token, and a repository ruleset does not accept the GitHub Actions app as a bypass actor.
   - Branch `main`: changes arrive by pull request, the `CI` checks are required, no force pushes, no deletion. A
     normal release only tags commits of `main`, so this is what a second person has reviewed.
   - Branches `release/*`: two rulesets, because a bypass actor skips every rule of its ruleset. One lets only
     maintainers create and push them (creation and update restricted, maintainers as bypass actors); the other forbids
     force pushes and deletion for everyone (no bypass actor). Set up both before the first such branch is pushed:
     `verify` accepts the tip of such a branch as it accepts a commit of `main`.
   - **Private vulnerability reporting**: turn it on (Settings → Security → Advanced Security) in `mirabase/mirabase`
     and in `mirabase/skills`. [SECURITY.md](../SECURITY.md) sends reporters there.
   - **Code scanning and security updates**: turn on CodeQL default setup and Dependabot security updates (Settings →
     Security → Advanced Security) in `mirabase/mirabase` and in `mirabase/skills`. While security updates are off, a
     vulnerable dependency raises an alert and nothing more, and Every release, step 0, triages the alerts by hand.
   - **Dependency updates**: turn on **Allow auto-merge** (Settings → General) in `mirabase/mirabase`, and give the
     repository review App the permissions and Dependabot secrets of
     [Dependency maintenance](review-bot.md#dependency-maintenance). Until then Dependabot's patch updates wait for a
     maintainer, and the daily Alpine pin run opens an issue with a link that opens the pull request.
4. **PyPI**: every project in the `mirabase` organization has the trusted publisher owner `mirabase`, repository
   `mirabase`, workflow `release.yml`, environment `pypi` (project → Settings → Publishing).

   A new project gets the same four values as a pending publisher, on the organization's Publishing page, before the
   release that first carries it. The first token a release mints in the `pypi` environment (usually in the `pypi`
   job) creates the project in the organization with that publisher, whichever project the job uploads. PyPI matches a
   pending publisher by those four values alone, so never have two pending at once. `mirabase-openai-agents` has one
   now, and the first release creates it.

   If that first mint fails with `rate-limited`, the pending publisher stays: re-run the failed jobs later. If someone
   else registered the name first, the mint fails once ("project already exists") and PyPI drops the pending
   publisher. Re-run the failed jobs: the SDK goes out, and `pypi-integrations` fails on that package; release it
   under another name in a later version.
5. **npm**: each of the thirteen packages (`@mirabase/sdk`, `@mirabase/cli`, `@mirabase/cli-darwin-arm64`,
   `@mirabase/cli-darwin-x64`, `@mirabase/cli-linux-arm64`, `@mirabase/cli-linux-x64` and the seven integrations) has
   the trusted publisher organization or user `mirabase`, repository `mirabase`, workflow filename `release.yml`,
   environment `npm`, allowed to run `npm publish` (the workflow publishes directly; `npm dist-tag` stays off, as
   `npm publish --tag` sets the tag). Its "Publishing access" requires two-factor authentication and disallows tokens
   (`npm access set mfa=publish <package>`). The publisher is set on the package's Settings → Trusted publishing page,
   or with npm 11.15.0 or newer (for `npm trust`):
   ```sh
   npm trust github <package> --repository mirabase/mirabase --file release.yml --environment npm --allow-publish
   ```
   A trusted publisher expires if its package has not published through it within 48 hours of its creation; the first
   publish makes it permanent, and recreating an expired one starts a new 48 hours. Before a release in which a package
   publishes through its publisher for the first time, recreate that publisher just before the tag, so that it has the
   full 48 hours. If a publish fails because it expired, recreate it and use "Re-run failed jobs".

   **A new npm integration package.** npm takes a trusted publisher only for a package that exists, so the first
   version of a package added later is published by hand, from the bytes the release built (PyPI needs no such step,
   see step 4; a new CLI platform package goes the same way, with `cli-npm` and its `cli-npm-release` artifact):
   1. On the first release that carries the package, `npm-integrations` publishes the packages before it and stops at
      it, because it is not on npm yet.
   2. Download the run's `integrations-release` artifact (the bytes the workflow built, scanned and installed) and
      unpack it into a new, empty folder. In it, check the files the way the publish jobs do: SHA256SUMS is the one the
      `integrations` job summed, every file matches it, and there is no other file.
      ```sh
      shasum -a 256 SHA256SUMS   # must print the digest in the integrations job's summary
      shasum -a 256 -c SHA256SUMS
      [ "$(ls -A | sort)" = "$({ awk '{print $2}' SHA256SUMS; echo SHA256SUMS; } | sort)" ] && echo "no other files"
      ```
   3. With two-factor authentication, as a member of the `mirabase` organization, publish that package's file and no
      other:
      ```sh
      npm publish <file>.tgz --access public --tag latest   # a new package has no final version yet, so latest
      ```
   4. "Re-run failed jobs": `npm-integrations` skips the file that is now on npm and publishes the rest.
   5. No more than 48 hours before the next tag, give the package the trusted publisher and "Publishing access" above.

   That first version has no provenance statement; every later version does.
6. **Homebrew tap**: create the public repository `mirabase/homebrew-tap` with a `main` branch. Create a GitHub App
   owned by the organization with one repository permission, Contents: read and write (Metadata: read is implied), no
   webhook, and install it on `homebrew-tap` only. Its id goes into `HOMEBREW_TAP_APP_ID`, a private key into the
   `homebrew` environment. Each release mints a token from it that lasts an hour and reaches only the tap. Until
   `HOMEBREW_TAP_APP_ID` is set, releases skip the tap (`--skip=homebrew`) and everything else still runs.
   **Do this before the first final tag.** Release candidates never write the cask, and a re-run of a final release
   cannot add it afterwards: GoReleaser uploads the archives first and stops on the ones that are already on the
   release, before it reaches the tap. Without the tap the first cask comes with the next final version.
   Once a cask is out, `homebrew-verify` installs it after every final release; run it by hand (Actions →
   homebrew-verify → Run workflow, with the version) to check the tap at any time. Only then do the READMEs and
   `docs/sdks.md` name the Homebrew line, `brew tap mirabase/tap && brew trust --tap mirabase/tap && brew install
   mirabase/tap/mirabase`. `homebrew-verify` runs that line exactly as `README.md` writes it, and
   `pnpm check:homebrew-line` fails when any other file writes the install differently.
   **Signing and notarizing the macOS binaries** (optional, needs an Apple Developer ID): add the secrets
   `MACOS_SIGN_P12` (the Developer ID Application certificate and key, `.p12`, base64), `MACOS_SIGN_PASSWORD`,
   `MACOS_NOTARY_ISSUER_ID`, `MACOS_NOTARY_KEY_ID` and `MACOS_NOTARY_KEY` (an App Store Connect API key, `.p8`,
   base64) to the `homebrew` environment. The `cli` job passes them to GoReleaser, which signs and notarizes as soon
   as `MACOS_SIGN_P12` has a value. Then remove the cask's quarantine hook (`clients/mirabase-cli/.goreleaser.yaml`):
   until then the cask removes the attribute after install, and an archive downloaded with a browser is blocked by
   Gatekeeper until `xattr -d com.apple.quarantine mirabase`.
7. Every action in `.github/workflows/` is pinned to a full commit SHA, with the tag in a comment. Dependabot
   proposes new SHAs once a week, in one grouped pull request (`.github/dependabot.yml`). Keep new actions
   pinned the same way; Settings → Actions → General, "Require actions to be pinned to a full-length commit SHA",
   makes GitHub refuse one that is not.
8. **Release scan rules** (optional): the repository secret `MIRABASE_RELEASE_SCAN_RULES` holds a gitleaks rules file
   with values that must never ship but do not belong in the repository (account ids, operator mailboxes, internal
   tenant names). Both scans read it; its findings are never allowlisted.
9. **Package visibility in the container registry** (after the first tag, once for each of the three packages): the
   registry creates `mirabase-engine`, `charts/mirabase` and `mirabase` (the all-in-one image) as private packages the
   first time the workflow pushes them, whatever the repository's visibility, so this step cannot be done before the
   first tag that pushes them. The release
   workflow pulls all three without logging in and stops until each is public. For each: organization page → Packages →
   the package → Package settings → Danger Zone → Change visibility → Public (this cannot be undone). If the choice is
   greyed out, an organization owner first allows public packages under organization Settings → Packages. Check that
   "Manage Actions access" lists this repository with the Write role. Then "Re-run failed jobs". A package that
   already exists before the workflow first pushes it (pushed by hand with a personal token) does not list the
   repository: add it there with the Write role before that tag, or `index` fails with "denied".
   Do it right after that first tag, before any other: until `mirabase-engine` is public, every release run stops at
   `image` → "Anonymous pull" (and until `charts/mirabase` is, at `chart`), and the jobs that need the image (`install-script`, `chart`, `image-notes`) do not
   run, so its notes get no installer line. `install-script` would fail on a private package by design anyway: it
   installs logged out, as a user does. Until `mirabase` is public, `image-all-in-one` stops at "Anonymous pull" in
   the same way and its image gets no tag; nothing else waits for it.
10. **Runners**: the image is built and tried on `ubuntu-latest` (amd64) and `ubuntu-24.04-arm` (arm64), both
    GitHub-hosted.
11. **MCP Registry**: the repository variable `MCP_REGISTRY=enabled` turns on the `mcp-registry` job. The first
    publish creates the entry `io.github.mirabase/mirabase`; check `server.json` (name, description, the endpoint and
    its `Authorization` header) before turning it on, because what a release publishes there stays listed under that
    version. The workflow then also looks every day whether Mirabase Cloud runs the latest release and publishes its entry; to do
    it at once, run "mcp-registry" by hand (Actions → mcp-registry → Run workflow). Then check https://registry.modelcontextprotocol.io/v0/servers?search=mirabase.
12. **Docker Hub** (the second place to pull both images from). Until this is done, every final release leaves a red
    job and an open issue, and nothing is copied. Set up the environment before the token:
    1. The organization (namespace) is `mirabase`; set the repository variable `DOCKERHUB_NAMESPACE` for another one. The
       repositories `mirabase-engine` and `mirabase` in it exist and are Public.
    2. GitHub: Settings → Environments → New environment, name `dockerhub`, "Configure environment". If `dockerhub` is
       already in the list, open it: a run that started before this step created it empty and open to every branch. No
       required reviewers and no wait timer. Under "Deployment branches and tags" choose "Selected branches and tags",
       then "Add deployment branch or tag rule" twice: Ref type Branch, pattern `main`; Ref type Tag, pattern `v*`.
    3. Docker Hub: an access token that can push to those two repositories and cannot delete.
       - On a Docker Team or Business plan, an organization access token: [Docker Home](https://app.docker.com/) → the
         organization `mirabase` → Identity & auth → Access tokens → Generate access token. Under Resources →
         Repository, add `mirabase/mirabase-engine` and `mirabase/mirabase`, each with the scope **Image Push** (it
         includes Image Pull) and no other. The user name is the organization's, `mirabase`.
       - Otherwise a personal access token of a member who can push there: Docker Home → avatar → Account settings →
         Personal access tokens → Generate new token, Access permissions **Repo Read & Write**. It reaches every
         repository that account can, so prefer an account that has only these. The user name is that member's Docker ID.
       - Set an expiration date, at most a year. The daily run logs in even when nothing is missing, and opens the issue
         when Docker Hub refuses the token.
    4. In the environment `dockerhub`, under "Environment secrets", add `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN`. Not
       as repository secrets: those would be readable by a workflow on any branch.
    5. Actions → Docker Hub sync → Run workflow, on `main`. It copies every final release that Docker Hub lacks and closes
       the issue.

## Docker Hub

ghcr.io stays the reference; Docker Hub has copies. `scripts/publish/dockerhub-sync.mjs` makes them, and its first lines
state the rules: it copies only a digest that cosign verifies as signed by the release workflow for that very version, and
verifies it again before `X.Y` or `latest` moves to a version that was there already. It never replaces a version tag
that has another digest, and moves `X.Y` and `latest` only forward and only to what ghcr.io's own tags name. The
signature is copied unchanged, so the `cosign verify` command of the release notes works with the Docker Hub name, and `gh attestation verify oci://docker.io/mirabase/mirabase-engine@<digest> --repo mirabase/mirabase`
works on either name. It runs in two places:

- **In the release**, for its own version, right after the image has its tags. When it fails, the release run is red and
  everything else is out. "Re-run failed jobs" tries again and then adds "Also on Docker Hub" to the release notes.
- **In `docker-hub-sync.yml`**, after every release run, every day and by hand, for every published final release (not
  for drafts or release candidates). While something is missing or was refused, the run is red and one issue, "Docker
  Hub is missing a released image", says what; it closes by itself. This does not edit the release notes. While a release
  is still a draft, `latest` on ghcr.io may already name it: that is a note in the run, not a problem. When a registry
  or GitHub cannot be read, the run is red, what was found all the same is reported, and no issue is closed for it; from
  the second day on, a second issue, "Docker Hub cannot be compared with ghcr.io", says so.

What it refuses needs a person: a version tag with another digest, a `latest` on an image that is no release, or a
signature on Docker Hub that does not verify, was pushed by someone else. Find out who, rotate the token, and only then
delete that tag on Docker Hub; the next run copies the right one.

To see what is missing from your machine, without any login:

```sh
node scripts/publish/dockerhub-sync.mjs --image mirabase-engine --check
node scripts/publish/dockerhub-sync.mjs --image mirabase --check
```

Without `--check` the same commands copy, with Docker logged in to Docker Hub and cosign 2 installed (cosign 3 looks for
another signature format). That is only for when GitHub Actions is down.

## Texts of the registry pages

npm and PyPI show each package's README and metadata, so those pages change with a release. Three texts live outside a
package, in [docs/registry/](registry/), and are pasted by hand when they change:

| File | Where it goes |
|---|---|
| [`dockerhub-mirabase.md`](registry/dockerhub-mirabase.md) | Docker Hub, `mirabase/mirabase`: the comment on the first line is the short description (100 characters at most), the rest is the overview |
| [`dockerhub-mirabase-engine.md`](registry/dockerhub-mirabase-engine.md) | Docker Hub, `mirabase/mirabase-engine`: the same |
| [`homebrew-tap.md`](registry/homebrew-tap.md) | `README.md` of `mirabase/homebrew-tap` |

They are read away from this repository, so every link in them is a full address.

## Updating tools used in CI and publishing

- The three npm publishing jobs share the `verify-npm` step body. When updating npm, check the official
  registry integrity for the chosen version, compare it with the downloaded tarball, and update the version
  and SHA-512 together. The publisher verifies the archive before extraction. It never runs an install script.
- The review client installs from `scripts/review-bot/cli/package-lock.json`. Update its exact version in that
  directory and regenerate the lock with `npm install --ignore-scripts --package-lock-only`. Review the resolved
  hosts and integrity values, including platform packages.
- Regenerate the Python tool locks using the commands at the top of each requirements file in `scripts/publish/`.
  Recheck the wheel hashes and platform when changing the runner or Python version.
- The Go CI job replays the corpus for sync paths and URL components and runs bounded mutation tests.
  Keep minimized failures as test cases. Never use real customer input or credentials in a corpus.

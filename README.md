# Set up Hirsel

Installs a verified Hirsel toolchain on GitHub Actions.

**Status:** `v1` is pending the production launcher pins and a cold-run qualification of `v0.4.4-pre` on Linux x64 and macOS arm64.

```yaml
on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd # v6.0.2
        with:
          persist-credentials: false
      - uses: hirsel-lang/setup-hirsel@v1
      - run: hirsel test --locked
```

Commit an inline toolchain pin in `hirsel.hcfg` with `hirsel toolchain pin SPEC`. The Action uses that pin unless the job supplies a `version` or `channel`. For a monorepo, set `working-directory` on the setup step and on the compile or test step. The selected release stays active for subsequent commands across working directories; a second setup step changes the selection without invalidating an earlier step's `root` output.

| Input | Meaning |
| --- | --- |
| `version` | Exact release (with or without `v`), stable minor series, or `commit:<full lowercase Git SHA>` for a qualified commit. |
| `channel` | `stable` or `pre`. Mutually exclusive with `version`. |
| `working-directory` | Pin discovery starts here, inside the checkout. Defaults to `.`. |
| `targets` | Comma-separated target triples the selected archive must support. Runtimes are not installed separately. |
| `cache` | `archive,packages` by default. Select either independently, or use `none` alone. |
| `checksum` | Optional additional SHA-256 constraint on the selected host archive. |
| `verify` | `signature` (default) or `signature+attestation` for GitHub release workflow provenance in addition to the signature. |
| `token` | Optional GitHub token, used only to fetch provenance. Signature verification does not need it. |
| `problem-matcher` | `true` by default. Set `false` to turn off compiler annotations. |

Outputs: `version` (without `v`), `commit`, `host`, `root` (the physical product directory), `bin` (the public launcher executable), `record-sha256`, `archive-sha256`, and `cache-hit` (`true` only for verified installed-tree reuse or an admitted archive cache hit).

Supported runners are Linux x64 with GNU libc and macOS arm64. Unsupported hosts fail before downloading a toolchain.

## Publish from CI

Publishing requires Hirsel `v0.4.4-pre` or later. Commit a compatible toolchain pin before using the GitHub or Forgejo template. Restrict the registry publisher grant to the workflow and package names you intend to publish.

| Forge | Template in this repository | Path in the publishing repository |
| --- | --- | --- |
| GitHub | `templates/github-publish.yml` | `.github/workflows/hirsel-publish.yml` |
| GitLab | `templates/gitlab-publish.yml` | `.gitlab-ci.yml` |
| Forgejo | `templates/forgejo-publish.yml` | `.forgejo/workflows/hirsel-publish.yml` |

Use `hirsel-lang/setup-hirsel/publish@v1` after checkout. The calling job needs `id-token: write` and a publisher grant for its repository ID, workflow path, and environment (`release` in the template). The action installs the toolchain selected by the project pin. The action records the checkout commit. Hirsel obtains the OIDC token for each signed intent and the action writes the JSON receipt or refusal to the job summary.

| Publish input | Meaning |
| --- | --- |
| `working-directory` | Package directory relative to the checkout. Defaults to `.`. |
| `dry-run` | Set to `true` to print the plan without signing or publishing. |
| `route` | Optional checkout-relative path to a Hirsel user config containing registry trust pins. Hirsel selects the route by package scope. |
| `workspace` | Set to `true` to publish all workspace members in dependency order. |

GitLab sets the audience through `HIRSEL_ID_TOKEN`. Use the same environment in the GitLab job and the registry grant. The Forgejo template uses a publisher key in `HIRSEL_SIGNING_KEY` and requires an x64 Linux runner with Node 24.

### Offline setup

Set `HIRSEL_OFFLINE: '1'` and give the setup step three absolute paths:

- `HIRSEL_ACTIONS_LAUNCHER_PRESEED`: the launcher binary whose digest is pinned in this Action.
- `HIRSEL_ACTIONS_CATALOG_PRESEED`: a directory mirroring the signed catalog. A project pin needs `keys.json` and `records/<record-sha256>.json`.
- `HIRSEL_ACTIONS_ARCHIVE_PRESEED`: the compressed archive for the selected release and runner host.

The native launcher verifies the signed catalog and archive locally. Offline setup does not use GitHub caches or request attestations.

## Security and caches

The Action pins both the URL and SHA-256 of the launcher. The launcher selects from signed release records and verifies the archive before executing anything from it. The archive's digest and signature are still checked on a cache hit. `cache: none` disables all Actions cache calls, not verification.

The Action trusts the outer tar handled by GitHub's cache service and official toolkit. Each restore targets an invocation-private staging directory and must contain exactly one regular payload. A cache key is a lookup hint, not authorization: the launcher or compiler must independently admit the staged payload against the signed release or the locked package closure. Cache restores never target a live installation, package store, or configuration directory.

Ordinary pull requests can reuse public release archives, but this Action does not restore project bundles on them. A GitHub cache written on a base branch can still be read by that branch's pull requests. Set `HIRSEL_ACTIONS_SHARE_PACKAGE_CACHE: '1'` in the job environment only if the entire package closure is approved for disclosure to those readers. Never cache private package content. Privileged triggers such as `pull_request_target` and `workflow_run` do not use these caches. Only successful trusted jobs save. No cache contains the user's whole Hirsel cache, credentials, registry history, local compilation mappings, or test results. The Action points `XDG_CACHE_HOME` at invocation-private storage so later Hirsel commands use the same package store.

## Maintainers

The Node 24 bundles are built with `npm ci --ignore-scripts` and `npm run build`. For a release, generate `launcher-assets.json` using `scripts/pin-launchers.mjs` and `hirsel-release inspect-record` against the qualified release's trust root, authorization and signed release record. The production build refuses a table that does not cover both supported hosts.

Native qualification runs the same adapter with a fixture trust root and the compiler built from pinned Hirsel source. It exercises cold setup, a locked test, archive and package cache restoration, and diagnostic annotations on both hosts. The released toolchain self-test requires the committed production launcher table and the signed `v0.4.4-pre` record. Its publish dry-run runs in a separate job with GitHub job identity. Commit only the production launcher table and its generated `dist/` bundles.

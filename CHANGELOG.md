# Changelog

All notable changes to this repository are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases follow [Semantic Versioning](https://semver.org/). Each `vX.Y.Z` release also moves the `vX` tag.

## [Unreleased]

### Added

- `plan.yml` and `run.yml` take the input `aws-role-duration-seconds`, so an apply can keep its AWS credentials for more than one hour. Both workflows assumed the role with the default session of `configure-aws-credentials`, one hour, even when the role's `MaxSessionDuration` allowed up to 12, and a caller could not change it without forking the workflow, so an apply that ran longer, such as a large first apply or a database upgrade, failed part way with expired credentials, left resources out of state, lost the new state in `errored.tfstate` on the runner and left the state lock held. The input is a number of seconds, or a JSON object with `plan`, `apply` and `drift` keys like `aws-role-session-name`, such as `'{"apply": 10800}'`, where `drift` falls back to `plan` and `plan.yml` always uses `plan`, and is passed to `configure-aws-credentials` as `role-duration-seconds`. The value must be a whole number from 900 to 43200; any other value, or an object that is not valid JSON, fails the job with an error naming the input before it assumes the role. The role's `MaxSessionDuration` must be at least the value, and a role chained from the session, such as a provider's `assume_role`, still lasts at most one hour. Empty, the default, keeps one hour, so existing callers need no change, and it works with every `stackorder` release. See [Role session duration](https://github.com/stackorder/actions/blob/main/README.md#shared-behaviour).
- `plan.yml` and `run.yml` take the inputs `submodules` and `lfs` and the optional secret `checkout-token`, so a repository whose modules or files live in git submodules or Git LFS gets the same files in every job as a developer has locally. Both workflows checked out the commit only, so a submodule was an empty directory and an LFS file its pointer text: a stack calling a module inside a submodule, such as `../../../modules/shared/vpc` with `modules/shared` a submodule of `acme/terraform-modules`, failed `init` in every plan, apply and drift check, the `resolve` job's scan left the module out of the graph, and a stack that read an LFS file with `file()` or uploaded one as a Lambda package planned against the pointer, would have applied it, and drifted on every drift check. Hooks could not make up for it, since `pre-apply.sh` runs after `init` and drift runs no hooks. Every checkout, the `resolve` job's included, now passes `submodules` (`false`, `true` or `recursive`, in any letter case; any other value fails the `Check submodules` step before the checkout, where `actions/checkout` would have treated it as `false`) and `lfs`, both off by default, and uses `checkout-token`, when it is set, in place of the job's `GITHUB_TOKEN`, with `persist-credentials: false` so the token is not left in `.git/config` for hooks and Terraform to read; unset, the checkout is unchanged. A pull request that moves a submodule plans the stacks using a module inside it with stackorder v0.10.0 or later.

## [1.5.0] - 2026-12-26

It works with [stackorder/stackorder](https://github.com/stackorder/stackorder) v0.1.0 or later. Neither the `run.yml` outputs nor the git credentials for modules need a newer `stackorder`, and nothing in this release needs v0.9.0; the plan files archive, and fallback checks posted with `github-token`, still need v0.8.0 or later.

### Added

- `plan.yml` and `run.yml` can give `terraform init` read access to modules in the caller's other private repositories. A stack whose module source was another private repository, such as `git::https://github.com/acme/terraform-modules.git//vpc?ref=v1.2.0`, failed `init` with an authentication error in every pull request plan, dispatched plan, apply and drift check, since the job's `GITHUB_TOKEN` reads only the calling repository, and the only way round was an undocumented `GIT_CONFIG_*` entry with a long-lived personal access token in the `env` secret: a calling job has no steps to mint a short-lived token in, a `pre-plan.sh` hook has no App key, and `stackorder drift` runs no hooks. The new optional `git-app-client-id` and `git-repositories` inputs and `git-app-private-key` secret make each job mint a GitHub App installation token with `actions/create-github-app-token@v3`, for the caller's owner, with `contents: read` only, lasting one hour and revoked when the job ends; the optional `git-token` secret takes a token such as a fine-grained personal access token instead. The job then masks the token and points git at it for `https://`, `ssh://git@` and `git@` sources of the caller's owner on the `github.server_url` host, through `GIT_CONFIG_COUNT` in the job's environment, after any `GIT_CONFIG_*` entries from `env`, so nothing is written to a self-hosted runner's git configuration, and keeps the `GITHUB_TOKEN` header `actions/checkout` leaves in the checkout off those URLs. A saved plan holds the modules' configuration and is uploaded as an artifact anyone who can read the calling repository can download, so these credentials suit modules those readers may read. It needs git 2.31 or later on the runner. With none of the new values set, the jobs behave as before. See [Modules in other private repositories](https://github.com/stackorder/actions/blob/v1.5.0/README.md#modules-in-other-private-repositories).
- `run.yml` has outputs, so the result of a server-dispatched apply, drift check or plan can be sent to a chat channel or an incident tool from the caller's own `stackorder-run.yml`. Until now the results reached people only through checks, pull request comments, the optional drift issues, the server's UI and API and its metrics, none of which names the stack of a failed apply or a new drift in a chat channel, and the caller saw only its `run` job's overall result, which drift never fails. Every `run` job now records its stack's result, even when it failed or was cancelled, as the artifact `stackorder-result-<namespace>-<wave>-<job index>`, kept 30 days, where `<namespace>` is picked at random once per call of `run.yml`, so two calls in one workflow run never mix their results, and a new `results` job, with no environment and no permissions, sets `results`, a JSON array with each stack's `key`, `environment`, `mode`, `wave`, `outcome` (`success`, `failure`, `cancelled`, or `unknown` for a job that left no result, such as one cancelled while waiting for an environment's reviewers, for a re-run job that started but left none, and for a result only an earlier attempt recorded, after a re-run of all jobs or when a re-run of the failed jobs failed but every result says success), `drifted`, `has_changes`, `unconfirmed` and plan `summary`, whose address lists are dropped when the outputs would pass GitHub's 1 MB, counted in UTF-16; `failed` and `failed-stacks`; `drifted` and `drifted-stacks`; and `run-url`, the run's page on the server. A job with `needs: run` and `if: always()` in the caller reads them; see [Routing results](https://github.com/stackorder/actions/blob/v1.5.0/README.md#routing-results). Inputs, job names and the server's handling of the jobs are unchanged, and it works with every `stackorder` release. Each dispatch gains one short job, and the `results` job and the result steps need `jq` on the runner, which GitHub-hosted runners have.

## [1.4.0] - 2026-12-22

It works with [stackorder/stackorder](https://github.com/stackorder/stackorder) v0.1.0 or later. The plan files archive, and fallback checks posted with `github-token`, need v0.8.0 or later, so upgrade the CLI first.

### Fixed

- An apply job waiting for its turn on a stack is no longer cancelled by a later job for the same stack. `run.yml` jobs join the concurrency group `stackorder-stack-<key>`, where GitHub kept one job waiting and cancelled it when another was queued, so with a drift check or another pull request's plan running on `stacks/prod/eks` and pull request 41's wave 1 apply job waiting behind it, a third job for the stack, such as one for a `stackorder plan` comment or a re-run, cancelled the apply job: it never reported, the server marked the stack `unknown`, failed the run and blocked its dependents, and the check pointed to `stackorder unlock --force-state` although Terraform never ran. The group now sets `queue: max`, so up to 100 jobs of a stack wait in the order they were queued. Inputs, outputs and job names are unchanged, and it works with every `stackorder` release. GitHub Enterprise Server documents no `queue` key up to 3.23, and GitHub refuses a workflow file with a key it does not know; on a server that refuses it, call `run.yml` at `v1.3.2`. Pull request plans from `plan.yml` still run outside the group: stackorder v0.8.0 and later make them, and every `run.yml` job, wait for a held state lock (see [Waiting for the state lock](https://docs.stackorder.io/configuration/workflows#state-lock)).
- The `plan` action uploads the archive of files the apply of the saved plan needs, `<artifact>.tgz`, in the same artifact as the plan file, and passes its path on as the new `plan-files` output. Before, only the `.tfplan` reached the apply job, which runs on a fresh checkout, so a saved plan failed to apply when the plan job had written a file the apply reads: a zip built by an `archive_file` data source into a git-ignored directory, or a `.terraform.lock.hcl` the stack does not commit, which let the apply job's `init` select a newer provider than the plan recorded. stackorder v0.8.0 and later write the archive, with the stack's untracked lock file and the untracked files matching its `apply.plan_files`, and restores it before `init`; see [`stackorder apply`](https://docs.stackorder.io/reference/cli#apply). An older CLI writes no archive and sets no `plan-files` output, and the artifact holds the plan file alone, as before. The action still fails, before it uploads anything, when the plan file is missing. The artifact name and the `<artifact>.tfplan` file name are unchanged.
- A stack that manages GitHub with the `integrations/github` provider now gets the same credentials in plan, apply and drift jobs, and can be given its own through `env`. `resolve`, `plan` and `drift` set `GITHUB_TOKEN` to their `github-token` input, the job's own token by default, and the CLI passed it on to Terraform, OpenTofu and the hooks, so a provider without its own `token` planned the repositories, teams and branch protection of the `acme` organization with a token that covers only the calling repository: reads of other repositories or of the organization's settings failed with `403` or `404`, or the plan saw less than was there, while `apply`, which sets no `GITHUB_TOKEN`, authenticated differently from the plan it applied. And the `env` input and secret of `plan.yml` and `run.yml` refused every `GITHUB_` name, so no other token could be given. The three actions now pass `github-token` as `STACKORDER_GITHUB_TOKEN`, which stackorder v0.8.0 and later read for their fallback checks and removes from the environment of Terraform, OpenTofu and the hooks, and `env` accepts the GitHub provider's variables `GITHUB_TOKEN`, `GITHUB_OWNER`, `GITHUB_BASE_URL`, `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID` and `GITHUB_APP_PEM_FILE`, in any letter case; the other `GITHUB_` names stay reserved. Input names and defaults are unchanged. Upgrade the CLI first: v0.7.0 or earlier reads only `GITHUB_TOKEN`, so with this release it posts its fallback checks with a `GITHUB_TOKEN` given through `env`, and without one posts none when the server is unreachable and only warns, and it passes `STACKORDER_GITHUB_TOKEN` on to Terraform, OpenTofu and the hooks, where the GitHub provider does not read it. A stack whose plan or drift job relied, perhaps unknowingly, on the job's token reaching the provider plans without credentials and fails until it is given a token, for instance `GITHUB_TOKEN=<token>` in the repository secret passed as the `env` secret and `GITHUB_OWNER=acme` in the `env` input; a hook that used `GITHUB_TOKEN` gets it the same way. See [The GitHub provider](https://github.com/stackorder/actions/blob/v1.4.0/README.md#the-github-provider).

### Changed

- The README describes how the `plan` action's artifact name is cut for a stack key too long for a file name, as stackorder v0.8.0 and later do. No action, input, output or workflow changes.

## [1.3.2] - 2026-12-15

It works with [stackorder/stackorder](https://github.com/stackorder/stackorder) v0.1.0 or later.

### Fixed

- `plan.yml` and `run.yml` no longer restore or save a provider plugin cache that `init` cannot use, nor let its entries grow with every new lock file. Terraform 1.4 and later and OpenTofu install a provider from `TF_PLUGIN_CACHE_DIR` only when the stack's `.terraform.lock.hcl` already holds an `h1:` checksum for the runner's platform. Every stack without a lock file shared one entry keyed on an empty hash, saved once by the first job and never usable, and the `restore-keys` prefix restored any stack's latest entry on a miss, so each new lock-file hash saved the providers of other stacks too. The `actions/cache` step now runs only when the stack has a lock file and restores only the entry of its exact hash. A stack without a lock file loses a cache it never used; a stack whose lock file changes downloads its providers once for the new hash instead of restoring part of them. The [README](README.md#shared-behaviour) explains when the cache helps: commit the lock file with checksums for every platform that runs `init`.
- A cancelled job now interrupts `stackorder` instead of killing it with the step. The runner sends a cancelled job's `SIGINT` and `SIGTERM` to the step's shell, which did not pass them on to the CLI it was waiting for, so Terraform or OpenTofu was killed without releasing the state lock and the stack's result was never reported: a plan cancelled by a newer push under `cancel-in-progress: true` could leave the S3 or DynamoDB lock held. `plan` and `apply` now `exec` the CLI, so it is the step's process and receives the signal; `drift`, which maps the exit code afterwards, runs it in the background and forwards either signal to it as `SIGTERM`. Outputs, exit codes and the `drift` exit-code mapping are unchanged. This covers Linux and macOS runners: on Windows the CLI kills the tool at once, so a cancelled job there can still leave the lock held. Every `stackorder` release handles the signal; v0.7.0 and later also fit the interrupt and the result into the runner's 10 s window (see [Cancelling a job](https://docs.stackorder.io/reference/cli#cancel)).

## [1.3.1] - 2026-11-25

It works with [stackorder/stackorder](https://github.com/stackorder/stackorder) v0.1.0 or later.

### Changed

- README badge linking to the GitHub Marketplace listing, [Set up Stackorder](https://github.com/marketplace/actions/set-up-stackorder). No action, input, output or workflow changes.

## [1.3.0] - 2026-11-23

It works with [stackorder/stackorder](https://github.com/stackorder/stackorder) v0.1.0 or later.

### Added

- Root `action.yml` (`Set up Stackorder`) exposing the `setup` action at the repository root (`uses: stackorder/actions@v1`) for GitHub Marketplace publishing. It shares `setup/dist/index.js`, inputs and outputs with `setup/action.yml`, leaving `stackorder/actions/setup@v1`, the other subdirectory actions and the reusable workflows unchanged.

## [1.2.0] - 2026-11-15

It works with [stackorder/stackorder](https://github.com/stackorder/stackorder) v0.1.0 or later.

### Fixed

- `run.yml` resolves `stackorder-version` once per dispatch. A new `version` job resolves the release through the `setup` action's new `resolve-only` mode and exposes it as `stackorder-version`, which every stack job installs, so one dispatch installs a single `stackorder` release even when `stackorder-version` is `latest` and a release is published while the dispatch is in flight. Before, each matrix job resolved `latest` on its own and could install a different version. `plan.yml` already resolved once in its `resolve` job.

### Added

- `resolve-only` input on the `setup` action: resolves `version` and sets the `version` output without downloading, caching or adding the CLI to `PATH`, leaving the `path` output empty. `true` or `false`, defaulting to `false`; any other value fails the step. Lets a caller resolve `latest` once in one job and pass the exact version to jobs that install the CLI.

## [1.1.0] - 2026-09-30

It works with [stackorder/stackorder](https://github.com/stackorder/stackorder) v0.1.0 or later.

### Added

- `env` input and optional `env` secret on `plan.yml` and `run.yml`: environment variables for Terraform or OpenTofu, the hooks and every later step of the plan and run jobs, as `KEY=VALUE` lines or `KEY<<DELIMITER` multi-line values, the syntax of `$GITHUB_ENV`. A step after `setup` and before the AWS credentials step masks every line of every value of the secret, trimmed and as written, splitting at carriage returns too, exports the input and then the secret, and fails the job, exporting nothing, on a malformed line, reported by its number only, or on a reserved name: the `GITHUB_`, `RUNNER_`, `ACTIONS_`, `STACKORDER_` and `LD_` prefixes, `PATH`, `HOME`, `NODE_OPTIONS`, `BASH_ENV`, `BASHOPTS`, `SHELLOPTS` and `PS4`, in any letter case. The `resolve` job never gets them.
- README section on provider credentials: passing the `env` secret by name, since `secrets: inherit` passes nothing to a reusable workflow in another organization; an `ENV` environment secret replacing it for jobs under that GitHub environment; read-only tokens for plans and write tokens only in gated environments; examples with a Cloudflare API token and with an ephemeral `TF_VAR_` variable.

### Changed

- The caller files in the README no longer pass `secrets: inherit`, which gave the reusable workflows nothing from a repository outside the `stackorder` organization and which they never read.

## [1.0.0] - 2026-09-30

The first release. It requires [stackorder/stackorder](https://github.com/stackorder/stackorder) v0.1.0 or later, for the server and for the `stackorder` CLI that `setup` installs.

### Added

- `setup` JavaScript action (`node24`): installs the `stackorder` CLI for linux, darwin and windows on amd64 and arm64, resolves `latest` through the GitHub releases API (sending `github.token` only on github.com), verifies the archive's SHA-256 against the release checksums file, caches it with `@actions/tool-cache` and adds it to `PATH`; outputs `version` and `path`.
- `resolve` composite action: runs `stackorder resolve` and exposes `matrix`, `waves`, `affected`, `count`, `run-id` and `unconfirmed`.
- `plan` composite action: runs `stackorder plan` for one stack, keyed `path` or `path:instance`, and uploads the plan file as the `stackorder-plan-<slug>-<sha>` artifact, the slug being the stack key made path-safe plus 8 hex characters of its SHA-256.
- `apply` composite action: downloads the plan artifact from the plan run and runs `stackorder apply` with it.
- `drift` composite action: runs `stackorder drift`, treating exit code 2 as drift found rather than a failure.
- Reusable `plan.yml` workflow for pull requests: a resolve job that scans the pull request head and resolves the `stackorder` version once, one plan job per affected stack checking out the entry's `sha`, and a job summary instead of plans for fork pull requests. `pull_request_target` is not supported.
- Reusable `run.yml` workflow for server dispatches: plan, apply or drift per stack under the environment the server assigned, serialized per stack in the concurrency group `stackorder-stack-<key>`. Applies assume the role `aws-role-arn-map` selects; plan and drift dispatches assume `aws-plan-role-arn`, falling back to `aws-role-arn`.
- `aws-role-arn-map` on `plan.yml` and `run.yml`: keys are path prefixes, matched on whole path segments, `path:instance` keys (an exact stack key) and `:instance` keys (that instance in any directory). An exact key wins, then `:instance`, then the longest matching prefix, then `aws-role-arn`.
- `aws-role-session-name` input on `plan.yml` and `run.yml`: a role session name, or a JSON object with `plan`, `apply` and `drift` keys (drift falls back to plan), passed to `configure-aws-credentials` as `role-session-name` after replacing characters outside `[\w+=,.@-]` with `-` and cutting it to 64 characters. Empty keeps the action's default; a one-character name fails the job with an error naming the input, since AWS needs 2 to 64 characters.
- README section on AWS roles for stack instances: one OIDC role per instance through `aws-role-arn-map`, or one bootstrap role per mode with the provider assuming the instance's role. Each apply role's trust policy pins its GitHub environment, and `plan.yml` gets a read-only plan role or a map of plan-only roles, never the apply-role map, since pull request plans run the pull request's code with no environment.
- Marketplace branding on every action: the `layers` icon on `orange`, the closest colour GitHub allows to the brand's accent.
- README header with the Stackorder logo, which follows the reader's light or dark theme, and links to stackorder.io, docs.stackorder.io and `stackorder/stackorder`; the README links to the design document and the Stack instances page on docs.stackorder.io. The logo files and the repository's social preview image are in `.github/assets/`.
- CI with lint, type checks, tests, a `setup/dist` freshness check, actionlint, a `setup` failure smoke test, a composite action test against a stub CLI and a `drift` exit code check; a release workflow that publishes release notes and moves the major tag when the release is the newest of its major.

[Unreleased]: https://github.com/stackorder/actions/compare/v1.5.0...HEAD
[1.5.0]: https://github.com/stackorder/actions/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/stackorder/actions/compare/v1.3.2...v1.4.0
[1.3.2]: https://github.com/stackorder/actions/compare/v1.3.1...v1.3.2
[1.3.1]: https://github.com/stackorder/actions/compare/v1.3.0...v1.3.1
[1.3.0]: https://github.com/stackorder/actions/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/stackorder/actions/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/stackorder/actions/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/stackorder/actions/releases/tag/v1.0.0

<p align="center">
  <a href="https://stackorder.io">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/lockup-dark.svg">
      <img alt="stackorder" src=".github/assets/lockup-light.svg" height="45">
    </picture>
  </a>
</p>

<p align="center">Lightweight Terraform and OpenTofu orchestration on GitHub Actions.</p>

<p align="center">
  <a href="https://stackorder.io">Website</a> ·
  <a href="https://docs.stackorder.io">Documentation</a> ·
  <a href="https://github.com/stackorder/stackorder">stackorder/stackorder</a>
</p>

<p align="center">
  <a href="https://github.com/stackorder/actions/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/stackorder/actions"></a>
  <a href="https://github.com/marketplace/actions/set-up-stackorder"><img alt="GitHub Marketplace: Set up Stackorder" src="https://img.shields.io/badge/marketplace-set--up--stackorder-blue?logo=github"></a>
  <a href="LICENSE"><img alt="Licence: Apache-2.0" src="https://img.shields.io/badge/licence-Apache--2.0-blue"></a>
  <a href="https://github.com/stackorder/actions/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/stackorder/actions/actions/workflows/ci.yml/badge.svg"></a>
</p>

# Stackorder Actions

GitHub Actions and reusable workflows for [Stackorder](https://github.com/stackorder/stackorder), the lightweight Terraform and OpenTofu orchestrator on GitHub Actions.

Version 1 of these actions and workflows requires [stackorder/stackorder](https://github.com/stackorder/stackorder) v0.1.0 or later, for both the server and the `stackorder` CLI they install.

All runner-side logic lives in the `stackorder` CLI. This repository installs it and wraps it: one JavaScript action that downloads and verifies the binary, four composite actions that only pass arguments to it, and two reusable workflows that your repository calls from two short workflow files. Nothing here uses Docker, so self-hosted runners without a Docker socket work unchanged.

| Path | Kind | What it does |
| --- | --- | --- |
| [`.`](#setup), [`setup`](#setup) | JavaScript action (`node24`) | Downloads the `stackorder` release for the runner, verifies its SHA-256, caches it and adds it to `PATH` |
| [`resolve`](#resolve) | Composite action | `stackorder resolve`: scans the repository, posts the graph, exposes the plan matrix |
| [`plan`](#plan) | Composite action | `stackorder plan` for one stack, then uploads the plan file as an artifact |
| [`apply`](#apply) | Composite action | Downloads a stack's plan artifact from the plan run, then `stackorder apply` |
| [`drift`](#drift) | Composite action | `stackorder drift` for one stack; drift found is an output, not a failure |
| [`.github/workflows/plan.yml`](#planyml) | Reusable workflow | Pull request plans: resolve, then one plan job per affected stack |
| [`.github/workflows/run.yml`](#runyml) | Reusable workflow | Server-dispatched plan, apply or drift for one wave of stacks |

## Using the reusable workflows

A repository needs a `stackorder.yaml` and two workflow files. The [design document](https://docs.stackorder.io/design/#repository-conventions) gives the two files as:

**`.github/workflows/stackorder-plan.yml`**

```yaml
name: stackorder plan
on:
  pull_request:
    types: [opened, synchronize, reopened]
concurrency:
  group: stackorder-plan-${{ github.event.pull_request.number }}
  cancel-in-progress: true
jobs:
  plan:
    uses: stackorder/actions/.github/workflows/plan.yml@v1
    with:
      aws-role-arn: arn:aws:iam::123456789012:role/stackorder-plan
      tool: tofu
```

**`.github/workflows/stackorder-run.yml`**

```yaml
name: stackorder run
on:
  workflow_dispatch:
    inputs:
      run_id:  { type: string, required: true }
      mode:    { type: string, required: true }   # resolve | apply | drift
      wave:    { type: string, required: false }
      stacks:  { type: string, required: false }  # JSON array; each entry carries its environment
jobs:
  run:
    uses: stackorder/actions/.github/workflows/run.yml@v1
    with:
      run-id: ${{ inputs.run_id }}
      mode: ${{ inputs.mode }}
      wave: ${{ inputs.wave }}
      stacks: ${{ inputs.stacks }}
      aws-role-arn-map: '{"stacks/prod/": "arn:aws:iam::123456789012:role/stackorder-apply-prod", "stacks/staging/": "arn:aws:iam::123456789012:role/stackorder-apply-staging"}'
    # each apply job runs under the GitHub environment from stackorder.yaml,
    # so the environment's protection rules gate it
```

Those two files show the shape, but they do not run as written. Four additions are required:

- **`server-url`**. Both reusable workflows require the base URL of your Stackorder server.
- **`permissions`**. A called workflow can only lower the `GITHUB_TOKEN` permissions its caller grants, never raise them, and `id-token: write` is never granted by default. The calling job must grant everything the called jobs use (see [Permissions](#permissions)).
- **`sha`**. The server dispatches `stackorder-run.yml` with a `sha` input, the commit each job checks out, and `mode` is `plan`, `apply` or `drift`.
- **`run-name`**. `stackorder-run.yml` must set `run-name: stackorder ${{ inputs.mode }} ${{ inputs.run_id }} wave ${{ inputs.wave }}`; the server recognises the workflow runs it dispatched by that title.

Neither file passes `secrets: inherit`: GitHub passes inherited secrets only to a reusable workflow in the caller's own organization or enterprise, so from a repository outside the `stackorder` organization it passes nothing. To give Terraform or OpenTofu credentials besides AWS, pass the `env` secret by name (see [Provider credentials and environment variables](#provider-credentials-and-environment-variables)).

Server-dispatched plans and drift checks run under the environment `default` and assume `aws-plan-role-arn` (falling back to `aws-role-arn`), so the complete `stackorder-run.yml` passes the plan role too.

The complete files:

```yaml
name: stackorder plan
on:
  pull_request:
    types: [opened, synchronize, reopened]
concurrency:
  group: stackorder-plan-${{ github.event.pull_request.number }}
  cancel-in-progress: true
jobs:
  plan:
    uses: stackorder/actions/.github/workflows/plan.yml@v1
    permissions:
      id-token: write
      contents: read
      checks: write
      pull-requests: read
      actions: read
    with:
      server-url: https://stackorder.example.com
      aws-role-arn: arn:aws:iam::123456789012:role/stackorder-plan
      tool: tofu
      # stackorder-version: 0.4.0   # optional: pin the CLI release; the default is latest
```

```yaml
name: stackorder run
run-name: stackorder ${{ inputs.mode }} ${{ inputs.run_id }} wave ${{ inputs.wave }}
on:
  workflow_dispatch:
    inputs:
      run_id:  { type: string, required: true }
      mode:    { type: string, required: true }   # plan | apply | drift
      wave:    { type: string, required: false }
      sha:     { type: string, required: false }
      stacks:  { type: string, required: true }   # JSON array; each entry carries its environment
jobs:
  run:
    uses: stackorder/actions/.github/workflows/run.yml@v1
    permissions:
      id-token: write
      contents: read
      actions: read
      checks: write
    with:
      server-url: https://stackorder.example.com
      run-id: ${{ inputs.run_id }}
      mode: ${{ inputs.mode }}
      wave: ${{ inputs.wave }}
      sha: ${{ inputs.sha }}
      stacks: ${{ inputs.stacks }}
      aws-plan-role-arn: arn:aws:iam::123456789012:role/stackorder-plan
      aws-role-arn-map: '{"stacks/prod/": "arn:aws:iam::123456789012:role/stackorder-apply-prod", "stacks/staging/": "arn:aws:iam::123456789012:role/stackorder-apply-staging"}'
      # stackorder-version: 0.4.0   # optional: pin the CLI release; the default is latest
```

Branch protection on the default branch should require the `stackorder/plan` and `stackorder/apply` checks.

## Permissions

Every job declares the minimum it needs, and the workflow-level default is `permissions: {}`.

| Workflow | Job | `id-token` | `contents` | `checks` | `pull-requests` | `actions` | Why |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `plan.yml` | `resolve` | write | read | write | read | | OIDC to the server; checkout; fallback check when the server is unreachable; pull request base and head |
| `plan.yml` | `plan` | write | read | write | | read | OIDC to AWS and the server; checkout; fallback check; reading workflow run and job metadata |
| `plan.yml` | `fork-notice` | | | | | | Writes only the job summary |
| `run.yml` | `version` | | read | | | | Resolves the `stackorder` release through the releases API with `github.token` |
| `run.yml` | `run` | write | read | write | | read | OIDC to AWS and the server; checkout; fallback check; download of the plan artifact from the plan run |
| `run.yml` | `results` | | | | | | Downloads the result artifacts of its own workflow run, which needs no token |

The caller grants the union: for `stackorder-plan.yml` that is `id-token: write`, `contents: read`, `checks: write`, `pull-requests: read` and `actions: read`; for `stackorder-run.yml` it is `id-token: write`, `contents: read`, `actions: read` and `checks: write`.

## Reusable workflows

### plan.yml

Called from `stackorder-plan.yml` on `pull_request`. Three jobs:

- **`resolve`** checks out the pull request head, not the `refs/pull/N/merge` commit, with full history and the [submodules and LFS objects](#submodules-and-git-lfs) the inputs ask for, installs `stackorder`, runs the [`resolve`](#resolve) action and exposes `matrix`, `count`, `run-id`, `unconfirmed` and the installed `stackorder-version`, which every plan job installs in turn, so `latest` is resolved once per run. It runs only when the head repository is not a fork.
- **`plan`** runs once per affected stack from the resolve matrix, with `fail-fast: false` and `max-parallel`, and only when `count` is above zero. Each job checks out the entry's `sha`, the commit the resolve step scanned (the event's commit when the entry has none), installs Terraform (`hashicorp/setup-terraform@v3`) or OpenTofu (`opentofu/setup-opentofu@v1`) with the wrapper disabled, installs `stackorder`, exports [`env`](#provider-credentials-and-environment-variables), sets up [git credentials](#modules-in-other-private-repositories) when they are given, selects the AWS role, assumes it with `aws-actions/configure-aws-credentials@v4`, restores the provider [plugin cache](#shared-behaviour) keyed on the stack's `.terraform.lock.hcl` when the stack has one, and runs the [`plan`](#plan) action. Plan jobs never declare an `environment`, so planning is never held behind an environment's reviewers.
- **`fork-notice`** runs instead when the head repository is a fork and explains in the job summary why nothing was planned (see [Fork pull requests](#fork-pull-requests)).

| Input | Type | Default | Description |
| --- | --- | --- | --- |
| `server-url` | string | required | Base URL of the Stackorder server |
| `aws-role-arn` | string | `''` | IAM role for every stack that matches no key in `aws-role-arn-map` |
| `aws-role-arn-map` | string | `''` | JSON object from `prefix/`, `path:instance` or `:instance` to IAM role ARN (see [AWS role selection](#shared-behaviour)) |
| `aws-role-session-name` | string | `''` | Role session name, or a JSON object whose `plan` key is used; empty keeps the `configure-aws-credentials` default (see [Role session name](#shared-behaviour)) |
| `aws-role-duration-seconds` | string | `''` | Role session duration in seconds, from `900` to `43200`, or a JSON object whose `plan` key is used; empty keeps the one-hour default (see [Role session duration](#shared-behaviour)) |
| `aws-region` | string | `us-east-1` | AWS region for the credentials |
| `tool` | string | `terraform` | `terraform` or `tofu`, used when a stack's matrix entry names no tool |
| `tool-version` | string | `latest` | Tool version, used when a stack's matrix entry pins none |
| `stackorder-version` | string | `latest` | `stackorder` release to install: `1.2.3`, `v1.2.3` or `latest` |
| `runner` | string | `ubuntu-latest` | Runner label, or a JSON array or object passed to `runs-on` |
| `max-parallel` | number | `6` | Maximum number of stacks planned at the same time |
| `working-directory` | string | `.` | Directory `stackorder` runs in, relative to the repository root |
| `base-ref` | string | `''` | Git ref to diff against; empty uses the pull request base |
| `stacks` | string | `''` | Comma separated stack keys to restrict the plan to; empty plans every affected stack |
| `env` | string | `''` | Environment variables for each plan job, as `KEY=VALUE` lines or `KEY<<DELIMITER` multi-line values (see [Provider credentials and environment variables](#provider-credentials-and-environment-variables)) |
| `git-app-client-id` | string | `''` | Client ID of a GitHub App that can read the module repositories; with the `git-app-private-key` secret, git fetches the caller's other private repositories with a read-only installation token (see [Modules in other private repositories](#modules-in-other-private-repositories)) |
| `git-repositories` | string | `''` | Comma separated repositories of the caller's owner that the App token covers, such as `terraform-modules,policy-modules`; empty covers every repository the App's installation can read |
| `submodules` | string | `false` | Whether every checkout, the `resolve` job's included, checks out git submodules: `false`, `true` or `recursive`, in any letter case; any other value fails the job before checkout (see [Submodules and Git LFS](#submodules-and-git-lfs)) |
| `lfs` | boolean | `false` | Whether every checkout, the `resolve` job's included, downloads Git LFS objects in place of their pointer files |

| Secret | Required | Description |
| --- | --- | --- |
| `env` | no | Environment variables with secret values for each plan job, in the syntax of the `env` input; every value is masked in the log |
| `git-app-private-key` | no | Private key of the GitHub App named by `git-app-client-id` |
| `git-token` | no | Token, such as a fine-grained personal access token, that git uses for the caller's other private repositories when no App is set |
| `checkout-token` | no | Token every checkout uses in place of the job's `GITHUB_TOKEN`, for submodules or Git LFS objects in other private repositories; it must also read the calling repository, and is not left in the checkout's git configuration (see [Submodules and Git LFS](#submodules-and-git-lfs)) |

### run.yml

Called from `stackorder-run.yml`, which the server dispatches once per wave and GitHub environment. A `version` job resolves the `stackorder` release once, then the `run` job fans out over the `stacks` input with `fail-fast: false` and `max-parallel`, and a `results` job gathers what each stack's job did into the workflow's [outputs](#routing-results):

- **`version`** runs [`setup`](#setup) with `resolve-only`, which resolves `stackorder-version` through the releases API without downloading the CLI, and exposes the exact version as `stackorder-version`. Every `run` job installs that version, so one dispatch installs a single `stackorder` release even when `stackorder-version` is `latest` and a release is published while the dispatch is in flight. Across separate dispatches of the same change (one per wave and environment) `latest` can still resolve differently; pass a pinned `stackorder-version` to pin the CLI across every wave.
- `environment: ${{ matrix.environment }}` puts each stack under the GitHub environment the server assigned it (`default` when no prefix matches, never empty), so the environment's required reviewers, deployment protection rules and the AWS trust policy's `environment` condition gate the job.
- `concurrency: stackorder-stack-<stack key>` without `cancel-in-progress` and with `queue: max` runs the jobs the server dispatches for one stack one at a time: up to 100 of them wait in the group, in the order they were queued, and a later job never replaces one already waiting, so a `stackorder plan` comment cannot cancel an apply job waiting for its turn. The `stack-` prefix keeps the group apart from the caller's `stackorder-plan-<pull request>` group, since concurrency groups are shared by every workflow and job in the repository. Pull request plans from `plan.yml` run outside the group; they and the jobs of `run.yml` wait for the stack's state lock instead, as the stackorder CLI does by default from v0.8.0 (see [Waiting for the state lock](https://docs.stackorder.io/configuration/workflows#state-lock)). GitHub Enterprise Server documents no `queue` key up to 3.23 and refuses a workflow with a key it does not know; there, call `run.yml` at `v1.3.2`.
- In a re-run, the job's first step records its stack as `unknown` under the artifact named below, so a re-run job that starts but dies before it records a result leaves the stack `unknown`, not with an earlier attempt's result. Like the result steps at the end, this step is best-effort: if its upload fails and the job then dies before it records a result, the earlier result stays. After a re-run of the failed jobs or of one job, a re-run job that never reaches its first step, such as one rejected at its environment's review or cancelled while it waits, runs nothing and keeps the earlier result; after a re-run of all jobs it is `unknown` (see `outcome` below).
- The job checks out `sha`, installs the stack's tool (the entry's `tool` and `tool_version` when set, otherwise the `tool` and `tool-version` inputs), installs the `stackorder-version` the `version` job resolved, exports [`env`](#provider-credentials-and-environment-variables), sets up [git credentials](#modules-in-other-private-repositories) when they are given, selects and assumes the AWS role, restores the plugin cache, then runs exactly one of the [`plan`](#plan), [`apply`](#apply) or [`drift`](#drift) actions according to `mode`. Any other `mode`, or a `submodules` value other than `false`, `true` or `recursive`, fails the job before checkout.
- Every `run` job, whatever its result, then writes the stack's result as a small JSON file and uploads it as the artifact `stackorder-result-<namespace>-<wave>-<job index>`, kept 30 days so that a re-run of the failed jobs still finds the results of the others. The `version` job picks `<namespace>` at random, once per call of `run.yml`, so a caller that calls it more than once in a workflow run never reads another call's results. Neither step can fail the job. The summary goes through a file, since one with a few thousand addresses is larger than an environment variable can hold.
- **`results`** runs after every `run` job, even when some failed or were cancelled, with no environment and `permissions: {}`. It is named `results ()`, since the server reads a stack key from a job's name and finds none there. It downloads the result artifacts, reports a stack with none, such as one whose job was cancelled while it waited for an environment's reviewers, as `unknown`, and sets the outputs below. It also needs `version`, whose `results-namespace` output names the artifacts it downloads and whose `attempt` output tells it whether this attempt re-ran every job or only the failed ones.

| Input | Type | Default | Description |
| --- | --- | --- | --- |
| `run-id` | string | required | Stackorder run id from the dispatch |
| `mode` | string | required | `plan`, `apply` or `drift` |
| `wave` | string | `''` | Wave index of this dispatch, shown in job names |
| `sha` | string | `''` | Commit to check out; empty falls back to each entry's `sha`, then to the dispatched ref |
| `stacks` | string | required | JSON array of `v1.MatrixEntry` objects, each carrying its GitHub environment; for applies also `plan_run_id` and `artifact` |
| `server-url` | string | required | Base URL of the Stackorder server |
| `aws-role-arn-map` | string | `''` | JSON object from `prefix/`, `path:instance` or `:instance` to the IAM role ARN for applies (see [AWS role selection](#shared-behaviour)) |
| `aws-role-arn` | string | `''` | IAM role for every stack that matches no key in `aws-role-arn-map` |
| `aws-plan-role-arn` | string | `''` | IAM role for plan and drift dispatches, which run under the `default` environment and never use `aws-role-arn-map`; empty falls back to `aws-role-arn` |
| `aws-role-session-name` | string | `''` | Role session name, or a JSON object with `plan`, `apply` and `drift` keys; empty keeps the `configure-aws-credentials` default (see [Role session name](#shared-behaviour)) |
| `aws-role-duration-seconds` | string | `''` | Role session duration in seconds, from `900` to `43200`, or a JSON object with `plan`, `apply` and `drift` keys; empty keeps the one-hour default (see [Role session duration](#shared-behaviour)) |
| `aws-region` | string | `us-east-1` | AWS region for the credentials |
| `tool` | string | `terraform` | `terraform` or `tofu`, used when an entry names no tool |
| `tool-version` | string | `latest` | Tool version, used when an entry pins none |
| `stackorder-version` | string | `latest` | `stackorder` release to install |
| `runner` | string | `ubuntu-latest` | Runner label, or a JSON array or object passed to `runs-on` |
| `max-parallel` | number | `6` | Maximum number of stacks run at the same time |
| `working-directory` | string | `.` | Directory `stackorder` runs in, relative to the repository root |
| `env` | string | `''` | Environment variables for each job, as `KEY=VALUE` lines or `KEY<<DELIMITER` multi-line values (see [Provider credentials and environment variables](#provider-credentials-and-environment-variables)) |
| `git-app-client-id` | string | `''` | Client ID of a GitHub App that can read the module repositories; with the `git-app-private-key` secret, git fetches the caller's other private repositories with a read-only installation token (see [Modules in other private repositories](#modules-in-other-private-repositories)) |
| `git-repositories` | string | `''` | Comma separated repositories of the caller's owner that the App token covers, such as `terraform-modules,policy-modules`; empty covers every repository the App's installation can read |
| `submodules` | string | `false` | Whether the checkout of the `run` jobs, for plan, apply and drift dispatches alike, checks out git submodules: `false`, `true` or `recursive`, in any letter case; any other value fails the job before checkout (see [Submodules and Git LFS](#submodules-and-git-lfs)) |
| `lfs` | boolean | `false` | Whether the checkout of the `run` jobs, for plan, apply and drift dispatches alike, downloads Git LFS objects in place of their pointer files |

| Secret | Required | Description |
| --- | --- | --- |
| `env` | no | Environment variables with secret values for each job, in the syntax of the `env` input; every value is masked in the log. An environment secret named `ENV` on the job's GitHub environment takes its place, but only when the caller passes `env`, even from an unset secret; without it the job gets an empty value. This is the runner's observed behaviour, which GitHub does not document |
| `git-app-private-key` | no | Private key of the GitHub App named by `git-app-client-id` |
| `git-token` | no | Token, such as a fine-grained personal access token, that git uses for the caller's other private repositories when no App is set |
| `checkout-token` | no | Token every checkout uses in place of the job's `GITHUB_TOKEN`, for submodules or Git LFS objects in other private repositories; it must also read the calling repository, and is not left in the checkout's git configuration (see [Submodules and Git LFS](#submodules-and-git-lfs)) |

#### Routing results

| Output | Description |
| --- | --- |
| `results` | JSON array with one entry per `stacks` entry, in its order |
| `failed` | `true` when a stack's `outcome` is not `success`, or a `run` job did not succeed; otherwise `false` |
| `failed-stacks` | JSON array of the keys of the stacks whose `outcome` is not `success` |
| `drifted` | `true` when a stack drifted; otherwise `false` |
| `drifted-stacks` | JSON array of the keys of the stacks that drifted |
| `run-url` | The run's page on the server, `<server-url>/runs/<run-id>`; empty when `server-url` is empty |

Each entry of `results` has the stack's `key` and `environment`, the dispatch's `mode` and `wave`, and:

| Field | Description |
| --- | --- |
| `outcome` | `success`, `failure` or `cancelled`, the status of the stack's job once its `plan`, `apply` or `drift` step ended; `unknown` when the job left no result. After a re-run of all jobs, a result an earlier attempt recorded is `unknown` too, since the job ran again and left none. After a re-run of the failed jobs, or of one job, the results of the jobs it left alone are kept, and a job it re-ran that started but left no result is `unknown`, unless the first step of that job could not upload its mark either. In such a re-run, a job that never reached its first step, such as one rejected at its environment's review, ran nothing and keeps its earlier result. When the re-run failed while every stack still had a successful result, the results from an earlier attempt are `unknown`, since one of them may be the job that failed |
| `drifted` | `true` when a drift check found drift. Drift never fails a job, so this is the only place it shows |
| `has_changes` | For a plan, the `has-changes` output; for a drift check, `drifted`; for an apply, whether its summary counts any change |
| `unconfirmed` | `true` when the server could not confirm a plan |
| `summary` | The JSON summary the CLI wrote: counts and resource addresses, never attribute values; `null` when there is none. When the outputs would exceed the 1 MB GitHub allows a job's outputs, counted in UTF-16, which is about half a million characters of JSON, the address lists are left out of every summary and the job warns |

A job in the caller can act on them, for instance to post failed applies and drift to a chat webhook. It needs no permissions, and its own secrets and destinations stay in the repository:

```yaml
  notify:
    needs: run
    if: always() && (needs.run.outputs.failed != 'false' || needs.run.outputs.drifted == 'true')
    runs-on: ubuntu-latest
    permissions: {}
    steps:
      - env:
          WEBHOOK_URL: ${{ secrets.ACME_ALERTS_WEBHOOK }}
          TEXT: "stackorder ${{ inputs.mode }} in ${{ github.repository }}: failed ${{ needs.run.outputs.failed-stacks }}, drifted ${{ needs.run.outputs.drifted-stacks }}, ${{ needs.run.outputs.run-url }}"
        run: |
          jq -n --arg text "$TEXT" '{text: $text}' | curl -fsS -X POST -H 'Content-Type: application/json' -d @- "$WEBHOOK_URL"
```

`failed != 'false'` also notifies when the outputs are empty because the `results` job itself did not run to the end. Both jobs read results with `jq`, which GitHub-hosted runners have and self-hosted runners may need installed.

A `stacks` entry looks like this (the shape of `v1.MatrixEntry`):

```json
{
  "stack": "stacks/prod/vpc",
  "key": "stacks/prod/vpc",
  "instance": "",
  "workspace": "",
  "environment": "production",
  "wave": 0,
  "tool": "tofu",
  "tool_version": "1.9.0",
  "plan_output": "full",
  "sha": "4f1c0de2b9a8e7d6c5b4a3928170f6e5d4c3b2a1",
  "plan_run_id": 16123456789,
  "artifact": "stackorder-plan-stacks-prod-vpc-69df0ef0-4f1c0de2b9a8e7d6c5b4a3928170f6e5d4c3b2a1"
}
```

### Shared behaviour

- **AWS role selection.** A small step picks the role for the stack from its key (`matrix.key`), path (`matrix.stack`) and instance (`matrix.instance`, or `matrix.workspace` for entries from an older CLI). `aws-role-arn-map` keys take three forms, and the first that matches wins:
  1. `path:instance`, an exact stack key such as `infra/kyc:production`;
  2. `:instance`, that instance in any directory, such as `:production`;
  3. a path prefix such as `stacks/prod/`, matched on whole path segments (`stacks/prod/` and `stacks/prod` both match `stacks/prod/vpc`, `stacks/pro` does not); the longest matching prefix wins.

  With no match the step uses `aws-role-arn`. When neither yields a role the job logs a notice and skips `configure-aws-credentials`, which suits self-hosted runners with an instance role. Reading `aws-role-arn-map` needs `jq` on the runner; GitHub-hosted runners have it, self-hosted runners may need it installed. For `mode: plan` and `mode: drift` in `run.yml` the map is ignored: those dispatches run under the `default` environment and assume `aws-plan-role-arn`, falling back to `aws-role-arn`. Pull request plans in `plan.yml` use the map passed to `plan.yml`, which must hold only read-only plan roles (see [AWS roles for stack instances](#aws-roles-for-stack-instances)).
- **Role session name.** `aws-role-session-name` is passed to `configure-aws-credentials` as `role-session-name`, so CloudTrail shows which workflow assumed the role. It is either a name or a JSON object with `plan`, `apply` and `drift` keys, such as `{"plan": "stackorder-plan", "apply": "stackorder-apply"}`; `drift` falls back to `plan`, and `plan.yml` always uses `plan`. Characters outside `[\w+=,.@-]` become `-` and the name is cut to 64 characters; a name of one character fails the job, since AWS needs 2 to 64. An empty name, or a JSON object with no value for the mode, keeps the action's default, `GitHubActions`.
- **Role session duration.** `aws-role-duration-seconds` is passed to `configure-aws-credentials` as `role-duration-seconds`, so a long apply, such as a large first apply or a database upgrade, keeps its credentials past the default of one hour. It takes the same two forms as the session name, such as `{"apply": 10800}`, with `drift` falling back to `plan` and `plan.yml` always using `plan`. The value must be a whole number of seconds from `900` to `43200`; any other value fails the job with an error naming the input before it assumes the role. The role's maximum session duration (`MaxSessionDuration`) must be at least the value, or the assume step fails. Only the session the workflow assumes gets longer: a role chained from it, such as one a provider's `assume_role` block assumes, still lasts at most one hour. A longer session also keeps leaked credentials usable for longer, so raise it for the apply role only, not the plan role that pull request code runs under. An empty value, or a JSON object with no value for the mode, keeps the action's default of one hour.
- **Environment variables.** The `Export env` step appends the `env` input, then the `env` secret, to `$GITHUB_ENV`, so every later step of the job sees them: the AWS credentials step, the `stackorder` action, Terraform or OpenTofu and the hooks. The `resolve` job never gets them. See [Provider credentials and environment variables](#provider-credentials-and-environment-variables).
- **Tool selection.** The job sets `STACKORDER_TOOL` to the tool it installed, so the CLI always calls the binary that is on `PATH`.
- **Plugin cache.** `TF_PLUGIN_CACHE_DIR` points at `$RUNNER_TEMP/terraform-plugin-cache`. When the stack has a `.terraform.lock.hcl` under `working-directory`, the directory is cached with `actions/cache@v4` under a key built from the runner OS and architecture, the tool and the hash of that file, and only an entry with exactly that key is restored, so an entry holds only the providers of one lock file. A stack without a lock file gets no cache. Terraform 1.4 and later and OpenTofu install a provider from the cache only when the lock file already holds an `h1:` checksum for the runner's platform, so the cache helps only when the lock file is committed with checksums for every platform that runs `init`, for example `terraform providers lock -platform=linux_amd64 -platform=linux_arm64 -platform=darwin_arm64`. A lock file created on a workstation has `h1:` checksums for that platform only: `init` then downloads every provider on each run, and `stackorder` v0.7.0 and later report it with a warning that names the stack and the platform. A repository that cannot commit a lock file, for example because it serves both Terraform and OpenTofu, gets no benefit from the cache; a provider network mirror, or providers installed on self-hosted runners, serves it better than `TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE`.
- **Hooks.** `.stackorder/hooks/pre-plan.sh`, `post-plan.sh`, `pre-apply.sh` and `post-apply.sh` are run by the CLI itself, with `STACKORDER_STACK`, `STACKORDER_STACK_PATH`, `STACKORDER_INSTANCE`, `STACKORDER_RUN_ID`, `STACKORDER_PLAN_JSON` and `STACKORDER_PLAN_FILE` set, plus the stack's configured `env` for the mode, so they behave the same in CI and on a laptop and need no workflow step.
- **Internal action references.** The reusable workflows use `stackorder/actions/setup@v1` and the other actions at `@v1`. A reusable workflow cannot refer to actions in its own repository by relative path when another repository calls it, so it names them in full; this repository's CI runs the same actions from their local paths.

### AWS roles for stack instances

A stack directory with several instances, such as `infra/kyc:production` and `infra/kyc:staging`, can get its AWS access in two ways.

**One OIDC role per instance.** Map each instance to its own role. The GitHub environment of each apply job gates it, and each apply role's trust policy must require that environment (`repo:acme/infra:environment:production`). The map picks a role from the stack key, path and instance name, which a pull request can change, so the environment in the trust policy is what ties an apply role to its gate:

```yaml
      aws-role-arn-map: '{":production": "arn:aws:iam::111111111111:role/stackorder-apply", ":staging": "arn:aws:iam::222222222222:role/stackorder-apply", "infra/kyc:production": "arn:aws:iam::111111111111:role/stackorder-apply-kyc"}'
```

`aws-role-arn-map` applies only to the workflow it is passed to. Never pass the apply map to `plan.yml`: pull request plans run the pull request's code with no GitHub environment, so give `plan.yml` a read-only plan role in `aws-role-arn`, or its own `aws-role-arn-map` of plan-only roles that trust the repository's `pull_request` tokens. Server-dispatched plans and drift checks in `run.yml` assume the single `aws-plan-role-arn`, so that role must be able to read every instance's state.

**One bootstrap role, provider `assume_role` per instance.** The workflows assume one OIDC role per mode: `aws-role-arn` in `plan.yml` for pull request plans, and in `run.yml` `aws-plan-role-arn` for plan and drift dispatches and `aws-role-arn` for applies. The Terraform or OpenTofu provider then assumes the instance's own role in its `assume_role` block, read from a variable that the repository's `env` configuration in `stackorder.yaml` sets per instance, with a `plan` and an `apply` value (see [`env`](https://docs.stackorder.io/configuration/instances#env) and [One bootstrap role and a provider role per account](https://docs.stackorder.io/configuration/instances#bootstrap-roles) on the Stack instances page of the Stackorder documentation). Declare that variable `ephemeral` (Terraform 1.10 or later, OpenTofu 1.11 or later): the value of a non-ephemeral variable is frozen in the saved plan, so an apply would otherwise assume the plan-time role. The workflow side is only the two roles:

```yaml
# stackorder-plan.yml
    with:
      aws-role-arn: arn:aws:iam::123456789012:role/stackorder-bootstrap-plan
      aws-role-session-name: stackorder-plan
```

```yaml
# stackorder-run.yml
    with:
      aws-plan-role-arn: arn:aws:iam::123456789012:role/stackorder-bootstrap-plan
      aws-role-arn: arn:aws:iam::123456789012:role/stackorder-bootstrap-apply
      aws-role-session-name: '{"plan": "stackorder-plan", "apply": "stackorder-apply"}'
      aws-role-duration-seconds: '{"apply": 10800}'
```

Each bootstrap role needs `sts:AssumeRole` on the instance roles, and each instance role must trust it. A session reached by role chaining lasts at most one hour, whatever the role's maximum session duration, so a longer plan or apply fails when its credentials expire. `aws-role-duration-seconds` lengthens only the bootstrap session, which still helps the backend write the state and release its lock at the end of a long apply, but the provider's chained session does not grow, so a stack whose provider work runs past an hour still needs splitting.

### Provider credentials and environment variables

AWS credentials come from the OIDC role. Every other credential a provider needs, and any other environment variable, reaches the jobs through two values that both workflows take:

- the **`env` input**, for values that are not secret: they are in the workflow file and may show in the log;
- the **`env` secret**, for secret values: the job registers every line of every value with `::add-mask::` before it exports anything, so the runner replaces them with `***` in the log. Keep other values out of it: a short value such as `1` or `true` would be replaced wherever it appears in the job's log.

Both use the syntax of `$GITHUB_ENV`: one `KEY=VALUE` per line, or a multi-line value such as a PEM key between `KEY<<DELIMITER` and a line holding only `DELIMITER`.

```text
CLOUDFLARE_API_TOKEN=0123456789abcdef
TLS_CLIENT_KEY<<EOF
-----BEGIN PRIVATE KEY-----
...
-----END PRIVATE KEY-----
EOF
```

The `Export env` step runs in the `plan` job of `plan.yml` and the `run` job of `run.yml`, after `stackorder` is installed and before the AWS credentials step, and appends the input and then the secret to `$GITHUB_ENV`: for a name in both, the secret's value wins. The rules:

- **Names.** A name matches `[A-Za-z_][A-Za-z0-9_]*`. Names starting with `GITHUB_`, `RUNNER_`, `ACTIONS_`, `STACKORDER_` or `LD_`, and `PATH`, `HOME`, `NODE_OPTIONS`, `BASH_ENV`, `BASHOPTS`, `SHELLOPTS` and `PS4`, are refused in any letter case, since they would redirect the runner, the later steps or the `stackorder` CLI. These include the names the CLI refuses in the [`env` key of `stackorder.yaml`](https://docs.stackorder.io/configuration/instances#env). The GitHub provider's variables, `GITHUB_TOKEN`, `GITHUB_OWNER`, `GITHUB_BASE_URL`, `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID` and `GITHUB_APP_PEM_FILE`, are accepted (see [The GitHub provider](#the-github-provider)). The list guards against mistakes; it is not a security boundary, since the stack's own code runs in the same job.
- **Errors.** A reserved name, or a name that does not match, fails the job with an error naming the reserved name or the line's number, and reading goes on to report the others. A line that is neither `KEY=VALUE` nor `KEY<<DELIMITER`, `<<` with no delimiter, or a multi-line value with no closing line fails the job with the line's number and stops reading that value. An error never shows a line's text, and nothing is exported when there is any error.
- **Blank lines** outside a multi-line value are skipped, and a trailing carriage return is dropped from every line.
- **Later steps.** When the job assumes a role, `configure-aws-credentials` sets `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_REGION` and `AWS_DEFAULT_REGION` after this step, so they replace any of the same name from `env`. When no role applies, the step is skipped and these names keep their `env` values. Other `AWS_` variables, such as `AWS_PROFILE` or `AWS_ENDPOINT_URL`, stay set and change how the AWS SDKs and the S3 backend find credentials and endpoints. `TF_PLUGIN_CACHE_DIR` is set after this step too.

#### The GitHub provider

A stack that manages GitHub with the `integrations/github` provider, such as the repositories and teams of the `acme` organization, gets its token from the `env` secret like any other credential, for example `GITHUB_TOKEN=<token>` in the secret and `GITHUB_OWNER=acme` in the input. The job's own token never reaches it: `resolve`, `plan` and `drift` pass their `github-token` input to the CLI as `STACKORDER_GITHUB_TOKEN`, a name the provider does not read, and `apply` passes none, so the provider gets the same credentials in plan, apply and drift jobs. The stackorder CLI from v0.8.0 uses `STACKORDER_GITHUB_TOKEN` only for its fallback checks and removes it from the environment of Terraform, OpenTofu and the hooks. An older one reads only `GITHUB_TOKEN` and passes `STACKORDER_GITHUB_TOKEN` on to them unchanged: it posts its fallback checks with a `GITHUB_TOKEN` given through `env`, and without one posts none and only warns. See [The GitHub provider](https://docs.stackorder.io/configuration/workflows#github-provider).

#### Passing the `env` secret

`secrets: inherit` gives a reusable workflow the caller's secrets only when both are in the same organization or enterprise. For a repository outside the `stackorder` organization it passes nothing, so pass the secret by name:

```yaml
    secrets:
      env: ${{ secrets.STACKORDER_ENV }}
```

Where `secrets: inherit` does apply, such as a copy of these workflows in your own organization, the declared `env` secret reads the caller's secret named `ENV`: secret names are case insensitive.

The `run` job of `run.yml` declares `environment: ${{ matrix.environment }}`, and GitHub gives a called job that declares an environment that environment's secret in place of the secret of the same name from the caller. An environment secret named `ENV` therefore replaces the whole `env` secret, without merging, in the jobs under that environment: applies under `production` read the `ENV` secret of `production`, and server-dispatched plans and drift checks, which run under `default`, read the one of `default`. Plan jobs of `plan.yml` declare no environment and get only what the caller passes.

#### Which credentials a plan may hold

A pull request plan runs the pull request's code, and so does a plan the server dispatches for a pull request: that code can read every variable of the job and send it anywhere. Treat `env` like the AWS roles:

- give pull request plans, and the `default` environment, only read-only tokens;
- keep tokens that can change infrastructure in `ENV` environment secrets of the environments whose protection rules gate applies, never in a repository or organization secret, which a pull request can pass to its own plan by editing the calling workflow.

#### Example: a Cloudflare API token

The Cloudflare provider reads `CLOUDFLARE_API_TOKEN`. Create a read-only API token and store it as the repository secret `STACKORDER_ENV` with the value `CLOUDFLARE_API_TOKEN=<read-only token>`, then create a token that can edit the same resources and store `CLOUDFLARE_API_TOKEN=<edit token>` as the environment secret `ENV` of `production`. Both wrappers pass the repository secret, and the account id, which is not secret, as an input:

```yaml
# stackorder-plan.yml
jobs:
  plan:
    uses: stackorder/actions/.github/workflows/plan.yml@v1
    permissions:
      id-token: write
      contents: read
      checks: write
      pull-requests: read
      actions: read
    with:
      server-url: https://stackorder.example.com
      aws-role-arn: arn:aws:iam::123456789012:role/stackorder-plan
      env: |
        CLOUDFLARE_ACCOUNT_ID=0123456789abcdef0123456789abcdef
    secrets:
      env: ${{ secrets.STACKORDER_ENV }}
```

```yaml
# stackorder-run.yml
jobs:
  run:
    uses: stackorder/actions/.github/workflows/run.yml@v1
    permissions:
      id-token: write
      contents: read
      actions: read
      checks: write
    with:
      server-url: https://stackorder.example.com
      run-id: ${{ inputs.run_id }}
      mode: ${{ inputs.mode }}
      wave: ${{ inputs.wave }}
      sha: ${{ inputs.sha }}
      stacks: ${{ inputs.stacks }}
      aws-plan-role-arn: arn:aws:iam::123456789012:role/stackorder-plan
      aws-role-arn-map: '{"stacks/prod/": "arn:aws:iam::123456789012:role/stackorder-apply-prod"}'
      env: |
        CLOUDFLARE_ACCOUNT_ID=0123456789abcdef0123456789abcdef
    secrets:
      env: ${{ secrets.STACKORDER_ENV }}
```

Pull request plans and dispatched plans get the read-only token; applies under `production` get the edit token from the environment secret, and only once the environment's protection rules have passed. A provider environment variable is never written to the plan file.

#### Example: an ephemeral Terraform variable

A provider argument can take the token from a variable instead. Terraform and OpenTofu read a variable `x` from `TF_VAR_x`, so the secret holds `TF_VAR_cloudflare_api_token=<token>`. Declare the variable `ephemeral` (Terraform 1.10 or later, OpenTofu 1.11 or later):

```hcl
variable "cloudflare_api_token" {
  type      = string
  sensitive = true
  ephemeral = true
}

provider "cloudflare" {
  api_token = var.cloudflare_api_token
}
```

A saved plan stores the value of every variable that is not ephemeral. The `plan` action uploads the plan file as a workflow artifact, which anyone who can read the repository can download, and `stackorder apply` applies the saved plan with the value it holds, so without `ephemeral` the plan-time token would be both published and used for the apply. An ephemeral variable is left out of the plan and read again at apply time, from the apply job's `env`.

### Modules in other private repositories

The scanner and the server never fetch a module, but `terraform init` and `tofu init` in the plan, apply and drift jobs do. A module whose source is another private repository, such as `git::https://github.com/acme/terraform-modules.git//vpc?ref=v1.2.0`, needs credentials that the job's `GITHUB_TOKEN` lacks, since it can read only the calling repository. Both workflows take them in one of two forms:

- **A GitHub App**, the better choice: `git-app-client-id`, the `git-app-private-key` secret and, optionally, `git-repositories`. Each job mints an installation token with `actions/create-github-app-token@v3` for the caller's owner (`github.repository_owner`), with `contents: read` only, for the repositories `git-repositories` lists, or for every repository the App's installation can read when it is empty. The token lasts one hour, as a chained AWS role session does, and the action revokes it when the job ends.
- **A `git-token` secret**, such as a fine-grained personal access token with read access to the module repositories, for when an App cannot be used. When both are set, the App's token is used.

The `Select git credentials` step checks what was given, and fails when `git-app-client-id` comes without the key or the key without it. After the token is minted, `Configure git credentials` registers it with `::add-mask::` and adds three `url.<base>.insteadOf` rules to the job's environment through `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>` and `GIT_CONFIG_VALUE_<n>`, so that git fetches every source that starts with `https://<host>/<owner>/`, `ssh://git@<host>/<owner>/` or `git@<host>:<owner>/` over HTTPS with the token. A fourth entry sets an empty `http.<scheme>://x-access-token@<host>/<owner>/.extraheader`, since `actions/checkout` leaves the job's `GITHUB_TOKEN` in an `extraheader` of the checkout's git configuration, and git commands run inside the checkout, such as the `git ls-remote` that `init` runs for a source without `ref`, would otherwise send that token in place of this one. `<host>` comes from `github.server_url`, so GitHub Enterprise Server works too. Sources of other owners and other hosts are left alone. Both steps run after `Export env` and before the AWS credentials step, in the `plan` job of `plan.yml` and the `run` job of `run.yml`, never in `resolve`; with none of these values set, they do nothing.

- **Nothing in git configuration.** The rules live in the job's environment, not in the runner's git configuration, so a later job on a self-hosted runner never finds them. The token is still written to the file behind `GITHUB_ENV` in the runner's temporary directory, like every value a step exports, so on a self-hosted runner that is not ephemeral, anyone who can read the runner's files can read it while the job runs, and after a crash until the runner cleans up. An App token stops working within the hour or when the job ends; a `git-token` lasts until it expires or is revoked. `GIT_CONFIG_*` entries the `env` input or secret already sets are kept, and the rules are added after them.
- **git 2.31 or later.** Older git ignores `GIT_CONFIG_COUNT`, so the step fails on it rather than letting `init` fail on authentication. GitHub-hosted runners have a recent git.
- **Letter case.** git compares the prefixes letter for letter, so write the owner in module sources as `github.repository_owner` spells it.
- **Passing the secret.** `secrets: inherit` passes nothing to a workflow in another organization, so pass `git-app-private-key` or `git-token` by name, as for [`env`](#passing-the-env-secret).
- **The calling repository.** The rules cover every repository of the owner, the calling one too, so a hook that fetches the calling repository over HTTPS after these steps does so with this token, which then needs read access to it.
- **What a saved plan holds.** A Terraform or OpenTofu plan file holds the configuration of every module the stack uses, and the `plan` action uploads it as a workflow artifact that anyone who can read the calling repository can download. Fetch only modules that everyone who can read the calling repository may read.
- **What a plan can read.** A pull request plan runs the pull request's code, which can read the token and send it anywhere, and a pull request from a branch of the calling repository can edit its calling workflow to read the App's private key as well. With the key it can mint tokens for every repository the App is installed on, not only those `git-repositories` lists, until the key is revoked. Give the App `Contents: read` and nothing else, install it only on module repositories that everyone who can push a branch to the calling repository may read, and list them in `git-repositories`.

```yaml
    with:
      git-app-client-id: ${{ vars.STACKORDER_GIT_APP_CLIENT_ID }}
      git-repositories: terraform-modules,policy-modules
    secrets:
      git-app-private-key: ${{ secrets.STACKORDER_GIT_APP_PRIVATE_KEY }}
```

### Submodules and Git LFS

`actions/checkout` leaves a git submodule as an empty directory and a Git LFS file as its pointer text unless told otherwise, so a stack whose module source is inside a submodule, such as `../../../modules/shared/vpc` with `modules/shared` a submodule of `acme/terraform-modules`, fails `init`, and a file read with `file()` or uploaded as a Lambda package through `filename` is the pointer. Both workflows take `submodules` (`false`, `true` or `recursive`) and `lfs` and pass them to every checkout: the `resolve` job's, so the scan sees the modules inside submodules, the `plan` jobs' and the `run` jobs' of plan, apply and drift dispatches. Hooks cannot do it in their place: `pre-apply.sh` runs after `init`, and `stackorder drift` runs no hooks. Any other `submodules` value, even a keyword with whitespace around it, fails the `Check submodules` step before the checkout of `resolve` and `run`, where `actions/checkout` would treat most such values as `false`.

```yaml
    with:
      submodules: recursive
      lfs: true
    secrets:
      checkout-token: ${{ secrets.STACKORDER_CHECKOUT_TOKEN }}
```

- **`checkout-token`.** The job's `GITHUB_TOKEN` reads only the calling repository. For submodules or LFS objects in other private repositories, pass a token that reads them and the calling repository, such as a fine-grained personal access token with `Contents: read`, by name, as for [`env`](#passing-the-env-secret). Every checkout then uses it with `persist-credentials: false`, so the token is not left in `.git/config`, where hooks, Terraform and OpenTofu could read it, and git commands run later inside the checkout get no credentials from it. Without the secret, every checkout uses the job's `GITHUB_TOKEN` and persists it, as before. `actions/checkout` turns `git@github.com:` submodule URLs into HTTPS ones and authenticates to the workflow's own GitHub host only; the [git credentials for modules](#modules-in-other-private-repositories) are set up after the checkout and do not cover it.
- **What a plan can read.** A pull request from a branch of the calling repository can edit its calling workflow to read the secret, so give the token read access only to repositories that everyone who can push a branch to the calling repository may read.
- **What a saved plan holds.** A Terraform or OpenTofu plan file holds the configuration of every module the stack uses, including those inside submodules, and the `plan` action uploads it as a workflow artifact that anyone who can read the calling repository can download. Check out only submodules that everyone who can read the calling repository may read, as for [modules in other private repositories](#modules-in-other-private-repositories).
- **LFS files inside submodules.** `actions/checkout` sets up Git LFS in the repository's own `.git/config` and downloads the repository's LFS objects, but checks submodules out with a plain `git submodule update`, which replaces a submodule's pointer files only when the Git LFS filters are set in the runner's system or global git configuration. GitHub-hosted Ubuntu runners have them. On a self-hosted runner, install `git-lfs` and run `git lfs install --system` once. With `lfs: true` and `submodules` set, the `plan` jobs and the `run` jobs check every file tracked by LFS inside a checked-out submodule right after the checkout, in the `Check LFS files in submodules` step, and fail before Terraform or OpenTofu runs when one is still pointer text, naming each such file, so an apply never uploads a pointer in place of the file.
- **Moving a submodule.** git reports a submodule moved to another commit as the submodule's path alone. With a Stackorder server, the CLI lists the changed paths and the server resolves the affected stacks from them, so the server has to run stackorder v0.10.0 or later to plan every stack that uses a module inside the submodule; an earlier server plans nothing for such a change, whatever `stackorder-version` says. The CLI that `stackorder-version` installs needs v0.10.0 or later only when it resolves the stacks itself, without a server or with an unreachable one, or when `.gitmodules` sets `ignore = all` for the submodule, which hides the bump from an earlier CLI's list of changed paths.

## Actions

Apart from `drift`, the composite actions contain no logic beyond passing inputs to the CLI, so `resolve`, `plan` and `apply` can be replaced by a direct `run: exec stackorder …` step. `drift` also turns exit code 2 into a passing step with the `exit-code` output, which a direct `exec` cannot do, so a step replacing it has to run the CLI and forward the signal as [`drift/action.yml`](drift/action.yml) does. They expect `stackorder` on `PATH` (from [`setup`](#setup)); inputs are passed through environment variables, never interpolated into scripts.

When a job on a Linux or macOS runner is cancelled, the runner sends `SIGINT` to the step's process, `SIGTERM` 7.5 s later, and kills it about 10 s after the first signal. The step's shell does not pass a signal on to a command it is waiting for, so `plan` and `apply` `exec` the CLI, making it the step's process, and `drift`, which needs the exit code afterwards, runs it in the background and forwards either signal to it as `SIGTERM`. The CLI then interrupts Terraform or OpenTofu so it can release the state lock. `stackorder` v0.7.0 and later kill the tool 5 s later and report the result within 3 s, inside the runner's window; v0.6.0 and earlier wait up to 2 minutes for the tool, so the runner can kill the job first. Either way, if the tool is killed before it exits, by the CLI or with the job by the runner, the state lock may still be held, so check it before the next run of the stack, and a tool still running when the runner kills the job also leaves the result unreported, so do not cancel an apply in progress; see [Cancelling a job](https://docs.stackorder.io/reference/cli#cancel). A direct `run:` step needs `exec` for the same reason. On a Windows runner the CLI cannot interrupt the tool and kills it at once, so a cancelled job there can leave the state lock held.

### setup

```yaml
- uses: stackorder/actions@v1
  with:
    version: 0.4.0
```

`stackorder/actions@v1` (the root GitHub Marketplace entrypoint) and `stackorder/actions/setup@v1` run the same action with the same inputs and outputs.

Maps the runner to `linux`, `darwin` or `windows` and `amd64` or `arm64`, downloads `stackorder_<version>_<os>_<arch>.tar.gz` (`.zip` on Windows) from `https://github.com/stackorder/stackorder/releases/download/v<version>/`, checks it against the `sha256` line for that file in `stackorder_<version>_checksums.txt`, extracts it, caches it with `@actions/tool-cache` under the tool name `stackorder`, and adds it to `PATH`. A version already in the runner's tool cache is used without downloading. Any failure (unsupported runner, unknown version, missing asset, checksum mismatch, archive without the binary) fails the step with a message naming the version, platform and URL.

| Input | Default | Description |
| --- | --- | --- |
| `version` | `latest` | Release to install, as `1.2.3` or `v1.2.3`; `latest` resolves the newest release through `GET https://api.github.com/repos/stackorder/stackorder/releases/latest` |
| `token` | `${{ github.token }}` on github.com, empty elsewhere | github.com token sent to the GitHub API when resolving `latest`. A GitHub Enterprise Server token is never sent to github.com; there, `latest` is resolved anonymously unless you pass a github.com token, or pin `version` |
| `checksum` | `true` | Verify the archive against the release checksums file: `true` or `false`, and any other value fails the step |
| `resolve-only` | `false` | Resolve `version` and set the `version` output without downloading, caching or adding the CLI to `PATH`: `true` or `false`, and any other value fails the step. Use it to resolve `latest` once in one job and pass the result to jobs that install the CLI, as `run.yml` does |

| Output | Description |
| --- | --- |
| `version` | Resolved version, without the leading `v`; set whether or not the CLI is installed |
| `path` | Absolute path to the installed `stackorder` binary; empty when `resolve-only` is `true` |

### resolve

Runs `stackorder resolve --server <server-url> [--base <base-ref>] [--stacks <stacks>]`.

| Input | Default | Description |
| --- | --- | --- |
| `base-ref` | `''` | Git ref to diff against; empty lets the CLI use the pull request base |
| `stacks` | `''` | Comma separated stack keys to restrict the run to |
| `server-url` | required | Base URL of the Stackorder server |
| `working-directory` | `.` | Directory to run `stackorder` in |
| `github-token` | `${{ github.token }}` | Token used to post a neutral check when the server is unreachable, passed to the CLI as `STACKORDER_GITHUB_TOKEN` |

| Output | Description |
| --- | --- |
| `matrix` | JSON object `{"include": [...]}` of `v1.MatrixEntry`, for `strategy.matrix` |
| `waves` | JSON array of stack keys per wave |
| `affected` | JSON array of affected stacks and why each is affected |
| `count` | Number of affected stacks |
| `run-id` | Stackorder run id |
| `unconfirmed` | `true` when the server was unreachable and the CLI resolved locally |

### plan

Runs `stackorder plan --stack <stack> --run-id <run-id> --server <server-url>` with `STACKORDER_PLAN_DIR` set to `$GITHUB_WORKSPACE/.stackorder/plans`, then uploads the plan file, and the `plan-files` archive when the CLI writes one, with `actions/upload-artifact@v4` in one artifact under the name the CLI reports (`stackorder-plan-<slug>-<sha>`, where the slug is the stack key with `/` and `:` replaced by `-` followed by `-` and the first 8 hex characters of the key's SHA-256), failing if the file is missing. The stackorder CLI from v0.8.0 cuts the end of a key too long for a file name and ends its slug with the first 16 hex characters of the hash instead, so the name is at most 248 bytes and `<artifact>.tfplan` fits in a 255-byte file name; see [`stackorder plan`](https://docs.stackorder.io/reference/cli#plan).

The stackorder CLI from v0.8.0 also writes `<artifact>.tgz` next to the plan file when the stack has files that the apply of the saved plan needs and the apply job's checkout lacks: an untracked `.terraform.lock.hcl`, and the untracked files that match the stack's [`apply.plan_files`](https://docs.stackorder.io/configuration/stack-yaml), such as a zip an `archive_file` data source built. The archive counts towards the repository's artifact storage. An older CLI writes none, and the artifact holds the plan file alone.

| Input | Default | Description |
| --- | --- | --- |
| `stack` | required | Stack key, as `path` or `path:instance` |
| `run-id` | required | Stackorder run id |
| `server-url` | required | Base URL of the Stackorder server |
| `working-directory` | `.` | Directory to run `stackorder` in |
| `upload-artifact` | `true` | Upload the plan file and the plan files archive; only `true` uploads |
| `retention-days` | `5` | Days to keep the plan artifact |
| `github-token` | `${{ github.token }}` | Token used to post a neutral check when the server is unreachable, passed to the CLI as `STACKORDER_GITHUB_TOKEN` |

| Output | Description |
| --- | --- |
| `has-changes` | `true` when the plan changes resources or outputs |
| `artifact` | Name of the plan artifact |
| `plan-file` | Path of the binary plan file |
| `plan-files` | Path of the archive of files the apply of the saved plan needs, `<artifact>.tgz`; empty when there are none or the CLI writes none |
| `summary` | JSON plan summary |
| `unconfirmed` | `true` when the result could not be confirmed by the server |

### apply

Downloads the artifact `artifact` from workflow run `plan-run-id` with `actions/download-artifact@v4` into `$GITHUB_WORKSPACE/.stackorder/plans`, then runs `stackorder apply --stack <stack> --run-id <run-id> --server <server-url> --plan-file $GITHUB_WORKSPACE/.stackorder/plans/<artifact>.tfplan`. The CLI restores the files of `<artifact>.tgz`, when the artifact holds one, into the checkout before `init`. `.stackorder/plans` is the CLI's default `STACKORDER_PLAN_DIR`, anchored at the workspace so `working-directory` does not move it. The download step continues on error: when the artifact has expired the CLI finds no plan file, re-plans, and refuses to apply unless the new plan's resource addresses match the recorded plan.

| Input | Default | Description |
| --- | --- | --- |
| `stack` | required | Stack key, as `path` or `path:instance` |
| `run-id` | required | Stackorder run id |
| `server-url` | required | Base URL of the Stackorder server |
| `plan-run-id` | required | Actions workflow run id that uploaded the plan artifact |
| `artifact` | required | Plan artifact name; the file inside is `<artifact>.tfplan` |
| `working-directory` | `.` | Directory to run `stackorder` in |
| `token` | `${{ github.token }}` | Token for the artifact download; needs `actions: read` |

| Output | Description |
| --- | --- |
| `summary` | JSON summary of the applied changes |

### drift

Runs `stackorder drift --stack <stack> --run-id <run-id> --server <server-url>`. Exit code 2 means drift was found: the step records it and succeeds. Any other non-zero exit code fails the step.

| Input | Default | Description |
| --- | --- | --- |
| `stack` | required | Stack key, as `path` or `path:instance` |
| `run-id` | required | Stackorder run id |
| `server-url` | required | Base URL of the Stackorder server |
| `working-directory` | `.` | Directory to run `stackorder` in |
| `github-token` | `${{ github.token }}` | Token used to post a neutral check when the server is unreachable, passed to the CLI as `STACKORDER_GITHUB_TOKEN` |

| Output | Description |
| --- | --- |
| `drifted` | `true` when real infrastructure differs from the configuration |
| `summary` | JSON summary of the drift |
| `exit-code` | Exit code of `stackorder drift`: `0` no drift, `2` drift found |

## Fork pull requests

A `pull_request` run from a fork gets a read-only `GITHUB_TOKEN` and no `id-token: write`, so it can reach neither the AWS role nor the Stackorder server. `plan.yml` therefore skips `resolve` and `plan` for forks and runs only `fork-notice`, which writes an explanation to the job summary. To get plans, a maintainer can push the branch to the repository itself. Switching the caller to `pull_request_target` does not produce fork plans with these workflows: `plan.yml` skips `resolve` and `plan` whenever the head repository is a fork, whatever the event, and the server accepts plan results only from `pull_request` tokens.

## Versions and pinning

| Reference | Moves | Use it for |
| --- | --- | --- |
| `@v1` | Yes, to every `v1.x.y` release | Receiving fixes and features without breaking changes |
| `@v1.2.3` | No | A fixed release of the workflow or action file you reference |
| `@<commit sha>` | No | Immutable pinning, for example with Dependabot or Renovate updates |

The reusable workflows call this repository's actions at `@v1` and install the `stackorder` CLI given by `stackorder-version` (`latest` by default). Each workflow run resolves `latest` once and installs that one release in every job; `plan.yml` resolves it in its `resolve` job and `run.yml` in a `version` job. A caller that fans a single change over several `run.yml` dispatches (one per wave and environment) and needs the same CLI across all of them should pass a pinned `stackorder-version`, since separate dispatches resolve `latest` independently. Pinning `plan.yml@v1.2.3` pins the workflow file, not the actions it calls; set `stackorder-version` to pin the CLI. If AWS trust policies or `STACKORDER_REQUIRED_WORKFLOW_REF` pin `job_workflow_ref` to `stackorder/actions/.github/workflows/*.yml@refs/tags/v1*`, call the workflows by a `v1` tag, not by a branch or commit.

### How the v1 tag is maintained

Releases are cut by pushing a `vX.Y.Z` tag on `main`. The [release workflow](.github/workflows/release.yml) then:

1. runs the tests and checks that `setup/dist/index.js` matches a fresh build of the source;
2. force-moves the major tag (`v1` for `v1.4.2`) to the tagged commit and pushes it, but only when the tag is the newest stable release of that major, so a patch on an older line (`v1.3.5` after `v1.4.2`) leaves `v1` where it is;
3. creates a GitHub release for the tag with generated notes.

Tags with a pre-release suffix (`v1.5.0-rc.1`) get a pre-release and leave the major tag where it is. A new major version (`v2.0.0`) starts a new major tag and leaves `v1` on the last `v1` release.

## Development

Node 24, npm, and [Git LFS](https://git-lfs.com) (`git lfs install` once), which the tests of the LFS pointer check in `test/workflows.test.ts` run. `setup` is TypeScript in `setup/src`, bundled by esbuild into `setup/dist/index.js`, which is committed because the runner executes it directly.

```sh
npm ci
npm run lint        # ESLint with typescript-eslint
npm run typecheck   # tsc --noEmit
npm test            # Vitest
npm run build       # bundle setup/dist/index.js
npm run check-dist  # build, then fail if setup/dist differs from the commit
```

Rebuild and commit `setup/dist` with every change to `setup/src` or the dependencies. CI runs the checks above, `actionlint` over the workflows (including copies of the reusable workflows pointed at the local actions, so their inputs are checked against the metadata in this repository), a smoke test that `./` and `./setup` fail clearly for a release that does not exist, a run of the composite actions against a stub CLI in [`test/stackorder-stub.sh`](test/stackorder-stub.sh), and a check that `drift` passes on exit codes 0 and 2 and fails on 1 and 3. `test/actions.test.ts` also runs the `plan`, `apply` and `drift` steps with bash against a stub CLI and interrupts them, to check that the stub receives the signal and that the step waits for it to finish and keeps its exit code.

## Repositories

| Repo | Contents |
| --- | --- |
| [`stackorder/stackorder`](https://github.com/stackorder/stackorder) | Go module for the server and the CLI, the embedded UI, migrations, the docs site, and the Terraform module that deploys the server |
| `stackorder/actions` (this repo) | The `setup` JavaScript action, the `resolve`, `plan`, `apply` and `drift` composite actions, and the reusable `plan.yml` and `run.yml` workflows |
| [`stackorder/terraform-provider-stackorder`](https://github.com/stackorder/terraform-provider-stackorder) | The `stackorder/stackorder` provider on the [Terraform Registry](https://registry.terraform.io/providers/stackorder/stackorder/latest) and the [OpenTofu Registry](https://search.opentofu.org/provider/stackorder/stackorder/latest), which reads [shared outputs](https://docs.stackorder.io/configuration/outputs) |
| [`stackorder/example-infra`](https://github.com/stackorder/example-infra) | Demo monorepo used by the end-to-end tests |

## License

[Apache License 2.0](LICENSE)

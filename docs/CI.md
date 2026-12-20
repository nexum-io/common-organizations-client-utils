# CI/CD — common-organizations-client-utils

Platform CI contract: [escrow-docs CI_CONTRACT.md](https://github.com/nexum-io/escrow-docs/blob/develop/docs/ops/CI_CONTRACT.md).

Shared library. No deploy workflows.

## Job graph

| Trigger | Workflow | Jobs |
|---------|----------|------|
| Push → `develop`, `main` and unfiltered `pull_request` | `ci.yml` | `quality` |

`quality` uses Node `20`, `npm ci`, then ``npm run ci:check``.

## Required check names

| Check name | Source |
|------------|--------|
| `quality` | `ci.yml` |

This file does not claim that the check is required on `develop`; org/repo rulesets are not stored in YAML.

## GitHub Environment protection

No deploy Environments. GitHub Team on private repositories does not offer Environment required reviewers or wait timers. **Production Environment approval is not configured** unless a later GitHub settings change is verified outside YAML. Linear naming-gate is the remaining Linear branch convention where that workflow exists. Deploy does not wait on Linear issue status (DEV-2543 / DEV-2546). This repo has no naming-gate workflow on current `origin/develop`.

## Secrets and variables

No GitHub Actions secrets or variables are referenced.

## Documented deviations

- Node pin is `20` on current `origin/develop` (SPA/MS recipes use Node 22).
- No `linear-naming-gate.yml` on current `origin/develop`.
- Stacked PRs are allowed: `pull_request` has no base-branch filter.

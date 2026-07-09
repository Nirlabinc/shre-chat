# Deployment

## App

```text
Name:          Shre Chat (AROS web chat UI)
Repo:          Shreai/shre-chat
Runtime:       Node 22 (Docker: node:22-alpine)
Build command: npm run build            (vite -> dist/)
Start command: node serve.js            (serves dist/ + API on :5510)
Health check:  GET /api/health (also /health, /readyz) on port 5510
```

## Local development

This repo has `file:` dependencies on private sibling checkouts. Expected
layout on a dev machine (parent workspace directory):

```text
<workspace>/
  shre-chat/            this repo
  shre-sdk/             Shreai/shre-sdk (npm install && npm run build)
  libs/shreai-client/   Shreai/shreai monorepo, libs/shreai-client
  packages/contracts/   @shreai/contracts (needed by shre-sdk; deploy hosts only)
  ports.json            platform port map
```

```bash
# install (pnpm per README; npm install --legacy-peer-deps also works)
pnpm install

# run — hot reload on http://localhost:5000
npm run dev

# production build + serve on http://localhost:5510
npm run build && npm run serve

# test (vitest, 338 unit tests; shre-sdk is mocked in the suites)
npm test
```

## Build

```bash
# Frontend bundle
npm run build

# Docker image — build context is the PARENT workspace, not the repo root
# (Dockerfile COPYs shre-chat/, shre-sdk/, libs/shreai-client/, ports.json)
cd <workspace> && docker build -f shre-chat/Dockerfile -t ghcr.io/shreai/shre-chat:dev .
```

## Environments

| Environment | URL | Trigger | Secrets |
|---|---|---|---|
| dev | TBD | push to `main` → image tags `dev`, `dev-<sha>` | vault :5473 `shre/shre-chat/dev/*` |
| qa-beta | TBD | git tag `beta-*` → image tag `beta` | vault :5473 `shre/shre-chat/qa-beta/*` |
| production | TBD | git tag `v*` → semver tags + `latest` | vault :5473 `shre/shre-chat/production/*` |

## Release

```text
Release channel:   main -> dev images; beta-* tags -> beta; v* tags -> production
Artifact location: GitHub Container Registry
Docker image:      ghcr.io/shreai/shre-chat
Download repo:     TBD (Electron desktop builds not yet published)
```

## Rollback

```bash
# Redeploy the previous image tag in the shre-core compose stack on the VPS
docker pull ghcr.io/shreai/shre-chat:<previous-tag>
# repoint the shre-chat service at <previous-tag> in the stack's compose file, then
docker compose up -d shre-chat
```

## Notes

```text
Known deployment constraints:
- Shreai org GitHub Actions is billing-locked: pushed workflows show
  startup_failure until billing is restored. Expected, not a workflow bug.
- CI and Docker Publish need Actions secret ORG_READ_TOKEN (fine-grained PAT,
  contents:read on Shreai/shre-sdk and Shreai/shreai). Keep the source of
  truth in the shre-secrets vault under shre/shre-chat/ci/*.
- Docker Publish is BLOCKED until @shreai/contracts is resolvable in CI:
  shre-sdk depends on file:../packages/contracts, which exists only on deploy
  hosts and is not pushed to GitHub. Publish it (own repo, or vendor into
  Shreai/shre-sdk) to unblock image builds. CI works around this because the
  unit tests mock shre-sdk; the runtime image cannot (serve.js imports it).
- npm run lint is currently non-functional (eslint is not in devDependencies
  and no eslint config is committed); npm run format:check currently fails on
  unformatted files. Both are excluded from CI gates until fixed.

Manual steps:
- Create/rotate ORG_READ_TOKEN repo secret when the PAT expires.

External dependencies:
- shre-router (:5497) for AI routing; shre-secrets vault (:5473);
  Postgres/Redis platform services; ports.json service map.
```

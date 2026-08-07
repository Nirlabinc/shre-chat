# Ownership

## Identity

```text
App name:           Shre Chat (AROS web chat UI)
GitHub owner/repo:  Shreai/shre-chat
Business owner:     Nirlab Inc (Nirav Patel)
Technical owner:    Nirav Patel (@Nirpat3)
Product family:     Shre AI platform
App type:           Web app — Vite + React 19 SPA served by a Node backend
                    (serve.js, port 5510); optional Electron desktop shell
Visibility:         Public repository
Status:             Active
```

## Environments

```text
Dev URL:        TBD
QA/Beta URL:    TBD
Production URL: TBD
Download URL:   TBD (Electron desktop builds via electron-builder -> release/)
```

## Operations

```text
Deployment target: Docker image ghcr.io/shreai/shre-chat via VPS compose stack
                   (stack: shre-core)
Secrets namespace: shre-secrets vault (:5473), shre/shre-chat/<env>/*
Logs:              TBD
Monitoring:        TBD — health endpoints /api/health, /health, /readyz on :5510
Rollback owner:    Nirav Patel (@Nirpat3) — redeploy previous image tag
Support contact:   Nirav Patel (@Nirpat3)
```

## Data

```text
Data classification: Internal — chat conversations, session state, auth tokens
Production database: SQLite (better-sqlite3, local session/data files) plus
                     Postgres and Redis reached through platform services
                     (pg, ioredis via shre-sdk); instance details TBD
Backup location:     TBD
Retention policy:    TBD
```

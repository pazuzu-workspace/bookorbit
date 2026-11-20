# SFTP Staging Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (native, chosen by the owner's "then implement"). Steps use checkbox syntax.

**Goal:** Let BookOrbit fetch finished qBittorrent downloads from a remote seedbox over SFTP into a local mirror, import them through the existing path mapping, and clean the mirror afterwards, without ever modifying torrents in the client.

**Architecture:** A decorator `SftpStagingAdapter` wraps `QbittorrentAdapter` (explicit allow-list, `remove` always throws, seed limits stripped). It adds `stage()`, which the existing monitor already calls when a client reports completed with no content path. Everything lives in `server/src/modules/book-request/sftp-staging/`.

**Tech Stack:** NestJS 11, Drizzle, `ssh2-sftp-client`, Vitest.

**Spec:** `docs/superpowers/specs/2026-11-20-sftp-staging-design.md`

## Global Constraints

- No em dashes anywhere. No unnecessary comments. Logs: `[event] [phase] key=value - message` with `sanitizeLogValue()`.
- Config via `registerAs()`; never `process.env` in services (the env var is read only inside the config factory).
- No migration, DTO, or UI change. Upstream files touched (and only these): `download-client-config.service.ts` (`adapterStagesLocally`), `request-fulfillment.service.ts` (`stagesLocally`), `book-request.module.ts`, `server/package.json`, `pnpm-lock.yaml`.
- Key auth only. `hostKey` SHA256 fingerprint required; fail closed.
- Node 24 + pnpm 11: `export PATH=~/.nvm/versions/node/v24.21.0/bin:$PATH`, `npx -y pnpm@11.28.9`.
- Commits follow `docs/COMMIT_GUIDELINES.md`; never a `Co-authored-by` trailer; local commits only, no push of git.

## Review Focus

- Path traversal in `privateKeyFile` and in remote file names (`..`, absolute names).
- Remote symlinks or non-regular files in the release.
- Torrent whose content path equals the mapping root or `sftpRoot`.
- Interrupted fetch (leftover `.part`) then retry.
- Cleanup never deletes `needs_review`/active rows, or a path shared with a live row.

---

### Task 1: Config

**Files:** Create `sftp-staging/sftp-staging.config.ts`, test `sftp-staging.config.test.ts`.

**Interfaces:** Produces `loadSftpConfig(env: Record<string,string|undefined>): SftpConfigResult` where `SftpConfigResult = { state: 'off' } | { state: 'invalid'; error: string } | { state: 'ready'; config: SftpStagingConfig }`; `SftpStagingConfig = { host, port, username, privateKeyPath, hostKey, qbittorrentRoot, sftpRoot, cleanup: { enabled, importedAfterHours, failedAfterDays } }`; `sftpStagingConfig = registerAs('sftpStaging', () => loadSftpConfig(process.env))`; `translateRemotePath(config, reported): string`.

- [ ] Tests: unset env gives `off`; missing `hostKey` gives `invalid`; `privateKeyFile` of `../x` or `a/b` gives `invalid`; defaults (port 22, roots `/`, cleanup 24h/7d/enabled); `translateRemotePath` maps `/home/user/downloads/Book` to `/downloads/Book` and rejects a path outside `qbittorrentRoot`.
- [ ] Implement; run the test; commit.

### Task 2: Session and fetcher

**Files:** Create `sftp-session.ts`, `sftp-fetcher.ts`, tests. Add dependency `ssh2-sftp-client` and `@types/ssh2-sftp-client`.

**Interfaces:** Produces `SftpFetcher.fetchRelease(remotePath: string, localDir: string): Promise<FetchedFile[]>` (`FetchedFile = { relativePath: string; size: number }`), using an injectable `SftpSession` interface (`connect/list/stat/createReadStream/end`) so tests use a fake.

- [ ] Tests (fake session + temp dir): copies nested files with identical layout; skips complete files on re-run; replaces a stale `.part`; refuses symlink and non-regular entries; rejects `..` names; refuses when remote path equals `sftpRoot`; size mismatch after rename fails.
- [ ] Implement with `.part` + rename + size check, sequential files, streaming. Real session built from `ssh2-sftp-client` with `hostVerifier` comparing the SHA256 fingerprint. Run tests; commit.

### Task 3: Marker store

**Files:** Create `sftp-marker.store.ts`, test.

**Interfaces:** `SftpMarkerStore.write(clientId, clientKey, marker)`, `.read(...)`, `.isComplete(clientId, clientKey, localDir): Promise<boolean>` (every listed file present with recorded size), `.delete(clientId, clientKey)`. Stored under `<appData>/sftp-staging/markers/<clientId>/<clientKey>.json`.

- [ ] Tests: complete, missing file, wrong size, missing marker. Implement; commit.

### Task 4: Adapter decorator

**Files:** Create `sftp-staging.adapter.ts`, `sftp-staging.providers.ts`, tests.

**Interfaces:** `SftpStagingAdapter implements DownloadClientAdapter` wrapping `QbittorrentAdapter`: `add` strips `seedRatioGoal`/`seedTimeMinutes`; `status` nulls `contentPath` for completed torrents until `markers.isComplete` for the mapped local dir; `stage` translates the reported path, maps it to local via `PathMappingService.toLocalPath`, fetches, writes the marker, returns `{ contentPath: localPath }`, throws if config is not `ready`; `remove` always throws; `test` also stats `sftpRoot`; `listOwned`/`forget` pass through; no `cancelStaging`.

- [ ] Tests: `remove` throws and never reaches the inner adapter; `add` payload lacks seed limits; status gating; stage happy path; adapter's own property names are exactly the allow-list (guard test).
- [ ] Implement; commit.

### Task 5: Cleanup sweep

**Files:** Create `sftp-cleanup.service.ts`, test.

**Interfaces:** `SftpCleanupService.sweep(now: Date): Promise<{ removed: number; skipped: number }>` plus a `@SystemCron('0 * * * *')` entry. Reads download rows (read-only Drizzle query) for qBittorrent clients with `localPath` set.

- [ ] Tests: imported older than 24h removed with its marker; imported younger kept; failed older than 7d removed; `needs_review`/active kept; path shared with a live row kept; path outside the mirror root refused; missing path counts as success; disabled config does nothing.
- [ ] Implement per spec section 6; commit.

### Task 6: Retry script

**Files:** Create `sftp-retry.service.ts` (the guarded transaction), `server/src/scripts/sftp-retry.ts` (entry), test for the service; Modify `server/package.json` (`sftp:retry`).

**Interfaces:** `retryFailedDownload(db, downloadId): Promise<RetryResult>` refuses unless: download `failed`, client is qBittorrent with SFTP ready, no other live row with the same client key, request in `failed`. Sets download `downloading` (clears `errorMessage`, `failureCode`, `lastProgressAt = now`) and request `downloading` (clears `statusReason`, `failureCode`, `failureMeta`).

- [ ] Tests for each refusal and the success path. Implement; commit.

### Task 7: Wiring and upstream touch points

**Files:** Modify `book-request.module.ts` (providers, replace the `QbittorrentAdapter` entry in the `DOWNLOAD_CLIENT_ADAPTERS` factory with `SftpStagingAdapter`, add `ConfigModule.forFeature(sftpStagingConfig)`), `download-client-config.service.ts` `adapterStagesLocally`, `request-fulfillment.service.ts` `stagesLocally` (read `DOWNLOAD_CLIENT_STAGES_LOCALLY[adapterType]`).

- [ ] When `BOOKORBIT_SFTP_DIR` is unset, the original `QbittorrentAdapter` stays registered (behavior identical to upstream).
- [ ] Run the full `book-request` test suite, typecheck, eslint, prettier; commit.

### Task 8: Image

- [ ] Build `linux/amd64` image (Unraid), tag `registry.internal.casa/bookorbit:<origin version>-local-sftp`, push to that registry.

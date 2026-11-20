# SFTP staging for qBittorrent downloads: design

Status: draft, awaiting approval. Nothing is implemented.

## 1. Intent

BookOrbit starts qBittorrent downloads and reads their status through qBittorrent's web API, but qBittorrent runs on a remote seedbox. When a download finishes, the files exist only on the seedbox. The import then runs a single `stat` on the mapped local path, finds nothing, and fails the request permanently.

This change makes BookOrbit fetch the finished files itself over SFTP, key auth only, into a local directory that the existing path mapping already points at. After the fetch, the existing import runs unchanged.

The owner maintains this as a private fork and pulls upstream regularly. The primary design pressure is therefore a minimal, enumerated set of edits to upstream files, with all new behavior in new files.

## 2. Goals, non-goals, anti-goals

Goals

- A finished qBittorrent download is fetched over SFTP before the import runs, with no new request or download status.
- Reuse the existing client path mapping to decide where fetched files land.
- Run entirely from files mounted into the container plus one environment variable. No database migration, no DTO or schema change, no UI change.
- Every upstream file edit is small, listed in section 8, and easy to re-apply after a merge.

Non-goals

- No UI for configuring SFTP.
- No password auth, no encrypted private keys (no passphrase support), no SSH agent.
- No support for client types other than qBittorrent.
- No multiple SFTP servers. One config applies to every qBittorrent client (the owner runs one server).
- No automatic cleanup of the local mirror directory in v1 (see section 6, open item).
- No change to how imports, verification or the Book Dock work.

Anti-goals (a failure even if it technically works)

- BookOrbit must never modify or remove anything that qBittorrent is seeding, by any code path, now or after future upstream merges. The tracker requires seeding regardless of what BookOrbit does with the file.
- BookOrbit must never change per-torrent seed limits.
- A host key mismatch must never fall back to trusting the server.

## 3. Constraints

- Node >= 24, pnpm 11 (pnpm 9 and Node 22 are on the default shell path and will not run the project).
- Project conventions apply (`CLAUDE.md`): NestJS constructor injection, typed config via `registerAs()` and never `process.env` in services, `[event] [phase] key=value - message` logging with `sanitizeLogValue()` for quoted values, no unnecessary comments, no em dashes anywhere, Vitest tests with `.test.ts`, bounded memory and concurrency for anything touching large libraries.
- Large files must be streamed to disk, never buffered whole in memory.
- New dependency: `ssh2-sftp-client` (and its types). This changes `server/package.json` and `pnpm-lock.yaml`.

## 4. Approaches considered

Where configuration lives

1. Side table plus a migration. Rejected: Drizzle's shared migration journal and snapshots conflict on every upstream migration, and upstream has already had to repair a snapshot.
2. Reuse the unused `download_clients.settings` jsonb with a self-contained module, its own endpoints and a UI section. Viable, but needs a DTO or endpoint to write the column and a UI mount, all in files upstream edits.
3. **Chosen:** a mounted directory named by an environment variable, holding `sftp.json` and the private key. No database, API or UI change. Cost: no UI; edits require a restart.

How the fetch is gated before the import

- A. **Chosen:** reuse the monitor's existing staging path. A wrapper around the qBittorrent adapter reports `contentPath: null` until the fetch is complete, so the download row stays `downloading` and the monitor queues a stage job (two concurrent, three attempts, 30 second backoff, then `failDownload`). No new status.
- B. Fetch inside the import, before the `stat`. One upstream hook, but it occupies the single import slot, shows no progress, and needs its own retry logic.
- C. A private queue in the new module. Most code to maintain.

A was initially estimated at about five upstream edits. After tracing every reader of the staging flag, and keeping SFTP clients on path mappings (so `stagesLocally` stays false), it needs two one-line edits plus module wiring.

## 5. Design

### 5.1 Configuration

Environment variable `BOOKORBIT_SFTP_DIR` names an absolute directory. If it is unset, the feature is entirely off and behavior is identical to upstream. If it is set but invalid, the server logs a clear error at startup and treats the feature as unavailable; qBittorrent clients then fail their fetch step with that error rather than silently importing nothing.

Contents of the directory:

- `sftp.json`
- the private key file, referenced by name

```json
{
  "host": "seedbox.example.com",
  "port": 22,
  "username": "user",
  "privateKeyFile": "id_ed25519",
  "hostKey": "SHA256:abc...",
  "qbittorrentRoot": "/home/user",
  "sftpRoot": "/",
  "cleanup": { "enabled": true, "importedAfterHours": 24, "failedAfterDays": 7 }
}
```

Rules

- `privateKeyFile` is a file name inside the directory. Path separators and `..` are rejected.
- `hostKey` is required (SHA256 fingerprint of the server host key). A mismatch aborts the connection.
- `qbittorrentRoot` is the prefix as qBittorrent reports it; `sftpRoot` is what the SFTP user sees for that same location (the SFTP user is chrooted, the downloads directory is a direct child of its home). A reported path `/home/user/downloads/Book` becomes `/downloads/Book`. If both are the same, they may be omitted.
- Config is read once at startup through a `registerAs()` namespace owned by the new module, so the app's three existing configs are untouched.
- The key file is read when a connection is opened, not cached in the config object. A world- or group-readable key file produces a warning, not a failure.

### 5.2 Layout and isolation

All new code lives in one new directory: `server/src/modules/book-request/sftp-staging/`.

- `sftp-staging.config.ts`: `registerAs` namespace, parsing and validation of `sftp.json` (class-validator or an explicit parser, builder's choice), path-translation helper.
- `sftp-session.ts`: thin boundary over `ssh2-sftp-client` (connect with key, host key verification, list, stat, stream a file to a path). Everything above it depends on a small interface, so tests inject a fake.
- `sftp-fetcher.ts`: the release fetch algorithm (5.5) and the completion marker (5.6).
- `sftp-staging.adapter.ts`: the qBittorrent wrapper (5.3).
- `sftp-staging.providers.ts`: exports the providers and one helper used by the module factory.
- Tests next to each file.

### 5.3 The wrapper (adapter decorator)

`SftpStagingAdapter` implements `DownloadClientAdapter` explicitly and delegates to the real `QbittorrentAdapter`. It is an allow-list written as a class, not a Proxy, so that if upstream adds a required method to the interface the build fails and forces a decision, instead of silently inheriting behavior.

| Member                        | Behavior                                                                                                                                                                                    |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `type` and descriptive fields | pass through                                                                                                                                                                                |
| `add`                         | pass through, **after removing `seedRatioGoal` and `seedTimeMinutes`** from the payload so qBittorrent never receives `ratioLimit` or `seedingTimeLimit` (see 5.8)                          |
| `status`                      | pass through, then gate `contentPath` (5.4)                                                                                                                                                 |
| `test`                        | run the inner test; if it succeeds, also open an SFTP session and stat `sftpRoot`; report either failure                                                                                    |
| `listOwned`                   | pass through (read-only)                                                                                                                                                                    |
| `forget`                      | pass through, and drop any cached SFTP session                                                                                                                                              |
| `stage`                       | new: fetch the release (5.5). Throws for any client for which SFTP is unavailable, so a torrent with no reported path fails after the existing three attempts and does not re-queue forever |
| `remove`                      | **always throws** with a fixed message ("BookOrbit is configured never to modify torrents in the download client")                                                                          |
| `cancelStaging`               | not defined (callers use optional chaining)                                                                                                                                                 |

The wrapper is registered in place of the plain qBittorrent adapter in the `DOWNLOAD_CLIENT_ADAPTERS` factory. It applies to every qBittorrent client.

### 5.4 Data flow

1. Approver or automation grabs a release. `add` reaches qBittorrent without seed limits.
2. The monitor polls `status()` every five seconds. While the torrent downloads, status passes through.
3. When qBittorrent reports `completed` with a non-null path, the wrapper checks the completion marker (5.6). If absent or stale, it returns `contentPath: null`.
4. The monitor sees `stageCapable && completed && contentPath === null` (`download-monitor.service.ts`), keeps the row `downloading` and enqueues a stage job.
5. `stage(clientKey, config)` resolves the remote path by calling the inner `status` for that key, translates it to the SFTP path, maps the remote path to a local directory with `PathMappingService.toLocalPath`, and fetches (5.5). On success it writes the marker.
6. The next poll finds the marker valid and returns qBittorrent's original `contentPath` unchanged. The row becomes `completed`, the import is enqueued, and the existing code maps that path with the client's path mappings to the same local directory and imports it.

The path mapping the owner configures on the client therefore maps the qBittorrent-reported prefix (for example `/home/user/downloads`) to the local mirror directory (for example `/data/seedbox-mirror`). The mirror directory should be on the same filesystem as the Book Dock so the existing hardlink path works.

### 5.5 Fetch algorithm

- Connect with key auth only; verify the host key fingerprint in the `hostVerifier` callback; fail closed.
- `stat` the remote path. A single file is fetched as one file; a directory is walked recursively.
- Refuse symlinks and non-regular files. Reject any remote entry name containing `..` or path separators after normalization, and assert every destination is within the mapped local root with the existing `PathMappingService.assertWithinRoot`.
- Each file streams to `<name>.part` in the destination directory, its size is compared to the remote size, and it is renamed into place. A file already present with the right size is skipped, so a retry resumes rather than restarts.
- The local layout under the mapped root is identical to the remote layout under `sftpRoot`. For a single-file torrent, `content_path` is the file itself, so only that file is fetched into the (possibly shared) downloads directory; for a multi-file torrent it is the release directory.
- Refuse to fetch when the translated remote path equals `sftpRoot` or the mapping root itself. That is what a missing `content_path` falling back to `save_path` would produce, and it would copy the whole downloads folder.
- Files are fetched sequentially within a release; concurrency across releases is bounded by the monitor's stage queue (two). No file is buffered whole in memory.
- Stale `.part` files from an interrupted attempt are overwritten.
- Every step logs per the project format, for example `[sftp.stage] [start] clientId=3 clientKey=ab12 files=14 - fetching release` and a matching `[end]` with `durationMs` and `bytes`, or `[fail]` with `errorClass` and `error`.

### 5.6 Completion marker

A marker file per (client id, client key) records the translated remote path, each file's relative path and size, and the completion time. It is stored under `<appData>/sftp-staging/markers/`, outside the mirror directory, so the release directory the importer scans contains nothing BookOrbit added. `status()` treats a release as fetched only if the marker exists and every listed file is present locally with the recorded size. Missing files cause the marker to be ignored, so a manually cleaned mirror re-fetches while the download is still active. Markers are deleted only by the cleanup sweep (section 6), together with the mirror entry they describe. A re-added torrent with the same infohash has identical content, so a marker that still validates is correct to reuse.

Polling cost: the marker is only checked for torrents qBittorrent reports as completed. Once the marker validates, the row becomes `completed`, leaves the monitor's active set, and is not polled again, so the per-file size check runs on essentially one poll per download. While a fetch is pending, each poll costs one failed marker lookup.

### 5.7 Failure behavior

A thrown `stage` is retried by the monitor three times with a 30 second backoff, after which the download is failed with "The download could not be fetched from the cloud for import: <message>". That wording is upstream's and is not changed. Known consequence, accepted: a failed download can trigger upstream's auto-retry to grab another release if `autoRetryEnabled` is on, even though the first torrent is still seeding on the seedbox. The owner may want that setting off.

Known limitation, accepted: the stall watchdog fails `queued` and `downloading` rows 12 hours after `lastProgressAt` last moved (`request-watchdog.service.ts`). The monitor stamps that only when downloaded bytes grow or a job waits for a staging slot, and a running fetch is deliberately excluded. The torrent's bytes stopped growing when it finished, so the 12 hours effectively run from torrent completion; a fetch (including time spent queued behind others) that exceeds that is failed even if healthy. Surfacing fetch progress would need another upstream edit, so v1 does not. Realistic book and audiobook sizes are far below this limit.

`stage` returns `{ contentPath: <mapped local path> }`; the monitor ignores the return value. It is only ever called after qBittorrent reports a completed state, so a partially downloaded torrent is never fetched.

If no client path mapping covers the reported path, `PathMappingService.toLocalPath` throws "No path mapping covers ...", which surfaces as the stage failure. The fetch destination and the importer's lookup use the same function, so they cannot disagree; no extra validation is added.

### 5.8 Seeding safety invariants

1. The only qBittorrent endpoint that deletes is `/api/v2/torrents/delete`, reached only via `remove()`. The wrapper makes `remove()` throw for every caller (request cancel, request delete, orphan removal, usenet cleanup).
2. `add` carries `ratioLimit` and `seedingTimeLimit` today. The wrapper strips them, so qBittorrent applies its own global rules and BookOrbit never sets a limit.
3. The wrapper exposes no pause, stop, resume, recheck, set-category or tag operation, and a test asserts that the wrapper class has no method outside the allow-list.
4. Optional defense outside the code: a reverse proxy in front of qBittorrent that denies delete, pause and stop endpoints.
5. Accepted side effects: cancelling a request with an unfinished download leaves that torrent running in qBittorrent; the orphan-removal admin action errors.

### 5.9 Readers of the "stages locally" flag

`DOWNLOAD_CLIENT_STAGES_LOCALLY.qbittorrent` is `false` in `packages/types/src/download-client.ts` and stays so. After the two one-line edits, the flag-driven code behaves as follows for a qBittorrent client that also has a `stage` method:

| Reader                                                                           | Result                                                                                                                                    |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `request-import.service.ts:204`                                                  | not "stages locally", so the import resolves the path through the client's path mappings (required for this design)                       |
| `download-client-config.service.ts:300` and `request-fulfillment.service.ts:820` | path mappings stay mandatory                                                                                                              |
| `download-removal.service.ts:167` (`keepsSeed`)                                  | unchanged: finished torrents are left in the client                                                                                       |
| `download-removal.service.ts:208` (`detach`)                                     | takes the normal branch and calls `remove`, which the wrapper refuses                                                                     |
| `download-removal.service.ts:144` (`cleanupStagedClientDownload`)                | now sees a `stage` method and removes the BookOrbit staging directory for that client key, which does not exist for qBittorrent; harmless |
| `DownloadClientsPanel.vue`                                                       | reads the shared map by adapter type, so it keeps asking for path mappings                                                                |

### 5.10 Deployment example

```yaml
services:
  bookorbit:
    environment:
      BOOKORBIT_SFTP_DIR: /config/sftp
    volumes:
      - ./sftp:/config/sftp:ro
      - /srv/seedbox-mirror:/data/seedbox-mirror
```

On the qBittorrent client row: path mapping remote `/home/user/downloads` to local `/data/seedbox-mirror`.

### 5.11 Testing

- Config: valid, missing key file, path traversal in `privateKeyFile`, missing `hostKey`, feature off when the variable is unset.
- Path translation: root swap, trailing slashes, a path outside the root.
- Fetcher against a fake session: single file, nested directory, resume after a partial file, size mismatch, symlink refused, hostile names.
- Wrapper: `add` strips seed goals and still passes everything else; `remove` throws; status gating returns null until the marker is valid and passes through afterwards; a reflection test fails if the class gains a method outside the allow-list.
- Monitor wiring: with the wrapper installed, a completed torrent with a null path enqueues a stage job (extend or mirror an existing monitor test).
- An optional integration test against an in-process `ssh2` server is the builder's call.

## 6. Mirror cleanup (in v1)

The module owns a scheduled sweep that deletes mirror entries for settled downloads, since the remote copy is the one that seeds and can always be fetched again.

Rules

- Candidates are download rows of SFTP-enabled qBittorrent clients with a non-null `localPath` under the mapped mirror root.
- `imported`: eligible once `importedAt` is older than `cleanup.importedAfterHours` (default 24).
- `failed`: eligible once `updatedAt` is older than `cleanup.failedAfterDays` (default 7). A failed row is not written again, so `updatedAt` is its failure time. The week gives the owner time to retry or inspect.
- Any other status (`downloading`, `completed`, `importing`, `needs_review`) is never touched. `needs_review` is excluded because "force file" and "select book" read the files later.
- Skip an entry if another non-settled download row references the same `localPath`, so a re-grab of the same release is never deleted underneath itself.
- Deletion removes the release file or directory under the mirror root and its marker. It refuses any path not inside the mirror root (`assertWithinRoot`), never follows symlinks, and never touches the remote. A hardlinked Book Dock file survives because only one link is dropped.
- Bounded batches per run, idempotent (missing path is success), project log format with counters, an `[sftp.cleanup]` start/end/fail trail.
- Rows are read through the module's own repository query on the downloads table (read-only), no upstream edit. A failed delete is logged and retried next run.
- Setting both values to 0 or omitting `cleanup` is not allowed to mean "delete immediately"; omit uses the defaults and `enabled: false` is the off switch.

### 6.1 Retry script

A CLI script in the new module, exposed as `pnpm sftp:retry -- <downloadId>`, puts a failed download back into the state where the fetch runs again. It runs in one transaction and refuses unless all of these hold:

- the download is `failed` and belongs to a client with SFTP staging enabled
- no other live download row shares its client key
- the parent request is in a state that can return to `downloading`

It then sets the download to `downloading`, clears `errorMessage` and `failureCode`, sets `lastProgressAt` to now (so the stall watchdog does not fail it again), sets the request back to `downloading`, and prints what it changed. The monitor picks the row up on its next tick. The exact request transitions are confirmed against `failDownload` when the plan is written. The only upstream edit is one script line in `server/package.json`.

## 7. Left to the builder

- Exact validation library for `sftp.json`.
- Session reuse and idle timeout inside `sftp-session.ts`.
- Marker file format and atomic write details.
- Fetch progress is not surfaced in v1 (see the watchdog limitation in 5.7).

## 8. Upstream touch points

Edits to existing files, kept to the minimum:

| File                                                                                                                         | Change                                                                                                                        |
| ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `server/src/modules/book-request/download-clients/download-client-config.service.ts` (`adapterStagesLocally`, near line 308) | read `DOWNLOAD_CLIENT_STAGES_LOCALLY[adapterType]` instead of `typeof adapter.stage === 'function'`                           |
| `server/src/modules/book-request/fulfillment/request-fulfillment.service.ts` (`stagesLocally`, near line 827)                | same one-line change                                                                                                          |
| `server/src/modules/book-request/book-request.module.ts`                                                                     | register the new providers; in the `DOWNLOAD_CLIENT_ADAPTERS` factory, replace the plain qBittorrent adapter with the wrapper |
| `server/package.json`, `pnpm-lock.yaml`                                                                                      | add `ssh2-sftp-client` and its types; resolve lockfile merges by re-running `pnpm install`                                    |

Everything else is new files. On each upstream merge, the owner should: grep for new `typeof .*\.stage` checks, expect and fix compile errors if `DownloadClientAdapter` or `GrabPayload` gains members, and confirm no new qBittorrent endpoint was added to the adapter.

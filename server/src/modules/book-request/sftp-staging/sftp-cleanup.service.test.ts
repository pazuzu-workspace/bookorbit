/* eslint-disable @typescript-eslint/require-await -- async test doubles satisfy promise-returning interfaces */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';

import type { CleanupCandidate, SftpDownloadReader } from './sftp-download.reader';
import { SftpCleanupService } from './sftp-cleanup.service';
import { SftpMarkerStore } from './sftp-marker.store';
import type { SftpConfigResult } from './sftp-staging.config';

function setup(opts: { enabled?: boolean; unsettled?: boolean; roots?: (mirror: string) => string[]; markerPath?: (mirror: string) => string } = {}) {
  const mirror = mkdtempSync(join(tmpdir(), 'cleanup-mirror-'));
  const appData = mkdtempSync(join(tmpdir(), 'cleanup-app-'));
  const release = join(mirror, 'Book');
  mkdirSync(release);
  writeFileSync(join(release, 'a.epub'), 'abc');
  const markers = new SftpMarkerStore({ getOrThrow: () => appData } as unknown as ConfigService);
  const candidate: CleanupCandidate = { id: 1, downloadClientId: 1, clientKey: 'abc123', contentPath: null };
  const reader: SftpDownloadReader = {
    settled: vi.fn(async () => [candidate]),
    hasOtherUnsettledRow: vi.fn(async () => opts.unsettled ?? false),
    mirrorRoots: vi.fn(async () => (opts.roots ? opts.roots(mirror) : [mirror])),
  };
  const settings: SftpConfigResult = {
    state: 'ready',
    config: {
      host: 'h',
      port: 22,
      username: 'u',
      privateKeyPath: '/k',
      hostKey: 'SHA256:x',
      qbittorrentRoot: '/',
      sftpRoot: '/',
      cleanup: { enabled: opts.enabled ?? true, importedAfterHours: 24, failedAfterDays: 7 },
    },
  };
  const service = new SftpCleanupService(reader, markers, {} as never, { get: () => settings } as unknown as ConfigService);
  return { service, reader, markers, release, mirror, markerPath: opts.markerPath?.(mirror) ?? release };
}

async function withMarker(env: ReturnType<typeof setup>) {
  await env.markers.write(1, 'abc123', { remotePath: '/r', localPath: env.markerPath, complete: true, fetchedAt: 'now', files: [] });
}

describe('SftpCleanupService', () => {
  it('removes the mirror entry and its marker for a settled download', async () => {
    const env = setup();
    await withMarker(env);
    expect(await env.service.sweep(new Date())).toEqual({ removed: 1, skipped: 0 });
    expect(existsSync(env.release)).toBe(false);
    expect(await env.markers.read(1, 'abc123')).toBeNull();
  });

  it('passes the configured cutoffs to the reader', async () => {
    const env = setup();
    const now = new Date('2026-01-10T00:00:00Z');
    await env.service.sweep(now);
    expect(env.reader.settled).toHaveBeenCalledWith(new Date('2026-01-09T00:00:00Z'), new Date('2026-01-03T00:00:00Z'), 100);
  });

  it('keeps an entry another live row still uses', async () => {
    const env = setup({ unsettled: true });
    await withMarker(env);
    expect(await env.service.sweep(new Date())).toEqual({ removed: 0, skipped: 1 });
    expect(existsSync(env.release)).toBe(true);
  });

  it('refuses a path outside or equal to the mirror root', async () => {
    const outside = setup({ markerPath: () => tmpdir() });
    await withMarker(outside);
    expect((await outside.service.sweep(new Date())).removed).toBe(0);

    const equal = setup({ markerPath: (mirror) => mirror });
    await withMarker(equal);
    expect((await equal.service.sweep(new Date())).removed).toBe(0);
    expect(existsSync(equal.release)).toBe(true);
  });

  it('does nothing when disabled', async () => {
    const env = setup({ enabled: false });
    await withMarker(env);
    expect(await env.service.sweep(new Date())).toEqual({ removed: 0, skipped: 0 });
    expect(env.reader.settled).not.toHaveBeenCalled();
  });

  it('counts a missing path as removed', async () => {
    const env = setup();
    await withMarker(env);
    await env.service.sweep(new Date());
    await withMarker(env);
    expect((await env.service.sweep(new Date())).removed).toBe(1);
  });
});

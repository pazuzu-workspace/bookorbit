/* eslint-disable @typescript-eslint/require-await -- async test doubles satisfy promise-returning interfaces */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { DownloadClientAdapter, DownloadStatus, ResolvedClientConfig } from '../download-clients/download-client-adapter';
import type { SftpMarkerStore } from './sftp-marker.store';
import type { SftpSession } from './sftp-session';
import { SEEDING_IS_NOT_BOOKORBITS_MESSAGE, SftpStagingAdapter } from './sftp-staging.adapter';
import type { SftpConfigResult } from './sftp-staging.config';

const config = { id: 7 } as ResolvedClientConfig;
const ready: SftpConfigResult = {
  state: 'ready',
  config: {
    host: 'h',
    port: 22,
    username: 'u',
    privateKeyPath: '/k',
    hostKey: 'SHA256:x',
    qbittorrentRoot: '/home/user',
    sftpRoot: '/',
    cleanup: { enabled: true, importedAfterHours: 24, failedAfterDays: 7 },
  },
};

function build(settings: SftpConfigResult = ready, status: Partial<DownloadStatus> = {}) {
  const mirror = mkdtempSync(join(tmpdir(), 'adapter-mirror-'));
  const inner = {
    type: 'qbittorrent',
    label: 'qBittorrent',
    delivers: 'torrent',
    add: vi.fn().mockResolvedValue({ clientKey: 'abc' }),
    status: vi.fn().mockResolvedValue([
      {
        clientKey: 'abc',
        state: 'completed',
        progressPercent: 100,
        downloadedBytes: 3,
        totalBytes: 3,
        contentPath: '/home/user/downloads/Book',
        ...status,
      },
    ]),
    listOwned: vi.fn(),
    remove: vi.fn(),
    test: vi.fn().mockResolvedValue({ success: true, version: 'v5' }),
    forget: vi.fn(),
  } as unknown as DownloadClientAdapter;
  let complete = false;
  const markers = {
    isComplete: vi.fn(async () => complete),
    write: vi.fn(async (_id: number, _key: string, marker: { complete: boolean }) => {
      complete = marker.complete;
    }),
  } as unknown as SftpMarkerStore;
  const paths = { toLocalPath: vi.fn(async () => ({ localPath: join(mirror, 'Book'), containmentRoot: mirror })) };
  const session: SftpSession = {
    list: vi.fn(async (dir: string) =>
      dir === '/downloads' ? [{ name: 'Book', type: 'dir' as const, size: 0 }] : [{ name: 'a.epub', type: 'file' as const, size: 3 }],
    ),
    download: vi.fn(async (_remote: string, local: string) => writeFileSync(local, 'abc')),
    end: vi.fn(async () => undefined),
  };
  const adapter = new SftpStagingAdapter(inner, markers, paths as never, settings, async () => session);
  return { adapter, inner, markers, session, mirror };
}

describe('SftpStagingAdapter', () => {
  it('never reaches the client when asked to remove', async () => {
    const { adapter, inner } = build();
    await expect(adapter.remove()).rejects.toThrow(SEEDING_IS_NOT_BOOKORBITS_MESSAGE);
    expect(inner.remove).not.toHaveBeenCalled();
  });

  it('strips seed limits from add', async () => {
    const { adapter, inner } = build();
    await adapter.add({ clientKey: 'abc', magnet: 'm', seedRatioGoal: 2, seedTimeMinutes: 60 }, config);
    expect(inner.add).toHaveBeenCalledWith({ clientKey: 'abc', magnet: 'm' }, config);
  });

  it('exposes exactly the allow-listed members', () => {
    const { adapter } = build();
    const own = new Set(Object.getOwnPropertyNames(adapter).concat(Object.getOwnPropertyNames(Object.getPrototypeOf(adapter))));
    const allowed = [
      'constructor',
      'type',
      'label',
      'delivers',
      'add',
      'status',
      'listOwned',
      'remove',
      'test',
      'forget',
      'stage',
      'isFetched',
      'unavailableReason',
      'logger',
      'inner',
      'markers',
      'paths',
      'settings',
      'openSession',
    ];
    expect([...own].filter((name) => !allowed.includes(name))).toEqual([]);
    expect((adapter as unknown as Record<string, unknown>).cancelStaging).toBeUndefined();
  });

  it('withholds contentPath until the marker validates', async () => {
    const { adapter, markers } = build();
    expect((await adapter.status(['abc'], config))[0].contentPath).toBeNull();
    (markers.isComplete as ReturnType<typeof vi.fn>).mockResolvedValue(true);
    expect((await adapter.status(['abc'], config))[0].contentPath).toBe('/home/user/downloads/Book');
  });

  it('fetches, writes the marker and returns the mapped local path', async () => {
    const { adapter, markers, mirror, session } = build();
    const result = await adapter.stage('abc', config);
    expect(result).toEqual({ contentPath: join(mirror, 'Book') });
    expect(session.download).toHaveBeenCalledTimes(1);
    expect(markers.write).toHaveBeenCalledTimes(2);
    expect(markers.write).toHaveBeenLastCalledWith(7, 'abc', expect.objectContaining({ complete: true }));
    expect(session.end).toHaveBeenCalled();
  });

  it('fails stage when SFTP is not configured', async () => {
    const { adapter } = build({ state: 'invalid', error: 'host is required' });
    await expect(adapter.stage('abc', config)).rejects.toThrow(/misconfigured/);
  });

  it('skips the fetch when the marker already validates', async () => {
    const { adapter, markers, session } = build();
    (markers.isComplete as ReturnType<typeof vi.fn>).mockResolvedValue(true);
    mkdirSync(join(tmpdir(), 'noop'), { recursive: true });
    await adapter.stage('abc', config);
    expect(session.download).not.toHaveBeenCalled();
  });
});

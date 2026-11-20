/* eslint-disable @typescript-eslint/require-await -- async test doubles satisfy promise-returning interfaces */
import { describe, expect, it, vi } from 'vitest';

import { retryFailedDownload, type SqlClient } from './sftp-retry.service';

type Row = Record<string, unknown>;

function fakeClient(opts: { download?: Row | null; live?: Row[]; request?: Row | null }) {
  const statements: string[] = [];
  const client: SqlClient = {
    query: vi.fn(async (text: string) => {
      statements.push(text.trim().split(/\s+/).slice(0, 2).join(' '));
      if (text.includes('FROM book_request_downloads d')) return { rows: opts.download === null ? [] : [opts.download ?? failedDownload] };
      if (text.includes('id <> $3')) return { rows: opts.live ?? [] };
      if (text.includes('FROM book_requests')) return { rows: opts.request === null ? [] : [opts.request ?? { status: 'failed' }] };
      return { rows: [] };
    }),
  };
  return { client, statements };
}

const failedDownload = { status: 'failed', request_id: 5, client_key: 'abc', download_client_id: 1, adapter_type: 'qbittorrent' };

describe('retryFailedDownload', () => {
  it('resets the download and its request and commits', async () => {
    const { client, statements } = fakeClient({});
    expect(await retryFailedDownload(client, 9)).toEqual({ ok: true, requestId: 5 });
    expect(statements.filter((s) => s.startsWith('UPDATE'))).toHaveLength(2);
    expect(statements.at(-1)).toBe('COMMIT');
  });

  it.each([
    ['a missing download', { download: null }, /does not exist/],
    ['a download that is not failed', { download: { ...failedDownload, status: 'imported' } }, /not failed/],
    ['a non-qBittorrent client', { download: { ...failedDownload, adapter_type: 'torbox' } }, /qBittorrent/],
    ['a torrent already live under another row', { live: [{ id: 12 }] }, /already live/],
    ['a request that is no longer failed', { request: { status: 'cancelled' } }, /not failed/],
  ])('refuses %s and rolls back', async (_name, opts, message) => {
    const { client, statements } = fakeClient(opts as never);
    const result = await retryFailedDownload(client, 9);
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toMatch(message);
    expect(statements.some((s) => s.startsWith('UPDATE'))).toBe(false);
    expect(statements.at(-1)).toBe('ROLLBACK');
  });
});

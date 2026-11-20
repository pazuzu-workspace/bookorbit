import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConfigService } from '@nestjs/config';
import { describe, expect, it } from 'vitest';

import { SftpMarkerStore } from './sftp-marker.store';

function makeStore(): { store: SftpMarkerStore; mirror: string } {
  const appData = mkdtempSync(join(tmpdir(), 'marker-app-'));
  const mirror = mkdtempSync(join(tmpdir(), 'marker-mirror-'));
  const store = new SftpMarkerStore({ getOrThrow: () => appData } as unknown as ConfigService);
  return { store, mirror };
}

const marker = (files: Array<{ relativePath: string; size: number }>, complete = true) => ({
  remotePath: '/downloads/Book',
  localPath: '/mirror/Book',
  complete,
  fetchedAt: 'now',
  files,
});

describe('SftpMarkerStore', () => {
  it('is complete when every listed file matches its size', async () => {
    const { store, mirror } = makeStore();
    mkdirSync(join(mirror, 'sub'));
    writeFileSync(join(mirror, 'a'), 'abc');
    writeFileSync(join(mirror, 'sub/b'), 'hi');
    await store.write(
      1,
      'abc123',
      marker([
        { relativePath: 'a', size: 3 },
        { relativePath: 'sub/b', size: 2 },
      ]),
    );
    expect(await store.isComplete(1, 'abc123', mirror)).toBe(true);
  });

  it('is incomplete for a missing file, a wrong size or no marker', async () => {
    const { store, mirror } = makeStore();
    expect(await store.isComplete(1, 'abc123', mirror)).toBe(false);
    await store.write(1, 'abc123', marker([{ relativePath: 'a', size: 3 }]));
    expect(await store.isComplete(1, 'abc123', mirror)).toBe(false);
    writeFileSync(join(mirror, 'a'), 'ab');
    expect(await store.isComplete(1, 'abc123', mirror)).toBe(false);
  });

  it('treats a single-file release (empty relative path) as the target itself', async () => {
    const { store, mirror } = makeStore();
    const target = join(mirror, 'one.epub');
    writeFileSync(target, 'abc');
    await store.write(1, 'abc123', marker([{ relativePath: '', size: 3 }]));
    expect(await store.isComplete(1, 'abc123', target)).toBe(true);
    rmSync(target);
    expect(await store.isComplete(1, 'abc123', target)).toBe(false);
  });

  it('is incomplete while the marker is still marked in progress', async () => {
    const { store, mirror } = makeStore();
    await store.write(1, 'abc123', marker([], false));
    expect(await store.isComplete(1, 'abc123', mirror)).toBe(false);
  });

  it('deletes a marker and refuses unsafe keys', async () => {
    const { store } = makeStore();
    await store.write(1, 'abc123', marker([]));
    await store.delete(1, 'abc123');
    expect(await store.read(1, 'abc123')).toBeNull();
    await expect(store.write(1, '../x', marker([]))).rejects.toThrow();
  });
});

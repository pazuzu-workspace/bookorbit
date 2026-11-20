/* eslint-disable @typescript-eslint/require-await -- async test doubles satisfy promise-returning interfaces */
import { mkdtempSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { SftpFetcher } from './sftp-fetcher';
import type { RemoteEntry, SftpSession } from './sftp-session';

type Tree = Record<string, RemoteEntry[]>;

function fakeSession(tree: Tree, contents: Record<string, string>): SftpSession & { downloads: string[] } {
  const downloads: string[] = [];
  return {
    downloads,
    list: async (dir) => tree[dir] ?? [],
    download: async (remote, local) => {
      downloads.push(remote);
      writeFileSync(local, contents[remote] ?? '');
    },
    end: async () => undefined,
  };
}

const file = (name: string, size: number): RemoteEntry => ({ name, type: 'file', size });
const dir = (name: string): RemoteEntry => ({ name, type: 'dir', size: 0 });

describe('SftpFetcher', () => {
  const fetcher = new SftpFetcher('/');

  it('copies a nested release with an identical layout', async () => {
    const target = join(mkdtempSync(join(tmpdir(), 'fetch-')), 'Book');
    const session = fakeSession(
      { '/downloads': [dir('Book')], '/downloads/Book': [file('a.epub', 3), dir('sub')], '/downloads/Book/sub': [file('b.txt', 2)] },
      { '/downloads/Book/a.epub': 'abc', '/downloads/Book/sub/b.txt': 'hi' },
    );
    const files = await fetcher.fetchRelease(session, '/downloads/Book', target);
    expect(files).toEqual([
      { relativePath: 'a.epub', size: 3 },
      { relativePath: 'sub/b.txt', size: 2 },
    ]);
    expect(readFileSync(join(target, 'sub/b.txt'), 'utf8')).toBe('hi');
  });

  it('fetches a single-file release to the target path', async () => {
    const target = join(mkdtempSync(join(tmpdir(), 'fetch-')), 'one.epub');
    const session = fakeSession({ '/downloads': [file('one.epub', 3)] }, { '/downloads/one.epub': 'abc' });
    await fetcher.fetchRelease(session, '/downloads/one.epub', target);
    expect(readFileSync(target, 'utf8')).toBe('abc');
  });

  it('skips files that are already complete and replaces a stale .part', async () => {
    const target = join(mkdtempSync(join(tmpdir(), 'fetch-')), 'Book');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'a.epub'), 'abc');
    writeFileSync(join(target, 'b.epub.part'), 'stale');
    const session = fakeSession(
      { '/downloads': [dir('Book')], '/downloads/Book': [file('a.epub', 3), file('b.epub', 2)] },
      { '/downloads/Book/b.epub': 'xy' },
    );
    await fetcher.fetchRelease(session, '/downloads/Book', target);
    expect(session.downloads).toEqual(['/downloads/Book/b.epub']);
    expect(existsSync(join(target, 'b.epub.part'))).toBe(false);
    expect(readFileSync(join(target, 'b.epub'), 'utf8')).toBe('xy');
  });

  it('refuses symlinks and other non-regular entries', async () => {
    const target = join(mkdtempSync(join(tmpdir(), 'fetch-')), 'Book');
    const session = fakeSession({ '/downloads': [dir('Book')], '/downloads/Book': [{ name: 'evil', type: 'link', size: 1 }] }, {});
    await expect(fetcher.fetchRelease(session, '/downloads/Book', target)).rejects.toThrow(/unsupported/);
  });

  it.each(['..', 'a/b'])('rejects the unsafe remote name %s', async (name) => {
    const target = join(mkdtempSync(join(tmpdir(), 'fetch-')), 'Book');
    const session = fakeSession({ '/downloads': [dir('Book')], '/downloads/Book': [file(name, 1)] }, {});
    await expect(fetcher.fetchRelease(session, '/downloads/Book', target)).rejects.toThrow(/unsafe/);
  });

  it('refuses to fetch the sftp root', async () => {
    const target = mkdtempSync(join(tmpdir(), 'fetch-'));
    await expect(fetcher.fetchRelease(fakeSession({}, {}), '/', target)).rejects.toThrow(/root/);
    await expect(new SftpFetcher('/data').fetchRelease(fakeSession({}, {}), '/data', target)).rejects.toThrow(/root/);
  });

  it('fails when the fetched size does not match the remote size', async () => {
    const target = join(mkdtempSync(join(tmpdir(), 'fetch-')), 'one.epub');
    const session = fakeSession({ '/downloads': [file('one.epub', 5)] }, { '/downloads/one.epub': 'abc' });
    await expect(fetcher.fetchRelease(session, '/downloads/one.epub', target)).rejects.toThrow(/size/);
    expect(existsSync(`${target}.part`)).toBe(false);
  });
});

describe('matchesHostKey', () => {
  it('compares a hex sha256 digest to a SHA256 base64 fingerprint', async () => {
    const { matchesHostKey } = await import('./sftp-session');
    const hex = 'ab'.repeat(32);
    const fingerprint = `SHA256:${Buffer.from(hex, 'hex').toString('base64').replace(/=+$/, '')}`;
    expect(matchesHostKey(hex, fingerprint)).toBe(true);
    expect(matchesHostKey(hex, 'SHA256:other')).toBe(false);
  });
});

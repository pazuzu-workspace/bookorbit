import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { loadSftpConfig, translateRemotePath } from './sftp-staging.config';

function setup(json: Record<string, unknown>): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), 'sftp-cfg-'));
  writeFileSync(join(dir, 'sftp.json'), JSON.stringify(json));
  return { BOOKORBIT_SFTP_DIR: dir };
}

const valid = { host: 'h', username: 'u', privateKeyFile: 'id_ed25519', hostKey: 'SHA256:abc' };

describe('loadSftpConfig', () => {
  it('is off when the env var is unset', () => {
    expect(loadSftpConfig({})).toEqual({ state: 'off' });
  });

  it('is invalid without a hostKey', () => {
    expect(loadSftpConfig(setup({ ...valid, hostKey: undefined })).state).toBe('invalid');
  });

  it.each(['../x', 'a/b', 'a\\b'])('rejects privateKeyFile %s', (privateKeyFile) => {
    expect(loadSftpConfig(setup({ ...valid, privateKeyFile })).state).toBe('invalid');
  });

  it('applies defaults', () => {
    const result = loadSftpConfig(setup(valid));
    expect(result.state).toBe('ready');
    if (result.state !== 'ready') return;
    expect(result.config).toMatchObject({
      port: 22,
      qbittorrentRoot: '/',
      sftpRoot: '/',
      cleanup: { enabled: true, importedAfterHours: 24, failedAfterDays: 7 },
    });
  });

  it('is invalid when sftp.json is missing', () => {
    expect(loadSftpConfig({ BOOKORBIT_SFTP_DIR: join(tmpdir(), 'does-not-exist-sftp') }).state).toBe('invalid');
  });
});

describe('translateRemotePath', () => {
  const cfg = { qbittorrentRoot: '/home/user', sftpRoot: '/' };

  it('maps the qBittorrent root onto the sftp root', () => {
    expect(translateRemotePath(cfg, '/home/user/downloads/Book')).toBe('/downloads/Book');
  });

  it('rejects a path outside the qBittorrent root', () => {
    expect(() => translateRemotePath(cfg, '/etc/passwd')).toThrow();
    expect(() => translateRemotePath(cfg, '/home/user/../etc')).toThrow();
  });

  it('returns the sftp root for the root itself', () => {
    expect(translateRemotePath(cfg, '/home/user')).toBe('/');
  });
});

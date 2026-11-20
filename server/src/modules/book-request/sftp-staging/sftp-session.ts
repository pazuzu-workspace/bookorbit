import { readFile } from 'node:fs/promises';
import SftpClient from 'ssh2-sftp-client';

import type { SftpStagingConfig } from './sftp-staging.config';

export type RemoteEntryType = 'file' | 'dir' | 'link' | 'other';

export interface RemoteEntry {
  name: string;
  type: RemoteEntryType;
  size: number;
}

export interface SftpSession {
  list(remoteDir: string): Promise<RemoteEntry[]>;
  download(remotePath: string, localPath: string): Promise<void>;
  end(): Promise<void>;
}

export type SftpSessionFactory = () => Promise<SftpSession>;

const READY_TIMEOUT_MS = 20_000;

export function openSftpSession(config: SftpStagingConfig): Promise<SftpSession> {
  return connect(config);
}

async function connect(config: SftpStagingConfig): Promise<SftpSession> {
  const privateKey = await readFile(config.privateKeyPath);
  const client = new SftpClient();
  await client.connect({
    host: config.host,
    port: config.port,
    username: config.username,
    privateKey,
    readyTimeout: READY_TIMEOUT_MS,
    hostHash: 'sha256',
    hostVerifier: (hexHash: string) => matchesHostKey(hexHash, config.hostKey),
  });
  return {
    async list(remoteDir) {
      const entries = await client.list(remoteDir);
      return entries.map((entry) => ({ name: entry.name, type: entryType(entry.type), size: entry.size }));
    },
    async download(remotePath, localPath) {
      await client.fastGet(remotePath, localPath);
    },
    async end() {
      await client.end();
    },
  };
}

function entryType(code: string): RemoteEntryType {
  if (code === '-') return 'file';
  if (code === 'd') return 'dir';
  if (code === 'l') return 'link';
  return 'other';
}

export function matchesHostKey(hexHash: string, expected: string): boolean {
  const actual = `SHA256:${Buffer.from(hexHash, 'hex').toString('base64').replace(/=+$/, '')}`;
  return actual === expected.replace(/=+$/, '');
}

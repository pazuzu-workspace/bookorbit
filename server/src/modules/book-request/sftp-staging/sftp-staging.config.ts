import { registerAs } from '@nestjs/config';
import { readFileSync } from 'node:fs';
import { posix, join } from 'node:path';

export interface SftpCleanupConfig {
  enabled: boolean;
  importedAfterHours: number;
  failedAfterDays: number;
}

export interface SftpStagingConfig {
  host: string;
  port: number;
  username: string;
  privateKeyPath: string;
  hostKey: string;
  qbittorrentRoot: string;
  sftpRoot: string;
  cleanup: SftpCleanupConfig;
}

export type SftpConfigResult = { state: 'off' } | { state: 'invalid'; error: string } | { state: 'ready'; config: SftpStagingConfig };

const CONFIG_FILE = 'sftp.json';

export function loadSftpConfig(env: Record<string, string | undefined>): SftpConfigResult {
  const dir = env.BOOKORBIT_SFTP_DIR?.trim();
  if (!dir) return { state: 'off' };

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dir, CONFIG_FILE), 'utf8'));
  } catch (error: unknown) {
    return { state: 'invalid', error: `${CONFIG_FILE} could not be read: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!raw || typeof raw !== 'object') return { state: 'invalid', error: `${CONFIG_FILE} must be a JSON object` };
  const input = raw as Record<string, unknown>;

  const host = text(input.host);
  const username = text(input.username);
  const keyFile = text(input.privateKeyFile);
  const hostKey = text(input.hostKey);
  if (!host) return { state: 'invalid', error: 'host is required' };
  if (!username) return { state: 'invalid', error: 'username is required' };
  if (!keyFile) return { state: 'invalid', error: 'privateKeyFile is required' };
  if (!hostKey || !hostKey.startsWith('SHA256:')) return { state: 'invalid', error: 'hostKey is required and must be a SHA256 fingerprint' };
  if (keyFile.includes('/') || keyFile.includes('\\') || keyFile.includes('..')) {
    return { state: 'invalid', error: 'privateKeyFile must be a file name inside the SFTP directory' };
  }

  const port = input.port === undefined ? 22 : Number(input.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { state: 'invalid', error: 'port must be between 1 and 65535' };

  const cleanup = (input.cleanup && typeof input.cleanup === 'object' ? input.cleanup : {}) as Record<string, unknown>;
  const importedAfterHours = positive(cleanup.importedAfterHours, 24);
  const failedAfterDays = positive(cleanup.failedAfterDays, 7);
  if (importedAfterHours === null || failedAfterDays === null) {
    return { state: 'invalid', error: 'cleanup ages must be positive numbers' };
  }

  return {
    state: 'ready',
    config: {
      host,
      port,
      username,
      privateKeyPath: join(dir, keyFile),
      hostKey,
      qbittorrentRoot: normalizeRoot(text(input.qbittorrentRoot) ?? '/'),
      sftpRoot: normalizeRoot(text(input.sftpRoot) ?? '/'),
      cleanup: { enabled: cleanup.enabled !== false, importedAfterHours, failedAfterDays },
    },
  };
}

export function translateRemotePath(config: Pick<SftpStagingConfig, 'qbittorrentRoot' | 'sftpRoot'>, reported: string): string {
  const normalized = posix.normalize(reported);
  const root = config.qbittorrentRoot;
  const inside = root === '/' ? normalized.startsWith('/') : normalized === root || normalized.startsWith(`${root}/`);
  if (!inside) throw new Error(`The reported path is outside the configured qBittorrent root "${root}"`);
  const remainder = normalized.slice(root === '/' ? 1 : root.length).replace(/^\/+/, '');
  return remainder ? posix.join(config.sftpRoot, remainder) : config.sftpRoot;
}

export const sftpStagingConfig = registerAs('sftpStaging', (): SftpConfigResult => loadSftpConfig(process.env));

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function positive(value: unknown, fallback: number): number | null {
  if (value === undefined) return fallback;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function normalizeRoot(value: string): string {
  const normalized = posix.normalize(value);
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

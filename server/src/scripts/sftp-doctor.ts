import { constants } from 'node:fs';
import { access, readFile, stat, lstat, realpath } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import SftpClient from 'ssh2-sftp-client';

import { loadSftpConfig, translateRemotePath, type SftpStagingConfig } from '../modules/book-request/sftp-staging/sftp-staging.config';
import { matchesHostKey } from '../modules/book-request/sftp-staging/sftp-session';
import { describeKeyFileAccess, explainConnectError, explainSftpError, hexToSha256Fingerprint, inspectKeyText } from './sftp-doctor.checks';

const USAGE = `Usage: pnpm sftp:doctor [-- --path <qbittorrent-reported-path>] [--debug]

Checks the SFTP staging setup end to end: env var, sftp.json, private key,
DNS, TCP, host key, authentication, and the remote root. With --path, also
translates a path as qBittorrent reports it and checks it exists remotely.`;

const TCP_TIMEOUT_MS = 8_000;
const READY_TIMEOUT_MS = 20_000;

type Level = 'ok' | 'warn' | 'fail' | 'info';
const MARK: Record<Level, string> = { ok: '[ ok ]', warn: '[warn]', fail: '[FAIL]', info: '[info]' };

let failures = 0;
let warnings = 0;

function report(level: Level, label: string, detail?: string): void {
  if (level === 'fail') failures += 1;
  if (level === 'warn') warnings += 1;
  console.log(`${MARK[level]} ${label}${detail ? ` - ${detail}` : ''}`);
}

function hint(text: string): void {
  console.log(`       -> ${text}`);
}

function section(title: string): void {
  console.log(`\n== ${title}`);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseArgs(argv: string[]): { path: string | null; debug: boolean; help: boolean } {
  const args = argv.filter((arg) => arg !== '--');
  const pathIndex = args.indexOf('--path');
  return {
    path: pathIndex >= 0 ? (args[pathIndex + 1] ?? null) : null,
    debug: args.includes('--debug'),
    help: args.includes('--help') || args.includes('-h'),
  };
}

async function checkDirectory(): Promise<string | null> {
  section('Config directory');
  const dir = process.env.BOOKORBIT_SFTP_DIR?.trim();
  if (!dir) {
    report('fail', 'BOOKORBIT_SFTP_DIR is not set', 'the feature is off');
    hint('set it to the directory holding sftp.json and the key (in server/.env for local runs, or the container env in Docker)');
    return null;
  }
  report('ok', `BOOKORBIT_SFTP_DIR=${dir}`);
  try {
    const info = await stat(dir);
    if (!info.isDirectory()) {
      report('fail', 'path is not a directory');
      return null;
    }
  } catch (error: unknown) {
    report('fail', 'directory is not accessible', messageOf(error));
    hint('in Docker this is the path inside the container (e.g. /config/sftp); when running locally with pnpm, use the host path instead');
    return null;
  }
  try {
    await access(dir, constants.R_OK | constants.X_OK);
    report('ok', 'directory is readable');
  } catch {
    report('fail', 'directory is not readable/traversable by this user', `uid=${process.getuid?.() ?? 'n/a'}`);
    return null;
  }
  return dir;
}

async function checkConfig(dir: string): Promise<SftpStagingConfig | null> {
  section('sftp.json');
  const file = join(dir, 'sftp.json');
  try {
    await access(file, constants.R_OK);
  } catch (error: unknown) {
    report('fail', 'sftp.json is not readable', messageOf(error));
    return null;
  }
  const result = loadSftpConfig(process.env);
  if (result.state !== 'ready') {
    report('fail', 'config is invalid', result.state === 'invalid' ? result.error : 'feature reported off');
    return null;
  }
  const { config } = result;
  report('ok', 'config parsed and validated');
  report('info', 'target', `${config.username}@${config.host}:${config.port}`);
  report('info', 'host key (pinned)', config.hostKey);
  report('info', 'qbittorrentRoot -> sftpRoot', `${config.qbittorrentRoot} -> ${config.sftpRoot}`);
  if (config.qbittorrentRoot !== config.sftpRoot) {
    hint('paths reported by qBittorrent under qbittorrentRoot are rewritten under sftpRoot before listing');
  }
  return config;
}

async function checkPrivateKey(config: SftpStagingConfig): Promise<boolean> {
  section('Private key');
  const path = config.privateKeyPath;
  report('info', 'key file', path);

  let linkInfo;
  try {
    linkInfo = await lstat(path);
  } catch (error: unknown) {
    report('fail', 'key file does not exist', messageOf(error));
    hint('privateKeyFile must be a bare file name inside BOOKORBIT_SFTP_DIR');
    return false;
  }
  if (linkInfo.isSymbolicLink()) {
    try {
      report('info', 'key is a symlink', await realpath(path));
    } catch {
      report('fail', 'key is a dangling symlink');
      hint('in Docker a symlink target outside the mounted directory does not exist inside the container');
      return false;
    }
  }

  const info = await stat(path);
  if (!info.isFile()) {
    report('fail', 'key path is not a regular file');
    return false;
  }
  if (info.size === 0) {
    report('fail', 'key file is empty');
    return false;
  }

  const processUid = process.getuid?.() ?? null;
  report(
    'info',
    'permissions',
    `mode=${(info.mode & 0o777).toString(8).padStart(3, '0')} owner uid=${info.uid} gid=${info.gid}, running as uid=${processUid ?? 'n/a'}`,
  );

  let text: string;
  try {
    await access(path, constants.R_OK);
    text = await readFile(path, 'utf8');
    report('ok', 'key file is readable by this process');
  } catch (error: unknown) {
    report('fail', 'key file cannot be read by this process', messageOf(error));
    for (const note of describeKeyFileAccess({ mode: info.mode, uid: info.uid, processUid })) hint(note);
    const chown = processUid !== null && info.uid !== processUid ? `chown ${processUid} ${path} && ` : '';
    hint(
      `fix with e.g. \`${chown}chmod 600 ${path}\`; with a read-only Docker mount, fix ownership on the host and match the container user (see \`id\` inside the container)`,
    );
    return false;
  }
  for (const note of describeKeyFileAccess({ mode: info.mode, uid: info.uid, processUid })) report('warn', 'key file access', note);

  const inspection = inspectKeyText(text);
  report(
    'info',
    'key format',
    `${inspection.format}${inspection.encrypted === null ? '' : inspection.encrypted ? ', encrypted' : ', not encrypted'}`,
  );
  for (const problem of inspection.problems) report('fail', 'key problem', problem);
  if (inspection.problems.length === 0) report('ok', 'key looks usable');
  return inspection.problems.length === 0;
}

async function checkNetwork(config: SftpStagingConfig): Promise<boolean> {
  section('Network');
  let address = config.host;
  try {
    const resolved = await lookup(config.host);
    address = resolved.address;
    report('ok', `DNS resolves ${config.host}`, `${resolved.address} (IPv${resolved.family})`);
  } catch (error: unknown) {
    report('fail', `DNS lookup failed for ${config.host}`, messageOf(error));
    hint(explainConnectError(error, config));
    return false;
  }

  const banner = await new Promise<{ ok: true; banner: string; ms: number } | { ok: false; error: unknown }>((resolve) => {
    const started = Date.now();
    const socket = createConnection({ host: address, port: config.port });
    let received = '';
    const finish = (value: { ok: true; banner: string; ms: number } | { ok: false; error: unknown }): void => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(TCP_TIMEOUT_MS, () => finish({ ok: false, error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) }));
    socket.once('error', (error) => finish({ ok: false, error }));
    socket.on('data', (chunk: Buffer) => {
      received += chunk.toString('latin1');
      if (received.includes('\n')) finish({ ok: true, banner: received.split('\n')[0].trim(), ms: Date.now() - started });
    });
  });

  if (!banner.ok) {
    report('fail', `TCP connect to ${address}:${config.port} failed`, messageOf(banner.error));
    hint(explainConnectError(banner.error, config));
    return false;
  }
  report('ok', `TCP ${address}:${config.port} reachable`, `${banner.ms}ms`);
  if (banner.banner.startsWith('SSH-')) {
    report('ok', 'SSH banner', banner.banner);
  } else {
    report('fail', 'port answered but did not speak SSH', JSON.stringify(banner.banner.slice(0, 60)));
    hint('this port is not an SSH server, or something (proxy, firewall) is intercepting it');
    return false;
  }
  return true;
}

async function connectAndInspect(config: SftpStagingConfig, options: { path: string | null; debug: boolean }): Promise<void> {
  section('SSH handshake, host key, authentication');
  const privateKey = await readFile(config.privateKeyPath);
  const client = new SftpClient();
  const seen: { fingerprint: string | null; matches: boolean } = { fingerprint: null, matches: false };

  try {
    await client.connect({
      host: config.host,
      port: config.port,
      username: config.username,
      privateKey,
      readyTimeout: READY_TIMEOUT_MS,
      hostHash: 'sha256',
      hostVerifier: (hexHash: string) => {
        seen.fingerprint = hexToSha256Fingerprint(hexHash);
        seen.matches = matchesHostKey(hexHash, config.hostKey);
        return seen.matches;
      },
      ...(options.debug ? { debug: (line: string) => console.error(`       [ssh] ${line}`) } : {}),
    });
  } catch (error: unknown) {
    if (seen.fingerprint && !seen.matches) {
      report('fail', 'host key mismatch', `server presented ${seen.fingerprint}, config pins ${config.hostKey}`);
      hint(`if you trust this server, set "hostKey": "${seen.fingerprint}" in sftp.json; if not, someone may be intercepting the connection`);
      return;
    }
    if (seen.fingerprint) report('ok', 'host key matches the pinned fingerprint', seen.fingerprint);
    report('fail', 'connection failed', messageOf(error));
    hint(explainConnectError(error, config));
    return;
  }

  report('ok', 'host key matches the pinned fingerprint', seen.fingerprint ?? undefined);
  report('ok', 'authenticated', `${config.username} with the configured key`);

  try {
    await inspectRemote(client, config, options.path);
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function inspectRemote(client: SftpClient, config: SftpStagingConfig, reportedPath: string | null): Promise<void> {
  section('Remote filesystem');
  try {
    report('info', 'SFTP home (realpath of ".")', await client.realPath('.'));
  } catch (error: unknown) {
    report('fail', 'SFTP subsystem did not respond', messageOf(error));
    hint(explainSftpError(error, '.'));
    return;
  }

  await inspectRemotePath(client, config.sftpRoot, 'sftpRoot');

  if (reportedPath) {
    section(`Path translation for "${reportedPath}"`);
    let translated: string;
    try {
      translated = translateRemotePath(config, reportedPath);
    } catch (error: unknown) {
      report('fail', 'path cannot be translated', messageOf(error));
      hint('the path must sit under qbittorrentRoot in sftp.json');
      return;
    }
    report('ok', 'translated', `${reportedPath} -> ${translated}`);
    if (translated === config.sftpRoot)
      report(
        'warn',
        'translated path equals sftpRoot',
        'the fetcher refuses to copy the whole root; qBittorrent probably reported save_path instead of content_path',
      );
    await inspectRemotePath(client, translated, 'translated path');
  } else {
    report('info', 'tip', 'pass --path <a path from qBittorrent> to verify the path mapping against a real download');
  }
}

async function inspectRemotePath(client: SftpClient, remotePath: string, label: string): Promise<void> {
  let kind: string | false;
  try {
    kind = await client.exists(remotePath);
  } catch (error: unknown) {
    report('fail', `${label} "${remotePath}" could not be checked`, messageOf(error));
    hint(explainSftpError(error, remotePath));
    return;
  }
  if (!kind) {
    report('fail', `${label} "${remotePath}" does not exist`);
    hint(explainSftpError(new Error('No such file'), remotePath));
    return;
  }
  if (kind !== 'd') {
    const info = await client.stat(remotePath);
    report('ok', `${label} "${remotePath}" is a file`, `${info.size} bytes`);
    return;
  }
  try {
    const entries = await client.list(remotePath);
    const dirs = entries.filter((entry) => entry.type === 'd').length;
    report('ok', `${label} "${remotePath}" is a listable directory`, `${entries.length} entries, ${dirs} directories`);
    for (const entry of entries.slice(0, 5)) console.log(`         ${entry.type === 'd' ? 'd' : '-'} ${entry.name}`);
    if (entries.length > 5) console.log(`         ... and ${entries.length - 5} more`);
  } catch (error: unknown) {
    report('fail', `${label} "${remotePath}" exists but cannot be listed`, messageOf(error));
    hint(explainSftpError(error, remotePath));
  }
}

async function run(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }

  const dir = await checkDirectory();
  const config = dir ? await checkConfig(dir) : null;
  if (config) {
    const keyOk = await checkPrivateKey(config);
    const networkOk = await checkNetwork(config);
    if (keyOk && networkOk) {
      await connectAndInspect(config, options);
    } else {
      section('SSH handshake, host key, authentication');
      report('info', 'skipped', 'fix the failures above first');
    }
  }

  console.log(`\n${failures === 0 ? 'All checks passed' : `${failures} check(s) failed`}${warnings ? `, ${warnings} warning(s)` : ''}.`);
  if (failures > 0) process.exitCode = 1;
}

void run().catch((error: unknown) => {
  console.error(`sftp doctor crashed: ${messageOf(error)}`);
  process.exitCode = 1;
});

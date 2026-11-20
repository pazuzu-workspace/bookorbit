import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve, posix } from 'node:path';

import type { RemoteEntry, SftpSession } from './sftp-session';

export interface FetchedFile {
  relativePath: string;
  size: number;
}

interface PlannedFile {
  remotePath: string;
  relativePath: string;
  size: number;
}

const MAX_DEPTH = 32;
const MAX_FILES = 5000;

export class SftpFetcher {
  constructor(private readonly sftpRoot: string) {}

  async fetchRelease(session: SftpSession, remotePath: string, localTarget: string): Promise<FetchedFile[]> {
    const normalized = posix.normalize(remotePath);
    if (normalized === this.sftpRoot || normalized === '/') {
      throw new Error('Refusing to fetch the SFTP root');
    }

    const plan = await this.plan(session, normalized);
    const root = resolve(localTarget);
    for (const file of plan) {
      const destination = destinationOf(root, file.relativePath);
      await this.fetchFile(session, file, destination);
    }
    return plan.map(({ relativePath, size }) => ({ relativePath, size }));
  }

  private async plan(session: SftpSession, remotePath: string): Promise<PlannedFile[]> {
    const parent = posix.dirname(remotePath);
    const name = posix.basename(remotePath);
    const siblings = await session.list(parent);
    const entry = siblings.find((candidate) => candidate.name === name);
    if (!entry) throw new Error(`The remote path "${remotePath}" does not exist`);
    if (entry.type === 'file') return [{ remotePath, relativePath: '', size: entry.size }];
    if (entry.type !== 'dir') throw new Error('The remote release is not a regular file or directory');

    const files: PlannedFile[] = [];
    await this.walk(session, remotePath, '', 0, files);
    if (files.length === 0) throw new Error('The remote release directory contains no files');
    return files;
  }

  private async walk(session: SftpSession, remoteDir: string, relativeDir: string, depth: number, out: PlannedFile[]): Promise<void> {
    if (depth > MAX_DEPTH) throw new Error('The remote release is nested too deeply');
    const entries = await session.list(remoteDir);
    for (const entry of entries) {
      assertSafeName(entry);
      const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      const remote = posix.join(remoteDir, entry.name);
      if (entry.type === 'dir') {
        await this.walk(session, remote, relativePath, depth + 1, out);
      } else if (entry.type === 'file') {
        out.push({ remotePath: remote, relativePath, size: entry.size });
        if (out.length > MAX_FILES) throw new Error('The remote release holds too many files');
      } else {
        throw new Error(`The remote release contains an unsupported entry "${entry.name}" (${entry.type})`);
      }
    }
  }

  private async fetchFile(session: SftpSession, file: PlannedFile, destination: string): Promise<void> {
    if ((await sizeOf(destination)) === file.size) return;

    await mkdir(dirname(destination), { recursive: true });
    const partial = `${destination}.part`;
    await rm(partial, { force: true });
    try {
      await session.download(file.remotePath, partial);
      const written = await sizeOf(partial);
      if (written !== file.size) {
        throw new Error(`Fetched size ${written ?? 'missing'} does not match the remote size ${file.size}`);
      }
      await rename(partial, destination);
    } catch (error: unknown) {
      await rm(partial, { force: true });
      throw error;
    }
  }
}

function destinationOf(root: string, relativePath: string): string {
  const destination = relativePath ? resolve(join(root, relativePath)) : root;
  const rel = relative(root, destination);
  if (rel.startsWith('..') || (rel !== '' && resolve(root, rel) !== destination)) {
    throw new Error('A remote file name resolves outside the local release directory');
  }
  return destination;
}

function assertSafeName(entry: RemoteEntry): void {
  const { name } = entry;
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\0')) {
    throw new Error('The remote release contains an unsafe file name');
  }
}

async function sizeOf(path: string): Promise<number | null> {
  try {
    const info = await stat(path);
    return info.isFile() ? info.size : null;
  } catch {
    return null;
  }
}

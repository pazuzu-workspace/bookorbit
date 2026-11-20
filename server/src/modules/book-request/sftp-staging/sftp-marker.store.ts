import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { FetchedFile } from './sftp-fetcher';

export interface SftpMarker {
  remotePath: string;
  localPath: string;
  complete: boolean;
  fetchedAt: string;
  files: FetchedFile[];
}

@Injectable()
export class SftpMarkerStore {
  private readonly root: string;

  constructor(config: ConfigService) {
    this.root = join(config.getOrThrow<string>('storage.appDataPath'), 'sftp-staging', 'markers');
  }

  async write(clientId: number, clientKey: string, marker: SftpMarker): Promise<void> {
    const path = this.pathFor(clientId, clientKey);
    await mkdir(join(this.root, String(clientId)), { recursive: true });
    await writeFile(path, JSON.stringify(marker), 'utf8');
  }

  async read(clientId: number, clientKey: string): Promise<SftpMarker | null> {
    try {
      return JSON.parse(await readFile(this.pathFor(clientId, clientKey), 'utf8')) as SftpMarker;
    } catch {
      return null;
    }
  }

  async isComplete(clientId: number, clientKey: string, localTarget: string): Promise<boolean> {
    const marker = await this.read(clientId, clientKey);
    if (!marker?.complete) return false;
    for (const file of marker.files) {
      const path = file.relativePath ? join(localTarget, file.relativePath) : localTarget;
      try {
        const info = await stat(path);
        if (!info.isFile() || info.size !== file.size) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  async delete(clientId: number, clientKey: string): Promise<void> {
    await rm(this.pathFor(clientId, clientKey), { force: true });
  }

  private pathFor(clientId: number, clientKey: string): string {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(clientKey)) throw new Error('The client key is not safe to use as a file name');
    return join(this.root, String(clientId), `${clientKey}.json`);
  }
}

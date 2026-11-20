import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, inArray, isNotNull, lt, ne, or } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';

import { DB } from '../../../db';
import * as schema from '../../../db/schema';
import { bookRequestDownloads, downloadClients } from '../../../db/schema';
import { DownloadClientRepository } from '../download-clients/download-client.repository';

type Db = NodePgDatabase<typeof schema>;

export interface CleanupCandidate {
  id: number;
  downloadClientId: number;
  clientKey: string;
  contentPath: string | null;
}

export interface SftpDownloadReader {
  settled(importedBefore: Date, failedBefore: Date, limit: number): Promise<CleanupCandidate[]>;
  hasOtherUnsettledRow(downloadId: number, downloadClientId: number, clientKey: string): Promise<boolean>;
  mirrorRoots(downloadClientId: number): Promise<string[]>;
}

export const SFTP_DOWNLOAD_READER = Symbol('SFTP_DOWNLOAD_READER');

@Injectable()
export class DrizzleSftpDownloadReader implements SftpDownloadReader {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly clients: DownloadClientRepository,
  ) {}

  async settled(importedBefore: Date, failedBefore: Date, limit: number): Promise<CleanupCandidate[]> {
    return await this.db
      .select({
        id: bookRequestDownloads.id,
        downloadClientId: downloadClients.id,
        clientKey: bookRequestDownloads.clientKey,
        contentPath: bookRequestDownloads.contentPath,
      })
      .from(bookRequestDownloads)
      .innerJoin(downloadClients, eq(downloadClients.id, bookRequestDownloads.downloadClientId))
      .where(
        and(
          eq(downloadClients.adapterType, 'qbittorrent'),
          isNotNull(bookRequestDownloads.clientKey),
          or(
            and(eq(bookRequestDownloads.status, 'imported'), lt(bookRequestDownloads.importedAt, importedBefore)),
            and(eq(bookRequestDownloads.status, 'failed'), lt(bookRequestDownloads.updatedAt, failedBefore)),
          ),
        ),
      )
      .orderBy(asc(bookRequestDownloads.id))
      .limit(limit)
      .then((rows) => rows.map((row) => ({ ...row, clientKey: row.clientKey as string })));
  }

  async hasOtherUnsettledRow(downloadId: number, downloadClientId: number, clientKey: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: bookRequestDownloads.id })
      .from(bookRequestDownloads)
      .where(
        and(
          eq(bookRequestDownloads.downloadClientId, downloadClientId),
          eq(bookRequestDownloads.clientKey, clientKey),
          ne(bookRequestDownloads.id, downloadId),
          inArray(bookRequestDownloads.status, ['queued', 'downloading', 'completed', 'importing', 'needs_review']),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  async mirrorRoots(downloadClientId: number): Promise<string[]> {
    return (await this.clients.findPathMappings(downloadClientId)).map((mapping) => mapping.localPath);
  }
}

import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { rm } from 'node:fs/promises';
import { relative, resolve } from 'node:path';

import { SystemCron } from '../../../common/decorators/system-cron.decorator';
import { sanitizeLogValue } from '../../../common/utils/log-sanitize.utils';
import { PathMappingService } from '../download-clients/path-mapping.service';
import { SFTP_DOWNLOAD_READER, type CleanupCandidate, type SftpDownloadReader } from './sftp-download.reader';
import { SftpMarkerStore } from './sftp-marker.store';
import type { SftpConfigResult } from './sftp-staging.config';

const BATCH_SIZE = 100;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export interface SweepResult {
  removed: number;
  skipped: number;
}

@Injectable()
export class SftpCleanupService {
  private readonly logger = new Logger(SftpCleanupService.name);
  private running = false;

  constructor(
    @Inject(SFTP_DOWNLOAD_READER) private readonly reader: SftpDownloadReader,
    private readonly markers: SftpMarkerStore,
    private readonly paths: PathMappingService,
    private readonly config: ConfigService,
  ) {}

  @SystemCron('0 * * * *')
  async runScheduled(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.sweep(new Date());
    } finally {
      this.running = false;
    }
  }

  async sweep(now: Date): Promise<SweepResult> {
    const settings = this.config.get<SftpConfigResult>('sftpStaging');
    const result: SweepResult = { removed: 0, skipped: 0 };
    if (settings?.state !== 'ready' || !settings.config.cleanup.enabled) return result;
    const { importedAfterHours, failedAfterDays } = settings.config.cleanup;

    const startedAt = Date.now();
    this.logger.log(`[sftp.cleanup] [start] importedAfterHours=${importedAfterHours} failedAfterDays=${failedAfterDays} - sweeping the mirror`);
    try {
      const candidates = await this.reader.settled(
        new Date(now.getTime() - importedAfterHours * HOUR_MS),
        new Date(now.getTime() - failedAfterDays * DAY_MS),
        BATCH_SIZE,
      );
      for (const candidate of candidates) {
        if (await this.remove(candidate)) result.removed += 1;
        else result.skipped += 1;
      }
    } catch (error: unknown) {
      this.logger.warn(
        `[sftp.cleanup] [fail] durationMs=${Date.now() - startedAt} errorClass=${error instanceof Error ? error.constructor.name : 'Error'} error="${sanitizeLogValue(
          error instanceof Error ? error.message : String(error),
        )}" - mirror sweep failed`,
      );
      return result;
    }
    this.logger.log(
      `[sftp.cleanup] [end] durationMs=${Date.now() - startedAt} removed=${result.removed} skipped=${result.skipped} - mirror sweep finished`,
    );
    return result;
  }

  private async remove(candidate: CleanupCandidate): Promise<boolean> {
    try {
      if (await this.reader.hasOtherUnsettledRow(candidate.id, candidate.downloadClientId, candidate.clientKey)) return false;

      const target = await this.mirrorPath(candidate);
      if (target === null) return false;
      const roots = await this.reader.mirrorRoots(candidate.downloadClientId);
      if (!roots.some((root) => isStrictlyInside(resolve(root), target))) {
        this.logger.warn(
          `[sftp.cleanup] [fail] downloadId=${candidate.id} path="${sanitizeLogValue(target)}" - refusing to delete outside the mirror`,
        );
        return false;
      }

      await rm(target, { recursive: true, force: true });
      await this.markers.delete(candidate.downloadClientId, candidate.clientKey);
      return true;
    } catch (error: unknown) {
      this.logger.warn(
        `[sftp.cleanup] [fail] downloadId=${candidate.id} errorClass=${error instanceof Error ? error.constructor.name : 'Error'} error="${sanitizeLogValue(
          error instanceof Error ? error.message : String(error),
        )}" - could not clean a mirror entry`,
      );
      return false;
    }
  }

  private async mirrorPath(candidate: CleanupCandidate): Promise<string | null> {
    const marker = await this.markers.read(candidate.downloadClientId, candidate.clientKey);
    if (marker) return resolve(marker.localPath);
    if (!candidate.contentPath) return null;
    return resolve((await this.paths.toLocalPath(candidate.downloadClientId, candidate.contentPath)).localPath);
  }
}

function isStrictlyInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== '' && !rel.startsWith('..') && resolve(root, rel) === target;
}

import { Logger, ServiceUnavailableException } from '@nestjs/common';
import type { DownloadClientTestResult } from '@bookorbit/types';

import { sanitizeLogValue } from '../../../common/utils/log-sanitize.utils';
import type {
  DownloadClientAdapter,
  DownloadStatus,
  GrabPayload,
  OwnedDownloadClientInventory,
  ResolvedClientConfig,
  StagedDownloadResult,
} from '../download-clients/download-client-adapter';
import type { PathMappingService } from '../download-clients/path-mapping.service';
import { SftpFetcher } from './sftp-fetcher';
import type { SftpMarkerStore } from './sftp-marker.store';
import type { SftpSession } from './sftp-session';
import { translateRemotePath, type SftpConfigResult, type SftpStagingConfig } from './sftp-staging.config';

export const SEEDING_IS_NOT_BOOKORBITS_MESSAGE = 'BookOrbit is configured never to modify torrents in the download client';

export type SftpSessionOpener = (config: SftpStagingConfig) => Promise<SftpSession>;

/**
 * Wraps the qBittorrent adapter so that finished torrents are fetched over SFTP. Every member is
 * listed explicitly rather than inherited: a method upstream adds to the adapter must not reach
 * the client through this class without a decision made here.
 */
export class SftpStagingAdapter implements DownloadClientAdapter {
  readonly type = 'qbittorrent' as const;
  readonly label: string;
  readonly delivers = 'torrent' as const;

  private readonly logger = new Logger(SftpStagingAdapter.name);

  constructor(
    private readonly inner: DownloadClientAdapter,
    private readonly markers: SftpMarkerStore,
    private readonly paths: PathMappingService,
    private readonly settings: SftpConfigResult,
    private readonly openSession: SftpSessionOpener,
  ) {
    this.label = inner.label;
  }

  add(release: GrabPayload, config: ResolvedClientConfig): Promise<{ clientKey: string }> {
    const withoutSeedLimits: GrabPayload = { ...release };
    delete withoutSeedLimits.seedRatioGoal;
    delete withoutSeedLimits.seedTimeMinutes;
    return this.inner.add(withoutSeedLimits, config);
  }

  async status(clientKeys: string[], config: ResolvedClientConfig): Promise<DownloadStatus[]> {
    const statuses = await this.inner.status(clientKeys, config);
    return Promise.all(
      statuses.map(async (status) => {
        if (status.state !== 'completed' || !status.contentPath) return status;
        return (await this.isFetched(config, status)) ? status : { ...status, contentPath: null };
      }),
    );
  }

  listOwned(config: ResolvedClientConfig): Promise<OwnedDownloadClientInventory> {
    return this.inner.listOwned(config);
  }

  remove(): Promise<void> {
    return Promise.reject(new Error(SEEDING_IS_NOT_BOOKORBITS_MESSAGE));
  }

  async test(config: ResolvedClientConfig): Promise<DownloadClientTestResult> {
    const result = await this.inner.test(config);
    if (!result.success) return result;
    if (this.settings.state !== 'ready') return { success: false, error: this.unavailableReason() };
    try {
      const session = await this.openSession(this.settings.config);
      try {
        await session.list(this.settings.config.sftpRoot);
      } finally {
        await session.end();
      }
      return result;
    } catch (error: unknown) {
      return { success: false, error: `SFTP check failed: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  forget(clientId: number): void {
    this.inner.forget?.(clientId);
  }

  async stage(clientKey: string, config: ResolvedClientConfig): Promise<StagedDownloadResult> {
    if (this.settings.state !== 'ready') throw new ServiceUnavailableException(this.unavailableReason());
    const sftp = this.settings.config;

    const [status] = await this.inner.status([clientKey], config);
    if (!status?.contentPath) throw new ServiceUnavailableException('The download client has no content path for this download yet');

    const { localPath } = await this.paths.toLocalPath(config.id, status.contentPath);
    if (await this.markers.isComplete(config.id, clientKey, localPath)) return { contentPath: localPath };

    const remotePath = translateRemotePath(sftp, status.contentPath);
    const startedAt = Date.now();
    await this.markers.write(config.id, clientKey, { remotePath, localPath, complete: false, fetchedAt: new Date().toISOString(), files: [] });
    this.logger.log(`[sftp.fetch] [start] clientId=${config.id} clientKey=${clientKey} - fetching a finished download over SFTP`);
    try {
      const session = await this.openSession(sftp);
      try {
        const files = await new SftpFetcher(sftp.sftpRoot).fetchRelease(session, remotePath, localPath);
        await this.markers.write(config.id, clientKey, { remotePath, localPath, complete: true, fetchedAt: new Date().toISOString(), files });
        this.logger.log(
          `[sftp.fetch] [end] clientId=${config.id} clientKey=${clientKey} durationMs=${Date.now() - startedAt} files=${files.length} - download fetched over SFTP`,
        );
      } finally {
        await session.end();
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `[sftp.fetch] [fail] clientId=${config.id} clientKey=${clientKey} durationMs=${Date.now() - startedAt} errorClass=${
          error instanceof Error ? error.constructor.name : 'Error'
        } error="${sanitizeLogValue(message)}" - fetching over SFTP failed`,
      );
      throw error;
    }
    return { contentPath: localPath };
  }

  private async isFetched(config: ResolvedClientConfig, status: DownloadStatus): Promise<boolean> {
    try {
      const { localPath } = await this.paths.toLocalPath(config.id, status.contentPath ?? '');
      return await this.markers.isComplete(config.id, status.clientKey, localPath);
    } catch {
      return false;
    }
  }

  private unavailableReason(): string {
    return this.settings.state === 'invalid' ? `SFTP staging is misconfigured: ${this.settings.error}` : 'SFTP staging is not configured';
  }
}

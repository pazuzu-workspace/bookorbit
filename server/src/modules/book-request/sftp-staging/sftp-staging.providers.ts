import type { Provider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { QbittorrentAdapter } from '../download-clients/adapters/qbittorrent.adapter';
import type { DownloadClientAdapter } from '../download-clients/download-client-adapter';
import { PathMappingService } from '../download-clients/path-mapping.service';
import { SftpCleanupService } from './sftp-cleanup.service';
import { DrizzleSftpDownloadReader, SFTP_DOWNLOAD_READER } from './sftp-download.reader';
import { SftpMarkerStore } from './sftp-marker.store';
import { openSftpSession } from './sftp-session';
import { SftpStagingAdapter } from './sftp-staging.adapter';
import type { SftpConfigResult } from './sftp-staging.config';

export const QBITTORRENT_CLIENT_ADAPTER = Symbol('QBITTORRENT_CLIENT_ADAPTER');

export const SFTP_STAGING_PROVIDERS: Provider[] = [
  SftpMarkerStore,
  { provide: SFTP_DOWNLOAD_READER, useClass: DrizzleSftpDownloadReader },
  SftpCleanupService,
  {
    provide: QBITTORRENT_CLIENT_ADAPTER,
    inject: [QbittorrentAdapter, SftpMarkerStore, PathMappingService, ConfigService],
    useFactory: (
      qbittorrent: QbittorrentAdapter,
      markers: SftpMarkerStore,
      paths: PathMappingService,
      config: ConfigService,
    ): DownloadClientAdapter => {
      const settings = config.get<SftpConfigResult>('sftpStaging') ?? { state: 'off' };
      if (settings.state === 'off') return qbittorrent;
      return new SftpStagingAdapter(qbittorrent, markers, paths, settings, openSftpSession);
    },
  },
];

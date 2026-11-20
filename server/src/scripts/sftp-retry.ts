import { Client } from 'pg';

import { sanitizeLogValue } from '../common/utils/log-sanitize.utils';
import { createPostgresClientConfig } from '../db/postgres-connection-config';
import { retryFailedDownload } from '../modules/book-request/sftp-staging/sftp-retry.service';

async function run(): Promise<void> {
  const downloadId = Number(process.argv[2]);
  if (!Number.isInteger(downloadId) || downloadId < 1) throw new Error('Usage: pnpm sftp:retry -- <downloadId>');
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is required');

  const client = new Client(createPostgresClientConfig(connectionString));
  await client.connect();
  try {
    const result = await retryFailedDownload(client, downloadId);
    if (!result.ok) {
      console.error(`[sftp.retry] [fail] downloadId=${downloadId} error="${sanitizeLogValue(result.reason)}" - nothing was changed`);
      process.exitCode = 1;
      return;
    }
    console.log(
      `[sftp.retry] [end] downloadId=${downloadId} requestId=${result.requestId} - download returned to downloading; the monitor will fetch it on its next tick`,
    );
  } finally {
    await client.end();
  }
}

void run().catch((error: unknown) => {
  console.error(`[sftp.retry] [fail] error="${sanitizeLogValue(error instanceof Error ? error.message : String(error))}" - retry script failed`);
  process.exitCode = 1;
});

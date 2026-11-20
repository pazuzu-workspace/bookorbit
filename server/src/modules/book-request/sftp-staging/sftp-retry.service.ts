export interface SqlClient {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export type RetryResult = { ok: true; requestId: number } | { ok: false; reason: string };

const LIVE_STATUSES = ['queued', 'downloading', 'completed', 'importing', 'needs_review'];

export async function retryFailedDownload(client: SqlClient, downloadId: number): Promise<RetryResult> {
  await client.query('BEGIN');
  try {
    const result = await attempt(client, downloadId);
    await client.query(result.ok ? 'COMMIT' : 'ROLLBACK');
    return result;
  } catch (error: unknown) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function attempt(client: SqlClient, downloadId: number): Promise<RetryResult> {
  const { rows } = await client.query(
    `SELECT d.status, d.request_id, d.client_key, d.download_client_id, c.adapter_type
       FROM book_request_downloads d
       LEFT JOIN download_clients c ON c.id = d.download_client_id
      WHERE d.id = $1
        FOR UPDATE OF d`,
    [downloadId],
  );
  const download = rows[0];
  if (!download) return { ok: false, reason: `Download ${downloadId} does not exist` };
  if (download.status !== 'failed') return { ok: false, reason: `Download ${downloadId} is ${String(download.status)}, not failed` };
  if (download.adapter_type !== 'qbittorrent' || download.client_key === null) {
    return { ok: false, reason: 'Only a failed qBittorrent download can be retried' };
  }

  const live = await client.query(
    `SELECT id FROM book_request_downloads
      WHERE download_client_id = $1 AND client_key = $2 AND id <> $3 AND status = ANY($4)
      LIMIT 1`,
    [download.download_client_id, download.client_key, downloadId, LIVE_STATUSES],
  );
  if (live.rows.length > 0) return { ok: false, reason: `Download ${String(live.rows[0].id)} is already live for this torrent` };

  const request = await client.query('SELECT status FROM book_requests WHERE id = $1 FOR UPDATE', [download.request_id]);
  if (request.rows[0]?.status !== 'failed') {
    return { ok: false, reason: `Request ${String(download.request_id)} is ${String(request.rows[0]?.status)}, not failed` };
  }

  await client.query(
    `UPDATE book_request_downloads
        SET status = 'downloading', error_message = NULL, failure_code = NULL, last_progress_at = now(), updated_at = now()
      WHERE id = $1`,
    [downloadId],
  );
  await client.query(
    `UPDATE book_requests
        SET status = 'downloading', status_reason = NULL, failure_code = NULL, failure_meta = NULL, updated_at = now()
      WHERE id = $1`,
    [download.request_id],
  );
  return { ok: true, requestId: Number(download.request_id) };
}

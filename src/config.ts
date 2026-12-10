export interface McpConfig {
  serviceUrl: string;
  handle?: string;
  appPassword?: string;
  allowLocal: boolean;
  maxDownloadBytes: number;
}

export const DEFAULT_MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;

export function config(): McpConfig {
  const env = process.env;
  const max = Number(env.DBSHARE_MAX_DOWNLOAD_BYTES);
  return {
    serviceUrl: (env.DBSHARE_SERVICE_URL ?? 'https://dbshare.work').replace(/\/$/, ''),
    handle: env.DBSHARE_HANDLE || undefined,
    appPassword: env.DBSHARE_APP_PASSWORD || undefined,
    allowLocal: env.DBSHARE_ALLOW_LOCAL === '1',
    maxDownloadBytes: Number.isFinite(max) && max > 0 ? max : DEFAULT_MAX_DOWNLOAD_BYTES,
  };
}

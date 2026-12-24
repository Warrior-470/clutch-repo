export const MAX_UPLOAD_MB = 500;
export const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;
/** Local files are analyzed whole in the hosted preview, so they keep a smaller cap. */
export const MAX_BROWSER_UPLOAD_MB = 100;
export const MAX_BROWSER_UPLOAD_BYTES = MAX_BROWSER_UPLOAD_MB * 1024 * 1024;
/** VOD links are analyzed in small chunks, so they can use the full server cap. */
export const MAX_HOSTED_VOD_MB = 500;
export const MAX_HOSTED_VOD_BYTES = MAX_HOSTED_VOD_MB * 1024 * 1024;
/** The hosted relay fetches a direct video link in one response, so it caps it at 40 MB. */
export const MAX_DIRECT_VOD_MB = 40;

export const UPLOAD_EXTENSIONS = ['mp4', 'mov', 'm4v', 'webm', 'mkv'] as const;

export const UPLOAD_ACCEPT =
  'video/mp4,video/quicktime,video/x-m4v,video/webm,video/x-matroska,.mp4,.mov,.m4v,.webm,.mkv';

export const UPLOAD_FORMAT_ERROR = 'Use an MP4, MOV, M4V, WebM or MKV file.';
export const UPLOAD_LIMIT_HINT = `MP4 · MOV · M4V · WebM · MKV · up to ${MAX_UPLOAD_MB} MB`;

const MIME_EXT: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/x-m4v': 'm4v',
  'video/webm': 'webm',
  'video/x-matroska': 'mkv',
};

const EXT_MIME: Record<string, string> = {
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  m4v: 'video/x-m4v',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
};

export function mimeForExtension(ext: string): string {
  return EXT_MIME[ext.toLowerCase()] ?? 'application/octet-stream';
}

export function isUploadExtension(ext: string): boolean {
  return (UPLOAD_EXTENSIONS as readonly string[]).includes(ext);
}

/** Returns the supported file extension for this name/MIME pair, or an empty string. */
export function getUploadExtension(fileName: string, mime = ''): string {
  const base = fileName.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
  if (isUploadExtension(ext)) return ext;
  return MIME_EXT[mime.toLowerCase()] ?? '';
}

export function isSupportedUpload(fileName: string, mime = ''): boolean {
  return getUploadExtension(fileName, mime) !== '';
}

export function titleFromFileName(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? '';
  return (
    base
      .replace(/\.[^.]+$/, '')
      .replace(/[_-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 64) || 'Untitled stream'
  );
}

const UPLOAD_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUploadId(value: unknown): value is string {
  return typeof value === 'string' && UPLOAD_ID_PATTERN.test(value);
}

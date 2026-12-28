import { MAX_STREAM_LIMIT_LABEL } from './types';
import { MAX_DIRECT_VOD_MB, MAX_HOSTED_VOD_MB, MAX_UPLOAD_MB } from './upload';

/** VOD link dialog: limits shown before the user checks a link. */
export const VOD_LINK_HELP = `Twitch VOD links and HLS (.m3u8) links can be up to ${MAX_HOSTED_VOD_MB} MB. Direct MP4, MOV, M4V, WebM, or MKV links must be ${MAX_DIRECT_VOD_MB} MB or less. The hosted preview keeps imports in this browser.`;

export const VOD_RANGE_HELP = `Pick part of a long VOD with a start time and a length. Use h:mm:ss, mm:ss, or seconds. Leave both blank to use the whole VOD. Twitch VOD and HLS parts can be up to ${MAX_STREAM_LIMIT_LABEL} and ${MAX_HOSTED_VOD_MB} MB. Direct video links must be ${MAX_DIRECT_VOD_MB} MB or less. Enter both for a VOD longer than ${MAX_STREAM_LIMIT_LABEL}. Start and end times snap to the nearest video segment.`;

/** Limit hint shown while a VOD link downloads. */
export const VOD_HOSTED_LIMIT_HINT = `Twitch VOD · HLS up to ${MAX_HOSTED_VOD_MB} MB · direct video up to ${MAX_DIRECT_VOD_MB} MB`;
export const VOD_SERVER_LIMIT_HINT = `Twitch VOD · direct links · up to ${MAX_UPLOAD_MB} MB`;

/** Size errors shown while a VOD link downloads in the hosted preview. */
export const VOD_TOO_LARGE_ERROR = `This VOD is larger than the ${MAX_HOSTED_VOD_MB} MB hosted preview limit. Use a shorter range, a shorter VOD, a direct video link of ${MAX_DIRECT_VOD_MB} MB or less, or run Clutch locally.`;
export const VOD_SEGMENT_TOO_LARGE_ERROR = `This VOD is larger than the ${MAX_HOSTED_VOD_MB} MB hosted preview limit.`;
export const DIRECT_VOD_TOO_LARGE_ERROR = `This direct video link is larger than the ${MAX_DIRECT_VOD_MB} MB limit for direct links in the hosted preview. Use a Twitch VOD or HLS link, or run Clutch locally.`;

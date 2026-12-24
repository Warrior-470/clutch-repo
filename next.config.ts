import type { NextConfig } from 'next';
import { computeBuildId } from './scripts/build-id.mjs';

const nextConfig: NextConfig = {
  env: {
    NEXT_PUBLIC_CLUTCH_BUILD: computeBuildId(process.cwd()),
    NEXT_PUBLIC_CLUTCH_RUNTIME: process.env.NEXT_PUBLIC_CLUTCH_RUNTIME || '',
  },
  serverExternalPackages: ['ffmpeg-static', 'ffprobe-static', '@ffmpeg-installer/ffmpeg'],
  async headers() {
    const immutable = [{ key: 'Cache-Control', value: 'public, max-age=31536000, immutable' }];
    return [
      { source: '/demo/:path*', headers: immutable },
      { source: '/fonts/:path*', headers: immutable },
    ];
  },
};

export default nextConfig;

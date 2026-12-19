import type { NextConfig } from 'next';
import { computeBuildId } from './scripts/build-id.mjs';

const nextConfig: NextConfig = {
  env: {
    NEXT_PUBLIC_CLUTCH_BUILD: computeBuildId(process.cwd()),
  },
  serverExternalPackages: ['ffmpeg-static', 'ffprobe-static', '@ffmpeg-installer/ffmpeg'],
};

export default nextConfig;

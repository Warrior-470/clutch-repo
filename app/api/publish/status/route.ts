import { getPublishRuntime, getPublishStatus } from '@/lib/server/publish/config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Always returns 200. Local builds and unconfigured hosts report enabled: false. */
export async function GET() {
  const publishRuntime = await getPublishRuntime();
  return Response.json(getPublishStatus(publishRuntime), {
    headers: { 'Cache-Control': 'no-store' },
  });
}

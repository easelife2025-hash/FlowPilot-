import { NextResponse } from 'next/server';
import { buildAssetLinksStatements } from '@/lib/server/assetlinks';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const statements = buildAssetLinksStatements(
    process.env.ANDROID_PACKAGE_NAME,
    process.env.ANDROID_SHA256_CERT_FINGERPRINTS
  );

  return NextResponse.json(statements, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

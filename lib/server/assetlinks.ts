const ANDROID_PACKAGE_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/;
const SHA256_FINGERPRINT_PATTERN = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;

export interface AssetLinkStatement {
  relation: string[];
  target: {
    namespace: 'android_app';
    package_name: string;
    sha256_cert_fingerprints: string[];
  };
}

export function buildAssetLinksStatements(
  rawPackageName?: string,
  rawFingerprints?: string
): AssetLinkStatement[] {
  const packageName = (rawPackageName || '').trim();
  if (!ANDROID_PACKAGE_PATTERN.test(packageName)) {
    return [];
  }

  const fingerprints = Array.from(
    new Set(
      (rawFingerprints || '')
        .split(/[\s,;]+/)
        .map((fp) => fp.trim().toUpperCase())
        .filter((fp) => SHA256_FINGERPRINT_PATTERN.test(fp))
    )
  );

  if (fingerprints.length === 0) {
    return [];
  }

  return [
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name: packageName,
        sha256_cert_fingerprints: fingerprints,
      },
    },
  ];
}

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import manifest from '@/app/manifest';
import { buildAssetLinksStatements } from '@/lib/server/assetlinks';

test('PWA manifest defines standalone display, short_name <= 12 chars, and separate any/maskable PNG icons', () => {
  const m = manifest();
  assert.equal(m.id, '/');
  assert.equal(m.start_url, '/');
  assert.equal(m.scope, '/');
  assert.equal(m.display, 'standalone');
  assert.ok(m.short_name && m.short_name.length <= 12);

  const icons = m.icons ?? [];
  assert.ok(icons.some((i) => i.sizes === '192x192' && i.purpose === 'any' && i.type === 'image/png'));
  assert.ok(icons.some((i) => i.sizes === '512x512' && i.purpose === 'any' && i.type === 'image/png'));
  assert.ok(icons.some((i) => i.sizes === '512x512' && i.purpose === 'maskable' && i.type === 'image/png'));

  for (const icon of icons) {
    const filePath = path.join(process.cwd(), 'public', icon.src.replace(/^\//, ''));
    assert.ok(fs.existsSync(filePath), `Expected icon asset to exist: ${icon.src}`);
  }
  assert.ok(fs.existsSync(path.join(process.cwd(), 'public', 'apple-touch-icon.png')));
  assert.ok(fs.existsSync(path.join(process.cwd(), 'public', 'offline.html')));
  assert.ok(fs.existsSync(path.join(process.cwd(), 'public', 'sw.js')));
});

test('buildAssetLinksStatements validates Android package names and SHA-256 signing fingerprints', () => {
  const validFp =
    'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99';

  assert.deepEqual(buildAssetLinksStatements('', validFp), []);
  assert.deepEqual(buildAssetLinksStatements('invalid-package', validFp), []);
  assert.deepEqual(buildAssetLinksStatements('com.flowpilot.app', 'not-a-fingerprint'), []);

  const result = buildAssetLinksStatements(
    'com.flowpilot.app',
    `${validFp.toLowerCase()}, ${validFp}, BAD_ENTRY`
  );
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].relation, ['delegate_permission/common.handle_all_urls']);
  assert.equal(result[0].target.namespace, 'android_app');
  assert.equal(result[0].target.package_name, 'com.flowpilot.app');
  assert.deepEqual(result[0].target.sha256_cert_fingerprints, [validFp]);
});

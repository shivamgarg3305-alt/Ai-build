// Static guards for the EVIE Android shell (apps/android, F7). These run without an
// Android SDK: they check the source the APK is built from, not a built APK.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('../apps/android/', import.meta.url).pathname;
const manifest = readFileSync(join(root, 'app/src/main/AndroidManifest.xml'), 'utf8');
const gradle = readFileSync(join(root, 'app/build.gradle.kts'), 'utf8');
const webManifest = JSON.parse(readFileSync(new URL('../apps/web/public/manifest.webmanifest', import.meta.url), 'utf8'));

function files(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

test('the shell requests no permissions; risky ones are removed explicitly', () => {
  const uses = [...manifest.matchAll(/<uses-permission\b[^>]*>/g)].map((m) => m[0]);
  for (const u of uses) assert.match(u, /tools:node="remove"/, `permission not removed: ${u}`);
  for (const p of ['RECORD_AUDIO', 'CAMERA', 'POST_NOTIFICATIONS', 'READ_CALL_LOG']) {
    assert.ok(uses.some((u) => u.includes(`android.permission.${p}`)), `${p} must be removed explicitly`);
  }
  assert.doesNotMatch(manifest, /<uses-permission-sdk-23|<permission\b/);
});

test('nothing is backed up or transferred, and no cleartext from the app', () => {
  assert.match(manifest, /android:allowBackup="false"/);
  assert.match(manifest, /android:fullBackupContent="false"/);
  assert.match(manifest, /android:usesCleartextTraffic="false"/);
  const rules = readFileSync(join(root, 'app/src/main/res/xml/data_extraction_rules.xml'), 'utf8');
  assert.equal((rules.match(/<exclude /g) ?? []).length, 8);
});

test('the shell opens the same web app in Chrome, never in a WebView', () => {
  assert.match(manifest, /com\.google\.androidbrowserhelper\.trusted\.LauncherActivity/);
  assert.match(manifest, /FALLBACK_STRATEGY" android:value="customtabs"/);
  for (const f of files(join(root, 'app/src'))) {
    if (!/\.(kt|java|xml)$/.test(f)) continue;
    const s = readFileSync(f, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
    assert.doesNotMatch(s, /WebView|addJavascriptInterface|CookieManager|SharedPreferences/, f);
  }
});

test('no app code, token store or signing key is in the shell', () => {
  const all = files(root).map((f) => f.slice(root.length));
  assert.deepEqual(all.filter((f) => /\.(kt|java)$/.test(f)), []);
  assert.deepEqual(all.filter((f) => /\.(jks|keystore|apk|aab)$/.test(f)), []);
});

test('release builds require https; http only for localhost development', () => {
  assert.match(gradle, /require\(!isReleaseTask \|\| originUri\.scheme == "https"\)/);
  assert.match(gradle, /originUri\.scheme == "https" \|\| originUri\.host == "localhost"/);
});

test('colours are monochrome and match the web manifest', () => {
  const colors = readFileSync(join(root, 'app/src/main/res/values/colors.xml'), 'utf8');
  assert.match(colors, /name="evie_paper">#FFFFFF</);
  assert.equal(webManifest.theme_color, '#FFFFFF');
  assert.equal(webManifest.background_color, '#FFFFFF');
  for (const m of colors.matchAll(/>#([0-9A-F]{6})</gi)) {
    const [r, g, b] = [0, 2, 4].map((i) => m[1].slice(i, i + 2));
    assert.ok(r === g && g === b, `not greyscale: #${m[1]}`);
  }
});

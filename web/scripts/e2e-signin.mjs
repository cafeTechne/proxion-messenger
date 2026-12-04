// e2e-signin.mjs — shared helpers for the signed-in browser E2E smokes.
//
// Completing a real Solid-OIDC login headlessly needs three things: the app
// served over https (so OIDC accepts the client-id document), CSS trusting that
// self-signed cert (startCss({ allowSelfSignedClientId: true })), and the
// browser holding CSS's account cookie (so the consent screen renders). This
// module packages the cert + build + https server, and the sign-in drive.

import { existsSync, mkdtempSync, readFileSync, writeFileSync, statSync } from 'fs';
import { spawn } from 'child_process';
import { createServer as https } from 'https';
import { createServer as net } from 'net';
import { tmpdir } from 'os';
import { join, extname, normalize } from 'path';
import { createHash } from 'node:crypto';

// Only legacy read/prepared-send compatibility probes use this marker. The
// normal build cannot select it through PROXION_DIRECT_FILES.
export function legacyDmMediaFixtureHtml(html) {
  return html.replace(/\s*<meta\b(?=[^>]*\bname\s*=\s*["'](?:proxion-direct-files|proxion-legacy-dm-media-fixture)["'])[^>]*>/gi, '')
    .replace(/<head(\s[^>]*)?>/i, tag => tag + '\n    <meta name="proxion-legacy-dm-media-fixture" content="1">');
}

const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.jsonld': 'application/ld+json', '.css': 'text/css',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};

export function freePort() {
  return new Promise((r, j) => { const s = net(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); s.on('error', j); });
}

// Make a throwaway self-signed cert for 127.0.0.1. Returns { key, cert } or null.
export async function makeCert() {
  const dir = mkdtempSync(join(tmpdir(), 'proxion-cert-'));
  const keyPath = join(dir, 'key.pem'), certPath = join(dir, 'cert.pem');
  const okGen = await new Promise((res) => {
    const p = spawn('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', certPath,
      '-days', '1', '-nodes', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'],
      { stdio: 'ignore' });
    p.on('exit', (c) => res(c === 0));
    p.on('error', () => res(false));
  });
  if (!okGen || !existsSync(certPath)) return null;
  return { key: readFileSync(keyPath), cert: readFileSync(certPath), dir };
}

// Build the web app, inject an https-origin client-id doc (and drop the CSP so an
// http test pod is reachable), and serve it over https. Returns
// { origin, server, buildDir } or null if the cert/build fails.
export async function buildAndServeHttps(webDir, buildWebScript, { keepLocalPodCsp = false, legacyDmMedia = false } = {}) {
  const tls = await makeCert();
  if (!tls) return null;
  const buildDir = mkdtempSync(join(tmpdir(), 'proxion-web-'));
  const built = await new Promise((res) => { const b = spawn(process.execPath, [buildWebScript, webDir, buildDir]); b.on('exit', (c) => res(c === 0)); b.on('error', () => res(false)); });
  if (!built) return null;
  const idxPath = join(buildDir, 'index.html');
  const originalHtml = readFileSync(idxPath, 'utf8');
  const builtHtml = legacyDmMedia ? legacyDmMediaFixtureHtml(originalHtml) : originalHtml;
  writeFileSync(idxPath, keepLocalPodCsp
    ? builtHtml.replace("connect-src 'self' https: wss:", "connect-src 'self' https: wss: http://localhost:* ws://localhost:* http://127.0.0.1:* ws://127.0.0.1:*")
    : builtHtml.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, ''));
  const port = await freePort();
  const origin = `https://127.0.0.1:${port}/`;
  writeFileSync(join(buildDir, 'clientid.jsonld'), JSON.stringify({
    '@context': ['https://www.w3.org/ns/solid/oidc-context.jsonld'],
    client_id: origin + 'clientid.jsonld', client_name: 'Proxion', client_uri: origin,
    redirect_uris: [origin], scope: 'openid profile offline_access webid',
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none',
  }));
  const infoPath = join(buildDir, 'build-info.json');
  if (existsSync(infoPath)) {
    const info = JSON.parse(readFileSync(infoPath, 'utf8'));
    if (legacyDmMedia) info.features.browserDmAttachments.mode = 'legacy-fixture';
    for (const name of Object.keys(info.assets)) info.assets[name] = createHash('sha256').update(readFileSync(join(buildDir, name))).digest('hex');
    writeFileSync(infoPath, JSON.stringify(info, null, 2) + '\n');
  }
  const server = https({ key: tls.key, cert: tls.cert }, (req, rs) => {
    try {
      let p = decodeURIComponent(req.url.split('?')[0]);
      if (p.endsWith('/')) p += 'index.html';
      const fp = normalize(join(buildDir, p));
      if (!fp.startsWith(buildDir) || !existsSync(fp) || statSync(fp).isDirectory()) { rs.writeHead(404); rs.end(); return; }
      rs.writeHead(200, { 'Content-Type': MIME[extname(fp)] || 'application/octet-stream' });
      rs.end(readFileSync(fp));
    } catch (e) { rs.writeHead(500); rs.end(String(e)); }
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return { origin, server, buildDir, certDir: tls.dir };
}

// Click a button on CSS's consent screen (#authorize or #cancel) until the page
// leaves it. The screen wires its buttons from a script that may still be
// loading when the button appears; a click before that does nothing at all,
// so a single click intermittently leaves the smoke stuck on consent.
export async function consentClick(page, selector) {
  const away = () => !location.href.includes('/consent') && !location.href.includes('/.oidc/');
  for (let i = 0; i < 6; i++) {
    await page.click(selector).catch(() => {});
    if (await page.waitForFunction(away, { timeout: 8000 }).then(() => true, () => false)) return;
  }
  await page.waitForFunction(away, { timeout: 5000 });
}

// Drive a page from the app through the full OIDC + consent flow to signed-in.
// `cookies` are the account's CSS cookies (from provisionAccount). Resolves once
// the app is back and logged in (PodSocket installed), throws on failure.
export async function signIn(page, { appOrigin, cssUrl, cookies, name }) {
  const cssHost = new URL(cssUrl).hostname;
  for (const [name, value] of Object.entries(cookies)) await page.setCookie({ name, value, domain: cssHost, path: '/' });
  await page.goto(appOrigin + '?mode=web', { waitUntil: 'networkidle2', timeout: 30000 });
  await new Promise((r) => setTimeout(r, 500));
  await page.evaluate((u) => { window.proxionWebLogin(u); }, cssUrl);
  await page.waitForSelector('input[name="webId"]', { timeout: 25000 });
  await page.click('input[name="webId"]');
  await consentClick(page, '#authorize');
  await page.waitForFunction(() => typeof window.proxionWebDm === 'object', { timeout: 20000 });
  return settleName(page, name);
}

// A new pod account with no name is asked for one once, in the Settings name
// field. Wait for that check; if it asked, enter `name` (when given) and close
// Settings so the smoke can carry on. Resolves to whether it asked.
export async function settleName(page, name) {
  await page.waitForFunction(() => window.proxionNameCheck !== undefined, { timeout: 20000 });
  const asked = await page.evaluate(async () => {
    await window.proxionNameCheck;
    const m = document.getElementById('settings-modal');
    return !!m && m.style.display === 'flex';
  });
  if (!asked) return false;
  if (name) {
    await page.focus('#settings-display-name');
    await page.keyboard.type(name);
  }
  await page.evaluate(() => document.getElementById('settings-save-btn').click());
  return true;
}

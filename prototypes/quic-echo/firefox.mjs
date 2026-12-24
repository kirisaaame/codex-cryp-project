import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { certs } from './serve.mjs';

// Playwright's Firefox reads this policy only in the spawned process's fresh profile.
export async function withFirefox(callback, { headless = true, trust = true, dir: certDir = certs } = {}) {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= resolve('.browser-cache');
  const { firefox } = await import('playwright');
  const dir = await mkdtemp(join(tmpdir(), 'sgl-s1-'));
  try {
    const policy = join(dir, 'policies.json');
    const ca = fileURLToPath(new URL('ca.pem', certDir));
    await writeFile(policy, JSON.stringify({
      policies: trust ? { Certificates: { Install: [ca] } } : {},
    }), { flag: 'wx' });
    const env = { ...process.env, PLAYWRIGHT_FIREFOX_POLICIES_JSON: policy };
    delete env.SSLKEYLOGFILE;
    const browser = await firefox.launch({
      env, headless,
      // Permit HTTP/3 with the imported CA. Chain and hostname checks stay on.
      firefoxUserPrefs: { 'network.http.http3.disable_when_third_party_roots_found': false },
    });
    try {
      await callback(browser);
    } finally {
      await browser.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

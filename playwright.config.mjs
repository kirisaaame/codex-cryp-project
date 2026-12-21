import { defineConfig } from '@playwright/test';
import { existsSync } from 'node:fs';
const systemBrowser = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(p => p && existsSync(p));
export default defineConfig({
  testDir: './tests/e2e', fullyParallel: false, workers: 1, timeout: 60000,
  use: { baseURL: 'http://127.0.0.1:3000', viewport: { width: 1440, height: 1000 },
    launchOptions: systemBrowser ? { executablePath: systemBrowser } : {}, screenshot: 'only-on-failure', trace: 'retain-on-failure' },
  globalSetup: './tests/e2e/setup.mjs',
});

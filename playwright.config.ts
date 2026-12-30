import { defineConfig } from '@playwright/test';

export default defineConfig({
	testDir: 'tests/e2e',
	workers: 1,
	timeout: 60_000,
	expect: { timeout: 20_000 },
	outputDir: 'test-results-e2e/artifacts',
	use: { baseURL: 'http://127.0.0.1:4399', viewport: { width: 1440, height: 900 }, trace: 'retain-on-failure' },
	// No device preset: the editor picks its shortcuts from the user agent, which must match this computer.
	projects: [{ name: 'chromium' }],
	webServer: {
		command: 'npm run build && node --import tsx tests/e2e/serve.ts',
		url: 'http://127.0.0.1:4399',
		reuseExistingServer: false,
		gracefulShutdown: { signal: 'SIGTERM', timeout: 5000 },
		timeout: 120_000
	}
});

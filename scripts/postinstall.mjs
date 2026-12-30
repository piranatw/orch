// node-pty ships a helper binary that npm sometimes unpacks without the execute bit (macOS).
import { chmodSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = 'node_modules/node-pty/prebuilds';
if (existsSync(dir)) {
	for (const platform of readdirSync(dir)) {
		const helper = join(dir, platform, 'spawn-helper');
		if (existsSync(helper)) chmodSync(helper, 0o755);
	}
}

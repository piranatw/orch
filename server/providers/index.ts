import type { Provider } from '../../shared/types.ts';
import { antigravityAdapter } from './antigravity.ts';
import { claudeAdapter } from './claude.ts';
import { codexAdapter } from './codex.ts';
import type { ProviderAdapter } from './types.ts';

export const ADAPTERS: Record<Provider, ProviderAdapter> = {
	codex: codexAdapter,
	antigravity: antigravityAdapter,
	claude: claudeAdapter
};

import type { Provider } from './types.ts';

export const loginArgs: Record<Provider, string[]> = {
	claude: ['auth', 'login'],
	codex: ['login', '--device-auth'],
	antigravity: ['login', '--no-browser']
};
export const statusArgs: Record<Provider, string[]> = {
	claude: ['auth', 'status'],
	codex: ['login', 'status'],
	antigravity: ['login', '--status']
};
export const sshTarget = /^(?:[\w][\w.-]*@)?[\w][\w.-]*$/;

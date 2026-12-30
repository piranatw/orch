import { describe, expect, it } from 'vitest';
import { ADAPTERS } from '../../server/providers/index.ts';
import type { Access, TurnRequest } from '../../server/providers/types.ts';

function args(provider: 'codex' | 'antigravity', access: Access, resume: string | null) {
	const input: TurnRequest = {
		binary: provider === 'codex' ? 'codex' : 'agy', cwd: '/workspace', prompt: 'Check the work',
		model: '', reasoning: '', resume, newSessionId: 'new', access, mcp: null, addDirs: []
	};
	const command = ADAPTERS[provider].buildTurn(input);
	expect(command.argv.join(' ')).not.toMatch(/danger|bypass|skip-permissions/);
	return command.argv;
}

describe('Auto permissions', () => {
	it('requires agy to advertise both Auto and sandbox support', () => {
		const modes = ADAPTERS.antigravity.permissionModes!;
		expect(modes('--mode (accept-edits, auto, plan)')).not.toContain('auto');
		expect(modes('--mode (accept-edits, plan)\n--sandbox\n--other auto')).not.toContain('auto');
		expect(modes('--mode (accept-edits, auto, plan)\n--sandbox')).toContain('auto');
	});
	for (const resume of [null, 'previous']) {
		it('keeps coordinators read-only and writers sandboxed on ' + (resume ? 'resume' : 'launch'), () => {
			for (const mode of ['coordinate-auto', 'review-auto', 'auto'] as const) {
				const codex = args('codex', mode, resume);
				expect(codex).toContain('approval_policy="never"');
				const sandbox = mode === 'auto' ? 'workspace-write' : 'read-only';
				expect(codex).toContain(resume ? `sandbox_mode="${sandbox}"` : sandbox);
				const agy = args('antigravity', mode, resume);
				expect(agy).toContain('--sandbox');
				expect(agy[agy.indexOf('--mode') + 1]).toBe(mode === 'auto' ? 'auto' : 'plan');
			}
		});
	}
});

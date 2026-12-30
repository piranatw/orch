// How you like the workspace laid out; remembered on this device.

import type { Bucket } from '../domain/tasks.ts';

export interface Prefs {
	layout: 'list' | 'board';
	group: 'project' | 'status';
	status: Bucket | 'all';
	execution: 'tree' | 'graph';
}

const KEY = 'aw.view';
const DEFAULTS: Prefs = { layout: 'list', group: 'project', status: 'all', execution: 'tree' };

function stored(): Prefs {
	try {
		return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') };
	} catch {
		return { ...DEFAULTS };
	}
}

class View {
	prefs = $state<Prefs>(stored());

	set(patch: Partial<Prefs>) {
		this.prefs = { ...this.prefs, ...patch };
		try {
			localStorage.setItem(KEY, JSON.stringify(this.prefs));
		} catch {
			// Storage can be unavailable in private browsing.
		}
	}
}

export const view = new View();

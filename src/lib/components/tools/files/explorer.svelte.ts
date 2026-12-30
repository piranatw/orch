import type { FileEntry } from '$shared/types';
import { attempt } from '$lib/api';
import { knownFolder, readFolder } from '$lib/folders';
import { ui } from '$lib/stores/state.svelte';

/** Folders load only when opened. */
export class Explorer {
	children = $state<Record<string, FileEntry[]>>({});
	failed = $state<Record<string, boolean>>({});
	open = $state<Record<string, boolean>>({});
	selectedDir = $state<string | null>(null);

	reset() {
		this.children = {};
		this.failed = {};
		this.open = {};
		this.selectedDir = null;
	}

	async load(path: string) {
		this.failed[path] = false;
		const machine = ui.machineId;
		const known = knownFolder(machine, path);
		if (known) this.children[path] ??= known;
		const found = await attempt(() => readFolder(machine, path));
		// The same path can exist on another computer that was chosen meanwhile.
		if (machine !== ui.machineId) return;
		if (found) this.children[path] = found;
		else this.failed[path] = true;
	}

	async toggle(path: string) {
		this.selectedDir = path;
		this.open[path] = !this.open[path];
		if (this.open[path]) await this.load(path);
	}

	refresh() {
		return Promise.all(Object.keys(this.children).map((path) => this.load(path)));
	}
}

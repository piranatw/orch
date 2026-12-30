// Changed files arranged by folder. Pure.

export interface TreeFile {
	path: string;
	name: string;
}
export interface TreeFolder {
	path: string;
	/** Several names when the folders between hold nothing else, as in "src/lib". */
	name: string;
	count: number;
	folders: TreeFolder[];
	files: TreeFile[];
}

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, undefined, { numeric: true });

export function treeOf(paths: string[]): TreeFolder {
	const root: TreeFolder = { path: '', name: '', count: 0, folders: [], files: [] };
	const known = new Map([['', root]]);
	for (const path of new Set(paths)) {
		const names = path.split('/').filter(Boolean);
		const name = names.pop();
		if (!name) continue;
		let at = root;
		at.count++;
		for (const part of names) {
			const key = at.path ? `${at.path}/${part}` : part;
			let next = known.get(key);
			if (!next) {
				next = { path: key, name: part, count: 0, folders: [], files: [] };
				known.set(key, next);
				at.folders.push(next);
			}
			at = next;
			at.count++;
		}
		at.files.push({ path, name });
	}
	const tidy = (folder: TreeFolder): TreeFolder => {
		while (folder !== root && !folder.files.length && folder.folders.length === 1) {
			const [only] = folder.folders;
			folder = { ...only, name: `${folder.name}/${only.name}` };
		}
		folder.folders = folder.folders.map(tidy).sort(byName);
		folder.files.sort(byName);
		return folder;
	};
	return tidy(root);
}

/** The part of a combined diff that belongs to one file; empty when it is not there. */
export function diffOf(diff: string, path: string): string {
	return diff.split(/^(?=diff --git )/m).find((part) => part.slice(0, part.indexOf('\n')).endsWith(` b/${path}`)) ?? '';
}

export interface Change {
	letter: string;
	label: string;
	/** Text colour class. The letter says the same, so colour is never the only sign. */
	tone: string;
}

/** Explains a two-letter code from `git status`. */
export function changeOf(code: string): Change {
	if (code.includes('U') || code === 'AA' || code === 'DD') return { letter: '!', label: 'Conflict', tone: 'text-destructive' };
	if (code === '??') return { letter: 'U', label: 'New, not tracked yet', tone: 'text-added' };
	if (code.includes('D')) return { letter: 'D', label: 'Deleted', tone: 'text-destructive' };
	if (code.includes('R')) return { letter: 'R', label: 'Renamed', tone: 'text-action' };
	if (code.includes('A') || code.includes('C')) return { letter: 'A', label: 'Added', tone: 'text-added' };
	return { letter: 'M', label: 'Modified', tone: 'text-attention' };
}

/** The same code for one file's part of a diff; undefined when that part is missing. */
export function codeOf(part: string): string | undefined {
	if (!part) return undefined;
	const header = part.split(/^@@/m)[0];
	if (/^new file mode/m.test(header)) return 'A';
	if (/^deleted file mode/m.test(header)) return 'D';
	return /^rename to/m.test(header) ? 'R' : 'M';
}

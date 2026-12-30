// Monaco with syntax highlighting only; no language services, so one worker is enough.
import * as monaco from 'monaco-editor/editor/editor.api';
import 'monaco-editor/features/codicon/register';
import 'monaco-editor/features/find/register';
import 'monaco-editor/features/folding/register';
import 'monaco-editor/features/bracketMatching/register';
import 'monaco-editor/features/clipboard/register';
import 'monaco-editor/features/comment/register';
import 'monaco-editor/features/linesOperations/register';
import 'monaco-editor/features/multicursor/register';
import 'monaco-editor/features/wordOperations/register';
import 'monaco-editor/languages/definitions/register.all';
import EditorWorker from 'monaco-editor/editor/editor.worker?worker';

self.MonacoEnvironment = { getWorker: () => new EditorWorker() };

monaco.editor.defineTheme('workspace', {
	base: 'vs-dark',
	inherit: true,
	rules: [],
	colors: {
		'editor.background': '#111112',
		// The added and removed colours of app.css.
		'diffEditor.insertedLineBackground': '#7bd3a326',
		'diffEditor.insertedTextBackground': '#7bd3a340',
		'diffEditor.removedLineBackground': '#ff8a8026',
		'diffEditor.removedTextBackground': '#ff8a8040'
	}
});

export const languageFor = (path: string) => {
	const name = path.split('/').pop()!.toLowerCase();
	const found = monaco.languages
		.getLanguages()
		.find((l) => l.filenames?.some((f) => f.toLowerCase() === name) || l.extensions?.some((e) => name.endsWith(e.toLowerCase())));
	return found?.id ?? (name.endsWith('.json') || name.endsWith('.svelte') ? (name.endsWith('.json') ? 'javascript' : 'html') : 'plaintext');
};

export { monaco };

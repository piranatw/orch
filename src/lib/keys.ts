export const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
export const MOD = mac ? '⌘' : 'Ctrl';
export const modKey = (event: KeyboardEvent) => (mac ? event.metaKey : event.ctrlKey);

/** True while an input method is composing, when Enter and arrows belong to it. */
export const composing = (event: KeyboardEvent) => event.isComposing || event.keyCode === 229;

/** Terminals and the code editor own their keys. */
export const ownsKeys = (target: EventTarget | null) => target instanceof Element && !!target.closest('.xterm, .monaco-editor');

export const inField = (target: EventTarget | null) => target instanceof Element && !!target.closest('input, textarea, select, [contenteditable="true"]');

/** Arrow, Home and End movement through a list of ids. Returns true when it handled the key. */
export function moveIn(event: KeyboardEvent, ids: string[], active: string | null, set: (id: string) => void): boolean {
	if (!ids.length || composing(event) || event.metaKey || event.ctrlKey || event.altKey) return false;
	const at = ids.indexOf(active ?? '');
	const to =
		event.key === 'ArrowDown' ? (at + 1) % ids.length
		: event.key === 'ArrowUp' ? (at <= 0 ? ids.length - 1 : at - 1)
		: event.key === 'Home' && !inField(event.target) ? 0
		: event.key === 'End' && !inField(event.target) ? ids.length - 1
		: -1;
	if (to < 0) return false;
	event.preventDefault();
	set(ids[to]);
	return true;
}

/** A deliberate press of Enter: not held down, not part of composition. */
export const pressedEnter = (event: KeyboardEvent) => event.key === 'Enter' && !event.repeat && !event.shiftKey && !composing(event);

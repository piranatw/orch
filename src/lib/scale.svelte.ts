/** The current size of 1rem in pixels, for things that only take pixels (editor, terminal, chart). */
const read = () => (typeof document === 'undefined' ? 16 : parseFloat(getComputedStyle(document.documentElement).fontSize) || 16);

export const scale = $state({ rem: read() });

if (typeof window !== 'undefined') window.addEventListener('resize', () => (scale.rem = read()));

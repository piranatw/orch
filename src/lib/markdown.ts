// Markdown from you and from agents is untrusted: render it, then allow only plain formatting.

import DOMPurify from 'dompurify';
import { marked, Renderer } from 'marked';

const TAGS = 'p br strong em del code pre blockquote ul ol li h1 h2 h3 h4 h5 h6 hr table thead tbody tr th td a'.split(' ');

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const renderer = new Renderer();
// Typed HTML is shown as the text it is instead of becoming elements.
renderer.html = ({ text }) => escape(text);

if (DOMPurify.isSupported) {
	DOMPurify.addHook('afterSanitizeAttributes', (node) => {
		if (node.tagName !== 'A') return;
		if (!/^https?:\/\//i.test(node.getAttribute('href') ?? '')) node.removeAttribute('href');
		node.setAttribute('target', '_blank');
		node.setAttribute('rel', 'noopener noreferrer');
	});
}

export function renderMarkdown(text: string): string {
	if (!DOMPurify.isSupported) return escape(text);
	const html = marked.parse(text, { async: false, gfm: true, breaks: true, renderer }) as string;
	return DOMPurify.sanitize(html, { ALLOWED_TAGS: TAGS, ALLOWED_ATTR: ['href', 'start'], ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false });
}

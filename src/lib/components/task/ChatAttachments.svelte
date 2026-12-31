<script lang="ts">
	import Paperclip from '@lucide/svelte/icons/paperclip';
	import X from '@lucide/svelte/icons/x';
	import { ui } from '$lib/stores/state.svelte';

	let { files = $bindable(), disabled }: { files: File[]; disabled: boolean } = $props();
	let picker: HTMLInputElement;

	function add() {
		const selected = Array.from(picker.files ?? []);
		picker.value = '';
		for (const file of selected) {
			if (files.length >= 5) return ui.notify('Attach up to five files per message.', true);
			if (file.size > 20 * 1024 * 1024) {
				ui.notify(`${file.name} exceeds the 20 MB limit.`, true);
				continue;
			}
			if (!files.some((f) => f.name === file.name && f.size === file.size && f.lastModified === file.lastModified))
				files = [...files, file];
		}
	}
</script>

<input type="file" multiple hidden bind:this={picker} onchange={add} />
<button type="button" class="icon attach" aria-label="Attach files" title="Attach files from your device (20 MB each)" {disabled} onclick={() => picker.click()}><Paperclip /></button>
{#if files.length}
	<div class="attachments" aria-label="Attachments">
		{#each files as file (file)}
			<button type="button" {disabled} aria-label="Remove {file.name}" title={file.name} onclick={() => files = files.filter((f) => f !== file)}>
				<span>{file.name}</span><X />
			</button>
		{/each}
	</div>
{/if}

<style>
	.attach { flex: none; }
	.attachments {
		position: relative;
		display: flex;
		gap: .375rem;
		overflow-x: auto;
		min-width: 0;
		flex: 1 0 100%;
		order: -1;
	}
	.attachments button {
		background: #303137;
		border-radius: .5rem;
		font-size: .8125rem;
		max-width: min(15rem, 85%);
		flex: none;
	}
	.attachments span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	@media (pointer: coarse), (max-width: 47.5rem) {
		.attach, .attachments button { min-width: 44px; min-height: 44px; }
	}
</style>

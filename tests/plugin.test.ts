import { afterEach, describe, expect, it, vi } from 'vitest';
import { App, Modal, Notice } from 'obsidian-test-mocks/obsidian';
import VaultGlobalReplacePlugin from '../src/main';
import type { PresetsModal, VaultReplaceModal } from '../src/modal';
import { SPONSORS, bindPro, proUpgradeUrl, resetPro } from '../src/pro';
import {
	DEFAULT_SETTINGS,
	VaultGlobalReplaceSettingTab,
	normalizeSettings,
} from '../src/settings';
import manifest from '../manifest.json';
import whatsNew from '../src/whats-new.json';

const activePlugins: VaultGlobalReplacePlugin[] = [];

afterEach(() => {
	for (const p of activePlugins.splice(0)) {
		p.onunload();
	}
	resetPro();
	document.body.empty();
	vi.restoreAllMocks();
});

function createProStub(active: boolean) {
	let isProState = active;
	const listeners = new Set<() => void>();
	const stub = {
		isPro: () => isProState,
		getState: () => ({ status: isProState ? 'pro' : 'signed-out', lastAttemptAt: 0 }),
		hasToken: () => isProState,
		isChecking: () => false,
		isConfigured: () => true,
		config: {
			...SPONSORS,
			source: 'vault-global-replace',
		},
		onChange: (cb: () => void) => {
			listeners.add(cb);
			return () => {
				listeners.delete(cb);
			};
		},
		refresh: async () => undefined,
		refreshNow: async () => undefined,
		init: () => undefined,
		dispose: () => undefined,
		signOut: () => {
			isProState = false;
			for (const cb of [...listeners]) cb();
		},
		setPro: (next: boolean) => {
			isProState = next;
			for (const cb of [...listeners]) cb();
		},
	};
	return stub;
}

async function setupPlugin(files: Record<string, string> = {}, proActive = false) {
	const app = App.createConfigured__({ files });
	const plugin = new VaultGlobalReplacePlugin(app as never, manifest as never);
	activePlugins.push(plugin);

	const store: { data: unknown } = { data: null };
	plugin.loadData = vi.fn(async () => store.data);
	plugin.saveData = vi.fn(async (next: unknown) => {
		store.data = next;
	});

	await plugin.onload();
	const proStub = createProStub(proActive);
	plugin.pro = proStub as never;
	bindPro(plugin.pro);

	const notices: string[] = [];
	vi.spyOn(Notice.prototype, 'constructor__').mockImplementation((msg: DocumentFragment | string) => {
		notices.push(typeof msg === 'string' ? msg : (msg.textContent ?? ''));
	});

	const modals: Modal[] = [];
	const origModalCtor = Modal.prototype.constructor__;
	vi.spyOn(Modal.prototype, 'constructor__').mockImplementation(function (
		this: Modal,
		...args: unknown[]
	) {
		modals.push(this);
		return origModalCtor.apply(this, args as [never]);
	});

	return { app, plugin, proStub, notices, modals };
}

function setInputValue(el: HTMLInputElement, value: string): void {
	el.value = value;
	el.dispatchEvent(new Event('input'));
}

function toggleCheckbox(el: HTMLInputElement, checked: boolean): void {
	el.checked = checked;
	el.dispatchEvent(new Event('change'));
}

describe('settings, metadata, and Pro URL routing', () => {
	it('loads default settings and repairs malformed saved values', async () => {
		const { plugin } = await setupPlugin({ 'Notes/Hello.md': '# Hello\n' });
		expect(plugin.settings).toEqual(DEFAULT_SETTINGS);
		expect(whatsNew.version).toBe(manifest.version);

		const repaired = normalizeSettings({
			defaultCaseSensitive: true,
			defaultWholeWord: 'invalid',
			diffContextLines: '3',
			showStatusBar: false,
			presets: [
				{
					id: 'p1',
					name: ' Clean links ',
					query: { find: 'old', replaceWith: 'new', caseSensitive: true, wholeWord: false, useRegex: false },
					scope: { folderPrefix: '/Projects/Q4/', tag: '##Active ', frontmatterFilter: ' status=review ' },
				},
				{
					id: 'p1',
					name: 'Duplicate id',
					query: { find: 'a', replaceWith: 'b' },
					scope: {},
				},
				{
					id: 'p2',
					name: 'clean links',
					query: { find: 'a', replaceWith: 'b' },
					scope: {},
				},
				null,
				42,
			],
		});
		expect(repaired.defaultCaseSensitive).toBe(true);
		expect(repaired.defaultWholeWord).toBe(false);
		expect(repaired.diffContextLines).toBe(3);
		expect(repaired.showStatusBar).toBe(false);
		expect(repaired.presets).toHaveLength(1);
		expect(repaired.presets[0]?.scope).toEqual({
			folderPrefix: 'Projects/Q4',
			tag: '#active',
			frontmatterFilter: 'status=review',
		});
		expect(normalizeSettings(null)).toEqual(DEFAULT_SETTINGS);
	});

	it('generates contextual Pro upgrade URLs for every surface', () => {
		expect(proUpgradeUrl('free-limit')).toBe('https://notemods.com/pro/go?p=vault-global-replace&s=free-limit');
		expect(proUpgradeUrl('regex')).toBe('https://notemods.com/pro/go?p=vault-global-replace&s=regex');
		expect(proUpgradeUrl('scope')).toBe('https://notemods.com/pro/go?p=vault-global-replace&s=scope');
		expect(proUpgradeUrl('diff')).toBe('https://notemods.com/pro/go?p=vault-global-replace&s=diff');
		expect(proUpgradeUrl('presets')).toBe('https://notemods.com/pro/go?p=vault-global-replace&s=presets');
		expect(proUpgradeUrl('undo')).toBe('https://notemods.com/pro/go?p=vault-global-replace&s=undo');
		expect(proUpgradeUrl('settings')).toBe('https://notemods.com/pro/go?p=vault-global-replace&s=settings');
	});

	it('exposes declarative settings tab controls and Pro upgrade section', async () => {
		const { app, plugin } = await setupPlugin({}, false);
		const tab = new VaultGlobalReplaceSettingTab(app as never, plugin);
		const defs = tab.getSettingDefinitions() as Array<{
			name?: string;
			desc?: string;
			heading?: string;
			items?: Array<{ name?: string }>;
		}>;
		expect(defs.some((d) => d.name === 'Default case sensitivity')).toBe(true);
		expect(defs.some((d) => d.name === 'Default whole-word matching')).toBe(true);
		expect(defs.some((d) => d.name === 'Diff context lines')).toBe(true);
		const statusBarDef = defs.find((d) => d.name === 'Show status bar shortcut');
		expect(statusBarDef?.desc).toBe(
			'Show the quick-launch replace button and undo counter in the desktop status bar.',
		);
		expect(defs.some((d) => d.heading === 'Automation and undo (Pro)')).toBe(true);
		expect(defs.some((d) => d.heading === 'Pro')).toBe(true);

		await tab.setControlValue('defaultCaseSensitive', true);
		await tab.setControlValue('diffContextLines', '5');
		expect(tab.getControlValue('defaultCaseSensitive')).toBe(true);
		expect(tab.getControlValue('diffContextLines')).toBe('5');
	});
});

describe('Free tier modal, selective checkboxes, atomic vault.process writes, and 50-file cap', () => {
	it('previews plain-text matches, honors per-file and per-match checkboxes, and writes via vault.process', async () => {
		const { app, plugin, modals } = await setupPlugin(
			{
				'Notes/Alpha.md': 'Alpha legacy token and second legacy token.\n',
				'Notes/Beta.md': 'Beta legacy token here.\n',
				'Notes/Gamma.md': 'Gamma untouched note.\n',
			},
			false,
		);

		const processSpy = vi.spyOn(app.vault, 'process');

		plugin.openReplaceModal();
		expect(modals).toHaveLength(1);
		const modal = modals[0] as unknown as VaultReplaceModal;
		const el = modal.contentEl;

		const findInput = el.querySelector<HTMLInputElement>('.vgr-find-input')!;
		const replaceInput = el.querySelector<HTMLInputElement>('.vgr-replace-input')!;
		const wholeWordCb = el.querySelector<HTMLInputElement>('input[data-toggle="whole-word"]')!;

		setInputValue(findInput, 'legacy');
		setInputValue(replaceInput, 'modern');
		toggleCheckbox(wholeWordCb, true);

		await modal.runPreview();

		expect(el.querySelector('.vgr-summary')?.textContent).toContain('Selected 3 of 3 matches across 2 of 2 files');

		// Exclude Notes/Beta.md via per-file checkbox
		const betaFileCb = el.querySelector<HTMLInputElement>('input[data-file="Notes/Beta.md"]')!;
		toggleCheckbox(betaFileCb, false);

		// Exclude the first match in Notes/Alpha.md via per-match checkbox
		const alphaMatches = el.querySelectorAll<HTMLInputElement>(
			'[data-file-card="Notes/Alpha.md"] input[data-match]',
		);
		expect(alphaMatches).toHaveLength(2);
		toggleCheckbox(alphaMatches[0]!, false);

		expect(el.querySelector('.vgr-summary')?.textContent).toContain('Selected 1 of 3 matches across 1 of 2 files');

		const applyResult = await modal.runApply();
		expect(applyResult?.filesUpdated).toBe(1);
		expect(applyResult?.matchesReplaced).toBe(1);
		expect(processSpy).toHaveBeenCalledTimes(1);

		const alphaAfter = await app.vault.read(app.vault.getFileByPath('Notes/Alpha.md')!);
		const betaAfter = await app.vault.read(app.vault.getFileByPath('Notes/Beta.md')!);
		expect(alphaAfter).toBe('Alpha legacy token and second modern token.\n');
		expect(betaAfter).toBe('Beta legacy token here.\n');
		expect(el.querySelector('.vgr-result-summary')?.textContent).toContain(
			'Updated 1 file, replaced 1 match, skipped 0 files.',
		);
	});

	it('caps Free interactive batches at 50 matching files and renders the free-limit Pro upgrade card', async () => {
		const files: Record<string, string> = {};
		for (let i = 1; i <= 54; i++) {
			files[`Docs/Note-${String(i).padStart(2, '0')}.md`] = 'Status: draft-item\n';
		}
		const { app, plugin, modals } = await setupPlugin(files, false);

		plugin.openReplaceModal();
		const modal = modals[0] as unknown as VaultReplaceModal;
		const el = modal.contentEl;

		setInputValue(el.querySelector<HTMLInputElement>('.vgr-find-input')!, 'draft-item');
		setInputValue(el.querySelector<HTMLInputElement>('.vgr-replace-input')!, 'ready-item');

		await modal.runPreview();

		const upgradeCard = el.querySelector<HTMLElement>('.vgr-upgrade-card[data-surface="free-limit"]');
		expect(upgradeCard).not.toBeNull();
		expect(upgradeCard?.textContent).toContain('Showing first 50 of 54 matching files');
		expect(upgradeCard?.textContent).toContain('4 additional matching files were omitted');
		const link = upgradeCard?.querySelector<HTMLAnchorElement>('.vgr-upgrade-link');
		expect(link?.getAttribute('href')).toBe(
			'https://notemods.com/pro/go?p=vault-global-replace&s=free-limit',
		);

		const res = await modal.runApply();
		expect(res?.filesUpdated).toBe(50);

		const updated50 = await app.vault.read(app.vault.getFileByPath('Docs/Note-50.md')!);
		const untouched54 = await app.vault.read(app.vault.getFileByPath('Docs/Note-54.md')!);
		expect(updated50).toBe('Status: ready-item\n');
		expect(untouched54).toBe('Status: draft-item\n');
	});

	it('skips files modified externally after preview and reports them cleanly', async () => {
		const { app, plugin, modals } = await setupPlugin(
			{
				'Notes/Clean.md': 'hello old\n',
				'Notes/Stale.md': 'hello old\n',
			},
			false,
		);
		plugin.openReplaceModal();
		const modal = modals[0] as unknown as VaultReplaceModal;
		setInputValue(modal.contentEl.querySelector<HTMLInputElement>('.vgr-find-input')!, 'old');
		setInputValue(modal.contentEl.querySelector<HTMLInputElement>('.vgr-replace-input')!, 'new');
		await modal.runPreview();

		// Simulate external edit after preview
		await app.vault.modify(app.vault.getFileByPath('Notes/Stale.md')!, 'hello old plus external edit\n');

		const res = await modal.runApply();
		expect(res?.filesUpdated).toBe(1);
		expect(res?.filesSkipped).toBe(1);
		expect(await app.vault.read(app.vault.getFileByPath('Notes/Clean.md')!)).toBe('hello new\n');
		expect(await app.vault.read(app.vault.getFileByPath('Notes/Stale.md')!)).toBe(
			'hello old plus external edit\n',
		);
		expect(modal.contentEl.textContent).toContain('Notes/Stale.md: skipped (File changed after preview)');
	});

	it('displays contextual Pro upgrade cards for regex, scope, diff, presets, and undo surfaces in Free mode', async () => {
		const { plugin, modals, notices } = await setupPlugin({ 'Notes/A.md': 'test' }, false);
		plugin.openReplaceModal();
		const modal = modals[0] as unknown as VaultReplaceModal;
		const el = modal.contentEl;

		const expectSurface = (surface: string) => {
			const link = el.querySelector<HTMLAnchorElement>('.vgr-upgrade-card .vgr-upgrade-link');
			expect(link?.getAttribute('href')).toBe(
				`https://notemods.com/pro/go?p=vault-global-replace&s=${surface}`,
			);
		};

		toggleCheckbox(el.querySelector<HTMLInputElement>('input[data-toggle="regex"]')!, true);
		expectSurface('regex');

		toggleCheckbox(el.querySelector<HTMLInputElement>('input[data-toggle="scope"]')!, true);
		expectSurface('scope');

		toggleCheckbox(el.querySelector<HTMLInputElement>('input[data-toggle="diff"]')!, true);
		expectSurface('diff');

		el.querySelector<HTMLButtonElement>('button[data-action="pro-presets"]')!.click();
		expectSurface('presets');

		el.querySelector<HTMLButtonElement>('button[data-action="undo"]')!.click();
		expectSurface('undo');

		// Command-level Pro gates emit Pro notices without altering notes
		expect(await plugin.undoLastBatch()).toBeNull();
		expect(notices.some((n) => n.includes('One-click batch undo is a Pro feature.'))).toBe(true);
	});
});

describe('Pro tier regex capture groups, scope filters, side-by-side diffs, presets, and atomic undo', () => {
	it('runs regex capture groups with scope filters, renders side-by-side diffs, and undoes atomically with conflict detection', async () => {
		const origLaunch = '---\nstatus: review\ntags: [active]\n---\n# Launch\nShip on 2026/11/30.\n';
		const origApi = '---\nstatus: review\ntags: [active]\n---\n# API\nFreeze on 2026/12/15.\n';
		const origArchive = '---\nstatus: archived\ntags: [active]\n---\n# Archive\nDone on 2024/05/01.\n';

		const { app, plugin, modals } = await setupPlugin(
			{
				'Projects/Launch.md': origLaunch,
				'Projects/API.md': origApi,
				'Projects/Archive.md': origArchive,
			},
			true,
		);

		plugin.openRegexModal();
		const modal = modals[0] as unknown as VaultReplaceModal;
		const el = modal.contentEl;

		// Verify ReDoS error banner inside modal
		setInputValue(el.querySelector<HTMLInputElement>('.vgr-find-input')!, '(a+)+$');
		await modal.runPreview();
		expect(el.querySelector('.vgr-error-banner')?.textContent).toContain('nested quantifiers');

		// Set valid capture-group regex and scope filters
		setInputValue(el.querySelector<HTMLInputElement>('.vgr-find-input')!, '(\\d{4})/(\\d{2})/(\\d{2})');
		setInputValue(el.querySelector<HTMLInputElement>('.vgr-replace-input')!, '$1-$2-$3');

		toggleCheckbox(el.querySelector<HTMLInputElement>('input[data-toggle="scope"]')!, true);
		setInputValue(el.querySelector<HTMLInputElement>('.vgr-scope-folder')!, 'Projects');
		setInputValue(el.querySelector<HTMLInputElement>('.vgr-scope-tag')!, '#active');
		setInputValue(el.querySelector<HTMLInputElement>('.vgr-scope-frontmatter')!, 'status=review');

		toggleCheckbox(el.querySelector<HTMLInputElement>('input[data-toggle="diff"]')!, true);

		const plan = await modal.runPreview();
		expect(plan?.files.map((f) => f.path)).toEqual(['Projects/API.md', 'Projects/Launch.md']);

		// Side-by-side diff grid renders inside horizontal scroll wrapper with original vs replaced lines
		expect(el.querySelector('.vgr-diff-scroll > .vgr-diff-grid')).not.toBeNull();
		const diffText = el.querySelector('.vgr-diff-grid')?.textContent ?? '';
		expect(diffText).toContain('Freeze on 2026/12/15.');
		expect(diffText).toContain('Freeze on 2026-12-15.');

		const applied = await modal.runApply();
		expect(applied?.filesUpdated).toBe(2);
		expect(plugin.undoStack.size()).toBe(1);

		expect(await app.vault.read(app.vault.getFileByPath('Projects/Launch.md')!)).toContain(
			'Ship on 2026-11-30.',
		);
		expect(await app.vault.read(app.vault.getFileByPath('Projects/Archive.md')!)).toBe(origArchive);

		// Edit Projects/API.md externally after batch; undo must restore Launch.md and skip API.md
		const apiEdited = `${await app.vault.read(app.vault.getFileByPath('Projects/API.md')!)}\nPost-batch note.\n`;
		await app.vault.modify(app.vault.getFileByPath('Projects/API.md')!, apiEdited);

		const undoRes = await modal.runUndo();
		expect(undoRes?.restored).toBe(1);
		expect(undoRes?.conflicts).toBe(1);
		expect(await app.vault.read(app.vault.getFileByPath('Projects/Launch.md')!)).toBe(origLaunch);
		expect(await app.vault.read(app.vault.getFileByPath('Projects/API.md')!)).toBe(apiEdited);
	});

	it('saves, loads, and deletes presets across modal sessions', async () => {
		const { plugin, modals } = await setupPlugin({ 'Projects/Note.md': 'v1' }, true);

		const saved = await plugin.savePreset({
			id: 'preset-iso',
			name: 'ISO dates',
			query: {
				find: '(\\d{4})/(\\d{2})/(\\d{2})',
				replaceWith: '$1-$2-$3',
				caseSensitive: false,
				wholeWord: false,
				useRegex: true,
			},
			scope: {
				folderPrefix: 'Projects',
				tag: '#active',
				frontmatterFilter: 'status=review',
			},
		});
		expect(saved).toBe(true);
		expect(plugin.settings.presets).toHaveLength(1);

		// Open PresetsModal and load preset into VaultReplaceModal
		plugin.openPresetsModal();
		const presetsModal = modals[0] as unknown as PresetsModal;
		expect(presetsModal.contentEl.textContent).toContain('ISO dates');
		const loadBtn = Array.from(presetsModal.contentEl.querySelectorAll('button')).find(
			(b) => b.textContent === 'Load',
		)!;
		loadBtn.click();

		expect(modals).toHaveLength(2);
		const replaceModal = modals[1] as unknown as VaultReplaceModal;
		expect(replaceModal.query.find).toBe('(\\d{4})/(\\d{2})/(\\d{2})');
		expect(replaceModal.scopeFilter.folderPrefix).toBe('Projects');

		expect(await plugin.deletePreset('preset-iso')).toBe(true);
		expect(plugin.settings.presets).toEqual([]);
	});

	it('keeps a loaded or saved second preset selected in the dropdown and deletes the selected preset', async () => {
		const { plugin, modals } = await setupPlugin({ 'Projects/Note.md': 'alpha beta' }, true);

		await plugin.savePreset({
			id: 'preset-one',
			name: 'First preset',
			query: {
				find: 'alpha',
				replaceWith: 'ALPHA',
				caseSensitive: true,
				wholeWord: true,
				useRegex: false,
			},
			scope: { folderPrefix: '', tag: '', frontmatterFilter: '' },
		});

		const modal = plugin.openReplaceModal();
		expect(modals).toHaveLength(1);
		const el = modal.contentEl;

		setInputValue(el.querySelector<HTMLInputElement>('.vgr-find-input')!, 'beta');
		setInputValue(el.querySelector<HTMLInputElement>('.vgr-replace-input')!, 'BETA');
		setInputValue(el.querySelector<HTMLInputElement>('.vgr-preset-name-input')!, 'Second preset');
		el.querySelector<HTMLButtonElement>('button[data-action="save-preset"]')!.click();

		for (let i = 0; i < 6; i++) {
			await Promise.resolve();
		}
		expect(plugin.settings.presets).toHaveLength(2);
		const secondPresetId = plugin.settings.presets[1]!.id;
		const selectAfterSave = el.querySelector<HTMLSelectElement>('.vgr-preset-select')!;
		expect(selectAfterSave.value).toBe(secondPresetId);

		// Mutate query, keep second preset selected in dropdown, and click Load preset
		setInputValue(el.querySelector<HTMLInputElement>('.vgr-find-input')!, 'temporary');
		const selectBeforeLoad = el.querySelector<HTMLSelectElement>('.vgr-preset-select')!;
		selectBeforeLoad.value = secondPresetId;
		selectBeforeLoad.dispatchEvent(new Event('change'));
		el.querySelector<HTMLButtonElement>('button[data-action="load-preset"]')!.click();

		expect(modal.query.find).toBe('beta');
		expect(modal.query.replaceWith).toBe('BETA');
		expect(el.querySelector<HTMLSelectElement>('.vgr-preset-select')!.value).toBe(secondPresetId);

		// Click Delete preset while second preset is selected
		el.querySelector<HTMLButtonElement>('button[data-action="delete-preset"]')!.click();
		for (let i = 0; i < 6; i++) {
			await Promise.resolve();
		}
		expect(plugin.settings.presets.map((p) => p.name)).toEqual(['First preset']);
		expect(el.querySelector<HTMLSelectElement>('.vgr-preset-select')!.value).toBe('preset-one');
	});

	it('validates preset name, find, and replaceWith length limits before saving', async () => {
		const { plugin, notices } = await setupPlugin({}, true);
		const baseScope = { folderPrefix: '', tag: '', frontmatterFilter: '' };
		const baseQuery = {
			find: 'valid',
			replaceWith: 'ok',
			caseSensitive: false,
			wholeWord: false,
			useRegex: false,
		};

		expect(
			await plugin.savePreset({ name: '   ', query: baseQuery, scope: baseScope }),
		).toBe(false);
		expect(notices[notices.length - 1]).toContain('empty');

		expect(
			await plugin.savePreset({ name: 'x'.repeat(121), query: baseQuery, scope: baseScope }),
		).toBe(false);
		expect(notices[notices.length - 1]).toContain('120');

		expect(
			await plugin.savePreset({
				name: 'Empty find',
				query: { ...baseQuery, find: '' },
				scope: baseScope,
			}),
		).toBe(false);
		expect(notices[notices.length - 1]).toContain('empty');

		expect(
			await plugin.savePreset({
				name: 'Long find',
				query: { ...baseQuery, find: 'f'.repeat(501) },
				scope: baseScope,
			}),
		).toBe(false);
		expect(notices[notices.length - 1]).toContain('500');

		expect(
			await plugin.savePreset({
				name: 'Long replace',
				query: { ...baseQuery, replaceWith: 'r'.repeat(2001) },
				scope: baseScope,
			}),
		).toBe(false);
		expect(notices[notices.length - 1]).toContain('2000');

		expect(plugin.settings.presets).toEqual([]);
		expect(notices.some((n) => n.includes('Saved preset'))).toBe(false);

		// Boundary lengths (120 name, 500 find, 0 or 2000 replaceWith) succeed
		expect(
			await plugin.savePreset({
				name: 'n'.repeat(120),
				query: { ...baseQuery, find: 'f'.repeat(500), replaceWith: '' },
				scope: baseScope,
			}),
		).toBe(true);
		expect(plugin.settings.presets).toHaveLength(1);
		expect(plugin.settings.presets[0]?.query.find).toHaveLength(500);
		expect(plugin.settings.presets[0]?.query.replaceWith).toBe('');
	});

	it('clears stale Pro preview plans and selections when downgrading from Pro to Free', async () => {
		const files: Record<string, string> = {};
		for (let i = 1; i <= 55; i++) {
			files[`Notes/Item-${String(i).padStart(2, '0')}.md`] = 'date: 2026/11/30\n';
		}
		const { app, plugin, proStub } = await setupPlugin(files, true);

		const modal = plugin.openRegexModal();
		setInputValue(modal.contentEl.querySelector<HTMLInputElement>('.vgr-find-input')!, '(\\d{4})/(\\d{2})/(\\d{2})');
		setInputValue(modal.contentEl.querySelector<HTMLInputElement>('.vgr-replace-input')!, '$1-$2-$3');
		const proPlan = await modal.runPreview();
		expect(proPlan?.files).toHaveLength(55);
		expect(modal.plan).not.toBeNull();
		expect(modal.selectedFiles.size).toBe(55);
		expect(modal.contentEl.querySelectorAll('.vgr-file-card')).toHaveLength(55);

		// Downgrade to Free while modal is open
		proStub.signOut();

		expect(modal.plan).toBeNull();
		expect(modal.selectedFiles.size).toBe(0);
		expect(modal.selectedMatches.size).toBe(0);
		expect(modal.query.useRegex).toBe(false);
		expect(modal.contentEl.querySelectorAll('.vgr-file-card')).toHaveLength(0);
		expect(modal.contentEl.querySelector<HTMLButtonElement>('button[data-action="apply"]')?.disabled).toBe(true);
		expect(await modal.runApply()).toBeNull();
		expect(await app.vault.read(app.vault.getFileByPath('Notes/Item-01.md')!)).toBe('date: 2026/11/30\n');
	});

	it('continues scanning when a file fails cachedRead and displays an error banner if preview throws', async () => {
		const { app, plugin } = await setupPlugin(
			{
				'Notes/Broken.md': 'legacy text\n',
				'Notes/Healthy.md': 'legacy text\n',
			},
			false,
		);

		const origCachedRead = app.vault.cachedRead.bind(app.vault);
		vi.spyOn(app.vault, 'cachedRead').mockImplementation(async (file) => {
			if (file.path === 'Notes/Broken.md') {
				throw new Error('File vanished during scan');
			}
			return origCachedRead(file);
		});

		const modal = plugin.openReplaceModal();
		setInputValue(modal.contentEl.querySelector<HTMLInputElement>('.vgr-find-input')!, 'legacy');
		setInputValue(modal.contentEl.querySelector<HTMLInputElement>('.vgr-replace-input')!, 'modern');

		const plan = await modal.runPreview();
		expect(plan?.files.map((f) => f.path)).toEqual(['Notes/Healthy.md']);
		expect(modal.contentEl.querySelector('.vgr-loading')).toBeNull();

		// Unexpected error inside buildPreview shows error banner instead of hanging on "Scanning notes..."
		vi.spyOn(plugin, 'buildPreview').mockRejectedValueOnce(new Error('Unexpected scan failure'));
		const failedPlan = await modal.runPreview();
		expect(failedPlan).toBeNull();
		expect(modal.contentEl.querySelector('.vgr-loading')).toBeNull();
		expect(modal.contentEl.querySelector('.vgr-error-banner')?.textContent).toContain(
			'Unexpected scan failure',
		);
	});

	it('continues restoring remaining files in undoLastBatch when one file throws during restore', async () => {
		const { app, plugin } = await setupPlugin(
			{
				'Notes/First.md': 'status: old\n',
				'Notes/Second.md': 'status: old\n',
			},
			true,
		);

		const modal = plugin.openReplaceModal();
		setInputValue(modal.contentEl.querySelector<HTMLInputElement>('.vgr-find-input')!, 'old');
		setInputValue(modal.contentEl.querySelector<HTMLInputElement>('.vgr-replace-input')!, 'new');
		await modal.runPreview();
		const applied = await modal.runApply();
		expect(applied?.filesUpdated).toBe(2);

		const origProcess = app.vault.process.bind(app.vault);
		vi.spyOn(app.vault, 'process').mockImplementation(async (file, fn) => {
			if (file.path === 'Notes/First.md') {
				throw new Error('Disk write error on First.md');
			}
			return origProcess(file, fn);
		});

		const undoRes = await plugin.undoLastBatch();
		expect(undoRes).not.toBeNull();
		expect(undoRes?.restored).toBe(1);
		expect(undoRes?.conflicts).toBe(1);
		expect(undoRes?.outcomes).toEqual([
			{
				path: 'Notes/First.md',
				status: 'conflict',
				reason: 'Disk write error on First.md',
			},
			{
				path: 'Notes/Second.md',
				status: 'restored',
			},
		]);
		expect(await app.vault.read(app.vault.getFileByPath('Notes/First.md')!)).toBe('status: new\n');
		expect(await app.vault.read(app.vault.getFileByPath('Notes/Second.md')!)).toBe('status: old\n');
	});
});

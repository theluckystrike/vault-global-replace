import { browser, expect } from '@wdio/globals';
import { obsidianPage } from 'wdio-obsidian-service';
import { pluginId, reloadPlugin } from './load';

async function setPro(on: boolean): Promise<void> {
	await browser.executeObsidian(
		async ({ app }, id, value) => {
			interface Pro {
				opts: { http: unknown };
				refreshNow(): Promise<void>;
				signOut(): void;
			}
			const p = (app as unknown as { plugins: { plugins: Record<string, { pro: Pro }> } }).plugins
				.plugins[id]!;
			if (!value) {
				p.pro.signOut();
				return;
			}
			const reply = {
				status: 200,
				json: {
					data: {
						viewer: { login: 'demo-reader' },
						user: {
							sponsorshipForViewerAsSponsor: {
								isActive: true,
								isOneTimePayment: false,
								tier: { name: '$5 a month', monthlyPriceInCents: 500 },
							},
						},
					},
				},
			};
			p.pro.opts.http = () => Promise.resolve(reply);
			app.secretStorage.setSecret(`${id}-github-token`, `gho_${'0'.repeat(36)}`);
			await p.pro.refreshNow();
		},
		pluginId,
		on,
	);
}

async function closeReplaceModal(): Promise<void> {
	const open = await browser.$('.modal.vgr-modal').isExisting();
	if (!open) return;
	await browser.keys('Escape');
	const gone = await browser
		.$('.modal.vgr-modal')
		.waitForExist({ timeout: 3000, reverse: true })
		.catch(() => false);
	if (!gone) {
		await browser.$('.modal.vgr-modal .modal-close-button').click();
		await browser.$('.modal.vgr-modal').waitForExist({ timeout: 5000, reverse: true });
	}
}

describe(`${pluginId} end-to-end tests`, function () {
	it('is enabled and reloads with no console errors', async function () {
		const state = await reloadPlugin(pluginId);
		expect(state).toEqual({ enabled: true, reloaded: true, errors: [] });
	});

	it('runs Free find and replace preview, honors per-match checkbox deselection, and writes atomically via vault.process', async function () {
		await setPro(false);
		const notePath = 'E2E/FreeTarget.md';
		const untouchPath = 'E2E/FreeUntouched.md';
		await obsidianPage.write(
			notePath,
			'# Free replace test\nFirst old_token and second old_token on one line.\n',
		);
		await obsidianPage.write(untouchPath, '# Untouched\nKeep old_token here.\n');

		await browser.executeObsidianCommand(`${pluginId}:find-and-replace`);
		await browser.$('.modal.vgr-modal').waitForExist({ timeout: 5000 });

		await browser.execute(() => {
			const modal = document.querySelector('.modal.vgr-modal');
			if (!modal) return;
			const findInput = modal.querySelector<HTMLInputElement>('.vgr-find-input');
			const replaceInput = modal.querySelector<HTMLInputElement>('.vgr-replace-input');
			const wordCb = modal.querySelector<HTMLInputElement>('input[data-toggle="whole-word"]');
			if (findInput) {
				findInput.value = 'old_token';
				findInput.dispatchEvent(new Event('input'));
			}
			if (replaceInput) {
				replaceInput.value = 'new_token';
				replaceInput.dispatchEvent(new Event('input'));
			}
			if (wordCb && !wordCb.checked) {
				wordCb.checked = true;
				wordCb.dispatchEvent(new Event('change'));
			}
			modal.querySelector<HTMLButtonElement>('button[data-action="preview"]')?.click();
		});

		await browser.waitUntil(
			async () =>
				browser.execute(() =>
					(document.querySelector('.modal.vgr-modal .vgr-summary')?.textContent ?? '').includes(
						'E2E/FreeTarget.md',
					) ||
					Boolean(
						document.querySelector(
							'.modal.vgr-modal [data-file-card="E2E/FreeTarget.md"]',
						),
					),
				),
			{ timeout: 5000, timeoutMsg: 'expected preview list to include E2E/FreeTarget.md' },
		);

		// Uncheck E2E/FreeUntouched.md per-file checkbox and first match of E2E/FreeTarget.md
		await browser.execute(() => {
			const modal = document.querySelector('.modal.vgr-modal');
			if (!modal) return;
			const untouchCb = modal.querySelector<HTMLInputElement>(
				'input[data-file="E2E/FreeUntouched.md"]',
			);
			if (untouchCb && untouchCb.checked) {
				untouchCb.checked = false;
				untouchCb.dispatchEvent(new Event('change'));
			}
			const matches = modal.querySelectorAll<HTMLInputElement>(
				'[data-file-card="E2E/FreeTarget.md"] input[data-match]',
			);
			if (matches[0] && matches[0].checked) {
				matches[0].checked = false;
				matches[0].dispatchEvent(new Event('change'));
			}
			modal.querySelector<HTMLButtonElement>('button[data-action="apply"]')?.click();
		});

		await browser.waitUntil(
			async () =>
				browser.execute(() =>
					(
						document.querySelector('.modal.vgr-modal .vgr-result-summary')?.textContent ?? ''
					).includes('Updated 1 file'),
				),
			{ timeout: 5000, timeoutMsg: 'expected result summary to confirm 1 updated file' },
		);

		expect(await obsidianPage.read(notePath)).toBe(
			'# Free replace test\nFirst old_token and second new_token on one line.\n',
		);
		expect(await obsidianPage.read(untouchPath)).toBe('# Untouched\nKeep old_token here.\n');
		await closeReplaceModal();
	});

	it('runs Pro regex capture groups with scope filters, side-by-side diff preview, and 1-click atomic undo', async function () {
		await setPro(true);
		const matchPath = 'E2EScope/ActiveNote.md';
		const outOfScopePath = 'E2EScope/DraftNote.md';
		const origMatch = '---\nstatus: review\ntags:\n  - release\n---\n# Release plan\nTarget date: 2026/11/30.\n';
		const origDraft = '---\nstatus: draft\ntags:\n  - release\n---\n# Draft plan\nTarget date: 2026/11/30.\n';
		await obsidianPage.write(matchPath, origMatch);
		await obsidianPage.write(outOfScopePath, origDraft);

		await browser.executeObsidianCommand(`${pluginId}:regex-find-and-replace`);
		await browser.$('.modal.vgr-modal').waitForExist({ timeout: 5000 });

		await browser.execute(() => {
			const modal = document.querySelector('.modal.vgr-modal');
			if (!modal) return;
			const findInput = modal.querySelector<HTMLInputElement>('.vgr-find-input');
			const replaceInput = modal.querySelector<HTMLInputElement>('.vgr-replace-input');
			const scopeCb = modal.querySelector<HTMLInputElement>('input[data-toggle="scope"]');
			const diffCb = modal.querySelector<HTMLInputElement>('input[data-toggle="diff"]');
			if (findInput) {
				findInput.value = '(\\d{4})/(\\d{2})/(\\d{2})';
				findInput.dispatchEvent(new Event('input'));
			}
			if (replaceInput) {
				replaceInput.value = '$1-$2-$3';
				replaceInput.dispatchEvent(new Event('input'));
			}
			if (scopeCb && !scopeCb.checked) {
				scopeCb.checked = true;
				scopeCb.dispatchEvent(new Event('change'));
			}
			const folderInput = modal.querySelector<HTMLInputElement>('.vgr-scope-folder');
			const tagInput = modal.querySelector<HTMLInputElement>('.vgr-scope-tag');
			const fmInput = modal.querySelector<HTMLInputElement>('.vgr-scope-frontmatter');
			if (folderInput) {
				folderInput.value = 'E2EScope';
				folderInput.dispatchEvent(new Event('input'));
			}
			if (tagInput) {
				tagInput.value = '#release';
				tagInput.dispatchEvent(new Event('input'));
			}
			if (fmInput) {
				fmInput.value = 'status=review';
				fmInput.dispatchEvent(new Event('input'));
			}
			if (diffCb && !diffCb.checked) {
				diffCb.checked = true;
				diffCb.dispatchEvent(new Event('change'));
			}
			modal.querySelector<HTMLButtonElement>('button[data-action="preview"]')?.click();
		});

		await browser.waitUntil(
			async () =>
				browser.execute(() => Boolean(document.querySelector('.modal.vgr-modal .vgr-diff-grid'))),
			{ timeout: 5000, timeoutMsg: 'expected side-by-side diff preview to render' },
		);

		const diffText = await browser.execute(
			() => document.querySelector('.modal.vgr-modal .vgr-diff-grid')?.textContent ?? '',
		);
		expect(diffText).toContain('Target date: 2026/11/30.');
		expect(diffText).toContain('Target date: 2026-11-30.');

		await browser.execute(() => {
			document
				.querySelector<HTMLButtonElement>('.modal.vgr-modal button[data-action="apply"]')
				?.click();
		});

		await browser.waitUntil(
			async () => (await obsidianPage.read(matchPath)).includes('Target date: 2026-11-30.'),
			{ timeout: 5000, timeoutMsg: 'expected Pro regex replace to update ActiveNote.md' },
		);
		expect(await obsidianPage.read(outOfScopePath)).toBe(origDraft);

		await closeReplaceModal();

		// 1-click atomic undo command restores ActiveNote.md
		await browser.executeObsidianCommand(`${pluginId}:undo-last-batch`);
		await browser.waitUntil(
			async () => (await obsidianPage.read(matchPath)) === origMatch,
			{ timeout: 5000, timeoutMsg: 'expected 1-click undo to restore original ActiveNote.md' },
		);

		await setPro(false);
	});

	it('opens the settings tab via app.setting.openTabById and renders controls and Pro section cleanly', async function () {
		const settingsCheck = await browser.executeObsidian(async ({ app }, id) => {
			interface SettingApi {
				open(): void;
				openTabById(tabId: string): void;
				close(): void;
			}
			const setting = (app as unknown as { setting: SettingApi }).setting;
			const errors: string[] = [];
			const originalError = console.error;
			console.error = (...args: unknown[]) => {
				errors.push(args.map(String).join(' '));
				originalError(...args);
			};
			try {
				setting.open();
				setting.openTabById(id);
				await new Promise((r) => setTimeout(r, 350));
				const content = activeDocument.querySelector<HTMLElement>(
					'.modal.mod-settings .vertical-tab-content, .vertical-tab-content',
				);
				const text = content?.textContent ?? '';
				const controls =
					content?.querySelectorAll('input, select, button, .checkbox-container').length ?? 0;
				return {
					hasContent: Boolean(content),
					hasCaseSetting: text.includes('Default case sensitivity'),
					hasWholeWordSetting: text.includes('Default whole-word matching'),
					hasDiffSetting: text.includes('Diff context lines'),
					hasProSection: text.includes('Pro') && text.includes('What Pro adds'),
					controlsCount: controls,
					errors,
				};
			} finally {
				console.error = originalError;
				setting.close();
			}
		}, pluginId);

		expect(settingsCheck.hasContent).toBe(true);
		expect(settingsCheck.hasCaseSetting).toBe(true);
		expect(settingsCheck.hasWholeWordSetting).toBe(true);
		expect(settingsCheck.hasDiffSetting).toBe(true);
		expect(settingsCheck.hasProSection).toBe(true);
		expect(settingsCheck.controlsCount).toBeGreaterThanOrEqual(4);
		expect(settingsCheck.errors).toEqual([]);
	});
});

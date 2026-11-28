import { type App, Modal, Notice } from 'obsidian';
import {
	FREE_FILE_LIMIT,
	applySelectedMatches,
	buildSideBySideDiff,
	hasScopeFilter,
} from './engine';
import type VaultGlobalReplacePlugin from './main';
import { onProChange, proUpgradeUrl } from './pro';
import type {
	BatchApplyResult,
	FileReplacePlan,
	ProUpgradeSurface,
	ReplacePreset,
	ReplaceQuery,
	ScopeFilter,
	UndoBatchResult,
	VaultReplacePlanSuccess,
} from './types';

export function renderUpgradeCard(
	container: HTMLElement,
	plugin: VaultGlobalReplacePlugin,
	surface: ProUpgradeSurface,
	headline: string,
	detail: string,
): HTMLElement {
	container.empty();
	const card = container.createDiv({ cls: 'vgr-upgrade-card', attr: { 'data-surface': surface } });
	card.createDiv({ text: headline, cls: 'vgr-upgrade-title' });
	card.createEl('p', { text: detail, cls: 'vgr-upgrade-desc' });
	const actions = card.createDiv({ cls: 'vgr-upgrade-actions' });

	const link = actions.createEl('a', {
		text: 'Upgrade to Pro',
		href: proUpgradeUrl(surface),
		cls: 'vgr-upgrade-link',
	});
	link.setAttr('target', '_blank');
	link.setAttr('rel', 'noopener noreferrer');

	const whatProBtn = actions.createEl('button', {
		text: 'What Pro adds',
		cls: 'vgr-whatpro-btn',
		attr: { type: 'button' },
	});
	whatProBtn.addEventListener('click', () => {
		plugin.openWhatPro();
	});
	return card;
}

export interface ReplaceModalInit {
	initialRegex?: boolean;
	initialUpgradeSurface?: ProUpgradeSurface;
	preset?: ReplacePreset;
}

export class VaultReplaceModal extends Modal {
	private readonly plugin: VaultGlobalReplacePlugin;
	query: ReplaceQuery;
	scopeFilter: ScopeFilter;
	showScopePanel = false;
	showSideBySideDiff = false;

	plan: VaultReplacePlanSuccess | null = null;
	lastApplyResult: BatchApplyResult | null = null;
	lastUndoResult: UndoBatchResult | null = null;
	selectedPresetId = '';
	readonly selectedFiles = new Set<string>();
	readonly selectedMatches = new Set<string>();

	private isOpen = false;
	private isApplying = false;
	private wasPro = false;
	private previewSerial = 0;
	private offPro: (() => void) | null = null;
	private initialUpgradeSurface: ProUpgradeSurface | null = null;

	private upgradeBannerEl: HTMLElement | null = null;
	private errorBannerEl: HTMLElement | null = null;
	private previewContainerEl: HTMLElement | null = null;
	private resultContainerEl: HTMLElement | null = null;
	private summaryEl: HTMLElement | null = null;
	private applyBtn: HTMLButtonElement | null = null;
	private undoBtn: HTMLButtonElement | null = null;
	private selectAllBtn: HTMLButtonElement | null = null;
	private selectNoneBtn: HTMLButtonElement | null = null;

	constructor(app: App, plugin: VaultGlobalReplacePlugin, init: ReplaceModalInit = {}) {
		super(app);
		this.plugin = plugin;
		this.wasPro = plugin.isProActive();
		if (init.preset) {
			this.query = { ...init.preset.query };
			this.scopeFilter = { ...init.preset.scope };
			this.showScopePanel = hasScopeFilter(this.scopeFilter);
			this.selectedPresetId = init.preset.id;
		} else {
			this.query = {
				find: '',
				replaceWith: '',
				caseSensitive: plugin.settings.defaultCaseSensitive,
				wholeWord: plugin.settings.defaultWholeWord,
				useRegex: Boolean(init.initialRegex && plugin.isProActive()),
			};
			this.scopeFilter = {
				folderPrefix: '',
				tag: '',
				frontmatterFilter: '',
			};
		}
		this.initialUpgradeSurface = init.initialUpgradeSurface ?? null;
	}

	onOpen(): void {
		this.isOpen = true;
		this.wasPro = this.plugin.isProActive();
		this.modalEl.addClass('vgr-modal');
		this.setTitle('Find and replace across notes');
		this.offPro = onProChange(() => {
			const nowPro = this.plugin.isProActive();
			if ((this.wasPro && !nowPro) || (!this.wasPro && nowPro && this.plan?.cappedByFreeLimit)) {
				this.invalidatePreview();
			}
			this.wasPro = nowPro;
			if (this.isOpen) this.renderForm();
		});
		this.renderForm();
		if (this.initialUpgradeSurface && !this.plugin.isProActive()) {
			this.showSurfaceUpgrade(this.initialUpgradeSurface);
			this.initialUpgradeSurface = null;
		}
	}

	onClose(): void {
		this.isOpen = false;
		this.previewSerial += 1;
		this.offPro?.();
		this.offPro = null;
		this.contentEl.empty();
	}

	private invalidatePreview(): void {
		this.previewSerial += 1;
		this.plan = null;
		this.lastApplyResult = null;
		this.selectedFiles.clear();
		this.selectedMatches.clear();
		this.errorBannerEl?.empty();
		this.previewContainerEl?.empty();
		this.resultContainerEl?.empty();
		this.syncActionButtons();
	}

	private showError(message: string): void {
		if (!this.errorBannerEl) return;
		this.errorBannerEl.empty();
		this.errorBannerEl.createDiv({ cls: 'vgr-error-banner', text: message });
	}

	showSurfaceUpgrade(surface: ProUpgradeSurface): void {
		if (!this.upgradeBannerEl) return;
		const copy: Record<ProUpgradeSurface, { headline: string; detail: string }> = {
			'free-limit': {
				headline: `Free tier previews up to ${FREE_FILE_LIMIT} matching files per run`,
				detail: 'Upgrade to Pro to search and replace across unlimited matching notes in your entire vault.',
			},
			regex: {
				headline: 'Regular expressions and capture groups are a Pro feature',
				detail: 'Match patterns with $1, $2, $&, and named capture groups, protected by static and runtime ReDoS guards.',
			},
			scope: {
				headline: 'Folder, tag, and frontmatter scope filters are a Pro feature',
				detail: 'Restrict replacements to a folder prefix, #tag, or frontmatter property (key or key=value).',
			},
			diff: {
				headline: 'Side-by-side line diff preview is a Pro feature',
				detail: 'Compare original and replaced lines side by side with line numbers for every selected note.',
			},
			presets: {
				headline: 'Saved find and replace presets are a Pro feature',
				detail: 'Save recurring search queries, flags, and scope filters as reusable one-click presets.',
			},
			undo: {
				headline: 'One-click atomic batch undo is a Pro feature',
				detail: 'Restore all notes from the previous batch atomically while skipping any file edited afterward.',
			},
			settings: {
				headline: 'Unlock all Pro automation tools',
				detail: 'Get unlimited vault batches, regex capture groups, scope filters, side-by-side diffs, presets, and batch undo.',
			},
		};
		const chosen = copy[surface];
		renderUpgradeCard(this.upgradeBannerEl, this.plugin, surface, chosen.headline, chosen.detail);
	}

	renderForm(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('vgr-content');

		const pro = this.plugin.isProActive();
		if (!pro) {
			const hadProState =
				this.wasPro ||
				this.query.useRegex ||
				hasScopeFilter(this.scopeFilter) ||
				(this.plan !== null &&
					(this.plan.files.length > FREE_FILE_LIMIT ||
						(this.plan.totalMatchingFiles > FREE_FILE_LIMIT && !this.plan.cappedByFreeLimit)));
			this.wasPro = false;
			this.query.useRegex = false;
			this.showScopePanel = false;
			this.showSideBySideDiff = false;
			this.scopeFilter = { folderPrefix: '', tag: '', frontmatterFilter: '' };
			if (hadProState) {
				this.previewSerial += 1;
				this.plan = null;
				this.selectedFiles.clear();
				this.selectedMatches.clear();
			}
		} else {
			this.wasPro = true;
		}

		contentEl.createEl('p', {
			cls: 'vgr-subtitle',
			text: pro
				? 'Preview every match across your vault, toggle individual files or matches, and write atomically.'
				: `Preview plain-text matches across up to ${FREE_FILE_LIMIT} matching notes per run, toggle files or matches, and write atomically.`,
		});

		this.renderPresetsBar(contentEl, pro);

		const form = contentEl.createDiv({ cls: 'vgr-form' });

		// Find row
		const findRow = form.createDiv({ cls: 'vgr-field-row' });
		findRow.createEl('label', { text: 'Find', cls: 'vgr-label', attr: { for: 'vgr-find-input' } });
		const findInput = findRow.createEl('input', {
			type: 'text',
			cls: 'vgr-find-input',
			placeholder: this.query.useRegex ? 'Regular expression pattern' : 'Text to find',
			attr: { id: 'vgr-find-input' },
		});
		findInput.value = this.query.find;
		findInput.addEventListener('input', () => {
			this.query.find = findInput.value;
			this.invalidatePreview();
		});

		// Replace row
		const replaceRow = form.createDiv({ cls: 'vgr-field-row' });
		replaceRow.createEl('label', { text: 'Replace with', cls: 'vgr-label', attr: { for: 'vgr-replace-input' } });
		const replaceInput = replaceRow.createEl('input', {
			type: 'text',
			cls: 'vgr-replace-input',
			placeholder: this.query.useRegex
				? 'Replacement text ($1, $2, $& supported)'
				: 'Replacement text (leave empty to delete matched text)',
			attr: { id: 'vgr-replace-input' },
		});
		replaceInput.value = this.query.replaceWith;
		replaceInput.addEventListener('input', () => {
			this.query.replaceWith = replaceInput.value;
			this.invalidatePreview();
		});

		// Toggles row
		const togglesRow = form.createDiv({ cls: 'vgr-toggles-row' });

		const caseLabel = togglesRow.createEl('label', { cls: 'vgr-toggle-chip' });
		const caseCb = caseLabel.createEl('input', {
			type: 'checkbox',
			attr: { 'data-toggle': 'case-sensitive' },
		});
		caseCb.checked = this.query.caseSensitive;
		caseLabel.createSpan({ text: 'Case sensitive' });
		caseCb.addEventListener('change', () => {
			this.query.caseSensitive = caseCb.checked;
			this.invalidatePreview();
		});

		const wordLabel = togglesRow.createEl('label', { cls: 'vgr-toggle-chip' });
		const wordCb = wordLabel.createEl('input', {
			type: 'checkbox',
			attr: { 'data-toggle': 'whole-word' },
		});
		wordCb.checked = this.query.wholeWord;
		wordLabel.createSpan({ text: 'Whole word' });
		wordCb.addEventListener('change', () => {
			this.query.wholeWord = wordCb.checked;
			this.invalidatePreview();
		});

		const regexLabel = togglesRow.createEl('label', { cls: 'vgr-toggle-chip' });
		const regexCb = regexLabel.createEl('input', {
			type: 'checkbox',
			attr: { 'data-toggle': 'regex' },
		});
		regexCb.checked = pro && this.query.useRegex;
		regexLabel.createSpan({ text: pro ? 'Regular expression' : 'Regular expression (Pro)' });
		regexCb.addEventListener('change', () => {
			if (!this.plugin.isProActive()) {
				regexCb.checked = false;
				this.showSurfaceUpgrade('regex');
				return;
			}
			this.query.useRegex = regexCb.checked;
			findInput.placeholder = this.query.useRegex ? 'Regular expression pattern' : 'Text to find';
			replaceInput.placeholder = this.query.useRegex
				? 'Replacement text ($1, $2, $& supported)'
				: 'Replacement text (leave empty to delete matched text)';
			this.invalidatePreview();
		});

		const scopeLabel = togglesRow.createEl('label', { cls: 'vgr-toggle-chip' });
		const scopeCb = scopeLabel.createEl('input', {
			type: 'checkbox',
			attr: { 'data-toggle': 'scope' },
		});
		scopeCb.checked = pro && this.showScopePanel;
		scopeLabel.createSpan({ text: pro ? 'Scope filters' : 'Scope filters (Pro)' });

		const diffLabel = togglesRow.createEl('label', { cls: 'vgr-toggle-chip' });
		const diffCb = diffLabel.createEl('input', {
			type: 'checkbox',
			attr: { 'data-toggle': 'diff' },
		});
		diffCb.checked = pro && this.showSideBySideDiff;
		diffLabel.createSpan({ text: pro ? 'Side-by-side diff' : 'Side-by-side diff (Pro)' });
		diffCb.addEventListener('change', () => {
			if (!this.plugin.isProActive()) {
				diffCb.checked = false;
				this.showSurfaceUpgrade('diff');
				return;
			}
			this.showSideBySideDiff = diffCb.checked;
			if (this.plan) {
				this.renderPreviewPlan();
			}
		});

		const scopePanel = form.createDiv({ cls: 'vgr-scope-panel' });
		if (!this.showScopePanel || !pro) {
			scopePanel.hide();
		}
		this.populateScopeInputs(scopePanel);

		scopeCb.addEventListener('change', () => {
			if (!this.plugin.isProActive()) {
				scopeCb.checked = false;
				this.showSurfaceUpgrade('scope');
				return;
			}
			this.showScopePanel = scopeCb.checked;
			if (this.showScopePanel) {
				scopePanel.show();
			} else {
				this.scopeFilter = { folderPrefix: '', tag: '', frontmatterFilter: '' };
				this.populateScopeInputs(scopePanel);
				scopePanel.hide();
				this.invalidatePreview();
			}
		});

		this.upgradeBannerEl = contentEl.createDiv({ cls: 'vgr-upgrade-slot' });
		this.errorBannerEl = contentEl.createDiv({ cls: 'vgr-error-slot' });

		// Action buttons row
		const actionsRow = contentEl.createDiv({ cls: 'vgr-actions-row' });
		const previewBtn = actionsRow.createEl('button', {
			text: 'Preview matches',
			cls: 'mod-cta',
			attr: { type: 'button', 'data-action': 'preview' },
		});
		previewBtn.addEventListener('click', () => {
			void this.runPreview();
		});

		this.selectAllBtn = actionsRow.createEl('button', {
			text: 'Select all',
			attr: { type: 'button', 'data-action': 'select-all' },
		});
		this.selectAllBtn.addEventListener('click', () => {
			this.selectAllMatches(true);
		});

		this.selectNoneBtn = actionsRow.createEl('button', {
			text: 'Clear selection',
			attr: { type: 'button', 'data-action': 'select-none' },
		});
		this.selectNoneBtn.addEventListener('click', () => {
			this.selectAllMatches(false);
		});

		this.applyBtn = actionsRow.createEl('button', {
			text: 'Apply selected',
			cls: 'mod-cta',
			attr: { type: 'button', 'data-action': 'apply' },
		});
		this.applyBtn.addEventListener('click', () => {
			void this.runApply();
		});

		this.undoBtn = actionsRow.createEl('button', {
			text: this.undoButtonLabel(),
			attr: { type: 'button', 'data-action': 'undo' },
		});
		this.undoBtn.addEventListener('click', () => {
			if (!this.plugin.isProActive()) {
				this.showSurfaceUpgrade('undo');
				return;
			}
			void this.runUndo();
		});

		this.previewContainerEl = contentEl.createDiv({ cls: 'vgr-preview-container' });
		this.resultContainerEl = contentEl.createDiv({ cls: 'vgr-result-container' });

		this.syncActionButtons();
		if (this.plan) {
			this.renderPreviewPlan();
		}
		if (this.lastApplyResult) {
			this.renderApplyResult(this.lastApplyResult);
		}
	}

	private undoButtonLabel(): string {
		if (!this.plugin.isProActive()) return 'Undo last batch (Pro)';
		const count = this.plugin.undoStack.size();
		return count > 0 ? `Undo last batch (${count})` : 'Undo last batch';
	}

	private populateScopeInputs(panel: HTMLElement): void {
		panel.empty();
		const folderField = panel.createDiv({ cls: 'vgr-scope-field' });
		folderField.createEl('label', {
			text: 'Folder path prefix',
			cls: 'vgr-scope-label',
			attr: { for: 'vgr-scope-folder' },
		});
		const folderInput = folderField.createEl('input', {
			type: 'text',
			cls: 'vgr-scope-folder',
			placeholder: 'Projects/Active',
			attr: { id: 'vgr-scope-folder' },
		});
		folderInput.value = this.scopeFilter.folderPrefix;
		folderInput.addEventListener('input', () => {
			this.scopeFilter.folderPrefix = folderInput.value;
			this.invalidatePreview();
		});

		const tagField = panel.createDiv({ cls: 'vgr-scope-field' });
		tagField.createEl('label', {
			text: 'Tag filter',
			cls: 'vgr-scope-label',
			attr: { for: 'vgr-scope-tag' },
		});
		const tagInput = tagField.createEl('input', {
			type: 'text',
			cls: 'vgr-scope-tag',
			placeholder: '#project',
			attr: { id: 'vgr-scope-tag' },
		});
		tagInput.value = this.scopeFilter.tag;
		tagInput.addEventListener('input', () => {
			this.scopeFilter.tag = tagInput.value;
			this.invalidatePreview();
		});

		const fmField = panel.createDiv({ cls: 'vgr-scope-field' });
		fmField.createEl('label', {
			text: 'Frontmatter property',
			cls: 'vgr-scope-label',
			attr: { for: 'vgr-scope-frontmatter' },
		});
		const fmInput = fmField.createEl('input', {
			type: 'text',
			cls: 'vgr-scope-frontmatter',
			placeholder: 'status=draft or status',
			attr: { id: 'vgr-scope-frontmatter' },
		});
		fmInput.value = this.scopeFilter.frontmatterFilter;
		fmInput.addEventListener('input', () => {
			this.scopeFilter.frontmatterFilter = fmInput.value;
			this.invalidatePreview();
		});
	}

	private renderPresetsBar(parent: HTMLElement, pro: boolean): void {
		const bar = parent.createDiv({ cls: 'vgr-presets-bar' });
		if (!pro) {
			bar.createSpan({ text: 'Saved presets:', cls: 'vgr-presets-label' });
			const proPresetsBtn = bar.createEl('button', {
				text: 'Saved presets (Pro)',
				attr: { type: 'button', 'data-action': 'pro-presets' },
			});
			proPresetsBtn.addEventListener('click', () => {
				this.showSurfaceUpgrade('presets');
			});
			return;
		}

		const presets = this.plugin.settings.presets;
		if (!presets.some((p) => p.id === this.selectedPresetId)) {
			this.selectedPresetId = presets[0]?.id ?? '';
		}

		const select = bar.createEl('select', { cls: 'vgr-preset-select' });
		if (presets.length === 0) {
			select.createEl('option', { value: '', text: 'No saved presets' });
		} else {
			for (const p of presets) {
				select.createEl('option', { value: p.id, text: p.name });
			}
		}
		select.value = this.selectedPresetId;
		select.addEventListener('change', () => {
			this.selectedPresetId = select.value;
		});

		const loadBtn = bar.createEl('button', {
			text: 'Load preset',
			attr: { type: 'button', 'data-action': 'load-preset' },
		});
		loadBtn.disabled = presets.length === 0;
		loadBtn.addEventListener('click', (evt) => {
			evt.stopPropagation();
			const found = this.plugin.settings.presets.find((x) => x.id === this.selectedPresetId);
			if (!found) return;
			this.selectedPresetId = found.id;
			this.query = { ...found.query };
			this.scopeFilter = { ...found.scope };
			this.showScopePanel = hasScopeFilter(this.scopeFilter);
			this.invalidatePreview();
			this.renderForm();
		});

		const deleteBtn = bar.createEl('button', {
			text: 'Delete preset',
			attr: { type: 'button', 'data-action': 'delete-preset' },
		});
		deleteBtn.disabled = presets.length === 0;
		deleteBtn.addEventListener('click', (evt) => {
			evt.stopPropagation();
			if (!this.selectedPresetId) return;
			void this.plugin.deletePreset(this.selectedPresetId).then(() => {
				if (this.isOpen) this.renderForm();
			});
		});

		const nameInput = bar.createEl('input', {
			type: 'text',
			cls: 'vgr-preset-name-input',
			placeholder: 'New preset name',
		});
		const saveBtn = bar.createEl('button', {
			text: 'Save preset',
			attr: { type: 'button', 'data-action': 'save-preset' },
		});
		saveBtn.addEventListener('click', (evt) => {
			evt.stopPropagation();
			const trimmed = nameInput.value.trim();
			if (!trimmed) {
				this.showError('Enter a preset name before saving.');
				return;
			}
			void this.plugin
				.savePreset({
					name: trimmed,
					query: { ...this.query },
					scope: { ...this.scopeFilter },
				})
				.then(
					(ok) => {
						if (ok && this.isOpen) {
							const saved = this.plugin.settings.presets.find(
								(p) => p.name.toLowerCase() === trimmed.toLowerCase(),
							);
							if (saved) {
								this.selectedPresetId = saved.id;
							}
							new Notice(`Saved preset "${trimmed}".`);
							this.renderForm();
						}
					},
					(e: unknown) => {
						this.showError(e instanceof Error ? e.message : 'Could not save preset.');
					},
				);
		});
	}

	private countSelected(): { files: number; matches: number } {
		if (!this.plan) return { files: 0, matches: 0 };
		let files = 0;
		let matches = 0;
		for (const fp of this.plan.files) {
			if (!this.selectedFiles.has(fp.path)) continue;
			let inFile = 0;
			for (const m of fp.matches) {
				if (this.selectedMatches.has(m.id)) inFile += 1;
			}
			if (inFile > 0) {
				files += 1;
				matches += inFile;
			}
		}
		return { files, matches };
	}

	private syncActionButtons(): void {
		const hasPlan = this.plan !== null && this.plan.files.length > 0;
		const counts = this.countSelected();
		if (this.selectAllBtn) {
			this.selectAllBtn.disabled = !hasPlan || this.isApplying || this.lastApplyResult !== null;
		}
		if (this.selectNoneBtn) {
			this.selectNoneBtn.disabled = !hasPlan || this.isApplying || this.lastApplyResult !== null;
		}
		if (this.applyBtn) {
			this.applyBtn.disabled = !hasPlan || counts.matches === 0 || this.isApplying || this.lastApplyResult !== null;
		}
		if (this.undoBtn) {
			this.undoBtn.setText(this.undoButtonLabel());
			this.undoBtn.disabled = this.isApplying || (this.plugin.isProActive() && this.plugin.undoStack.size() === 0);
		}
		const inputs = this.contentEl.querySelectorAll<HTMLInputElement>(
			'.vgr-form input, .vgr-scope-panel input, .vgr-preview-container input[type="checkbox"]',
		);
		for (const input of Array.from(inputs)) {
			input.disabled = this.isApplying;
		}
		if (this.summaryEl && this.plan) {
			const skippedNote =
				this.plan.skippedFiles.length > 0 ? ` · ${this.plan.skippedFiles.length} skipped` : '';
			this.summaryEl.setText(
				`Selected ${counts.matches} of ${this.plan.totalMatches} matches across ${counts.files} of ${this.plan.files.length} files (${this.plan.scannedFiles} notes scanned${skippedNote}).`,
			);
		}
	}

	selectAllMatches(checked: boolean): void {
		if (!this.plan || this.isApplying) return;
		this.selectedFiles.clear();
		this.selectedMatches.clear();
		if (checked) {
			for (const fp of this.plan.files) {
				this.selectedFiles.add(fp.path);
				for (const m of fp.matches) {
					this.selectedMatches.add(m.id);
				}
			}
		}
		this.renderPreviewPlan();
	}

	async runPreview(): Promise<VaultReplacePlanSuccess | null> {
		const serial = ++this.previewSerial;
		this.plan = null;
		this.lastApplyResult = null;
		this.lastUndoResult = null;
		this.selectedFiles.clear();
		this.selectedMatches.clear();
		this.errorBannerEl?.empty();
		this.upgradeBannerEl?.empty();
		this.resultContainerEl?.empty();
		let loadingEl: HTMLElement | null = null;
		if (this.previewContainerEl) {
			this.previewContainerEl.empty();
			loadingEl = this.previewContainerEl.createEl('p', { cls: 'vgr-loading', text: 'Scanning notes...' });
		}
		this.syncActionButtons();

		try {
			const result = await this.plugin.buildPreview(this.query, this.scopeFilter, {
				shouldCancel: () => !this.isOpen || serial !== this.previewSerial,
				onProgress: (scanned, total) => {
					if (loadingEl && this.isOpen && serial === this.previewSerial) {
						loadingEl.setText(`Scanning notes (${scanned}/${total})...`);
					}
				},
			});
			if (!this.isOpen || serial !== this.previewSerial) return null;

			this.previewContainerEl?.empty();
			if (!result.ok) {
				if (result.proSurface) {
					this.showSurfaceUpgrade(result.proSurface);
				} else {
					this.showError(result.error);
				}
				this.syncActionButtons();
				return null;
			}

			this.plan = result;
			for (const fp of result.files) {
				this.selectedFiles.add(fp.path);
				for (const m of fp.matches) {
					this.selectedMatches.add(m.id);
				}
			}

			if (result.cappedByFreeLimit && this.upgradeBannerEl) {
				const word = result.omittedFileCount === 1 ? 'file was' : 'files were';
				renderUpgradeCard(
					this.upgradeBannerEl,
					this.plugin,
					'free-limit',
					`Showing first ${FREE_FILE_LIMIT} of ${result.totalMatchingFiles} matching files`,
					`${result.omittedFileCount} additional matching ${word} omitted by the ${FREE_FILE_LIMIT}-file free limit. Upgrade to Pro for unlimited vault-wide batches.`,
				);
			}

			this.renderPreviewPlan();
			return result;
		} catch (e) {
			if (!this.isOpen || serial !== this.previewSerial) return null;
			this.previewContainerEl?.empty();
			this.showError(e instanceof Error ? e.message : 'Failed to scan notes.');
			this.syncActionButtons();
			return null;
		}
	}

	private renderPreviewPlan(): void {
		const container = this.previewContainerEl;
		const plan = this.plan;
		if (!container || !plan) return;
		container.empty();

		if (plan.files.length === 0) {
			container.createDiv({
				cls: 'vgr-empty-preview',
				text: `No matches found across ${plan.scopedFiles} target notes (${plan.scannedFiles} notes scanned).`,
			});
			for (const sk of plan.skippedFiles) {
				container.createDiv({ cls: 'vgr-skip-row', text: `${sk.path}: ${sk.reason}` });
			}
			this.syncActionButtons();
			return;
		}

		this.summaryEl = container.createDiv({ cls: 'vgr-summary' });

		const list = container.createDiv({ cls: 'vgr-file-list' });
		for (const fp of plan.files) {
			this.renderFileCard(list, fp);
		}

		for (const sk of plan.skippedFiles) {
			container.createDiv({ cls: 'vgr-skip-row', text: `Skipped ${sk.path}: ${sk.reason}` });
		}

		this.syncActionButtons();
	}

	private renderFileCard(list: HTMLElement, fp: FileReplacePlan): void {
		const card = list.createDiv({ cls: 'vgr-file-card', attr: { 'data-file-card': fp.path } });
		const header = card.createDiv({ cls: 'vgr-file-header' });
		const fileLabel = header.createEl('label', { cls: 'vgr-file-label' });
		const fileCb = fileLabel.createEl('input', {
			type: 'checkbox',
			attr: { 'data-file': fp.path },
		});
		fileLabel.createSpan({ text: fp.path, cls: 'vgr-file-path' });
		const countBadge = header.createSpan({ cls: 'vgr-file-count' });

		const matchesWrap = card.createDiv({ cls: 'vgr-matches-wrap' });
		const matchCheckboxes: HTMLInputElement[] = [];
		const diffHolder = card.createDiv({ cls: 'vgr-diff-holder' });

		const refreshFileCardState = (): void => {
			let checkedCount = 0;
			for (const m of fp.matches) {
				if (this.selectedMatches.has(m.id)) checkedCount += 1;
			}
			const fileIncluded = this.selectedFiles.has(fp.path) && checkedCount > 0;
			fileCb.checked = fileIncluded && checkedCount === fp.matches.length;
			fileCb.indeterminate = fileIncluded && checkedCount > 0 && checkedCount < fp.matches.length;
			const activeCount = this.selectedFiles.has(fp.path) ? checkedCount : 0;
			countBadge.setText(`${activeCount}/${fp.matches.length} selected`);

			diffHolder.empty();
			if (this.showSideBySideDiff && this.plugin.isProActive()) {
				this.renderFileDiff(diffHolder, fp, activeCount > 0);
			}
			this.syncActionButtons();
		};

		fileCb.addEventListener('change', () => {
			if (fileCb.checked) {
				this.selectedFiles.add(fp.path);
				for (const m of fp.matches) this.selectedMatches.add(m.id);
				for (const cb of matchCheckboxes) cb.checked = true;
			} else {
				this.selectedFiles.delete(fp.path);
				for (const m of fp.matches) this.selectedMatches.delete(m.id);
				for (const cb of matchCheckboxes) cb.checked = false;
			}
			refreshFileCardState();
		});

		for (const m of fp.matches) {
			const row = matchesWrap.createEl('label', { cls: 'vgr-match-row' });
			const cb = row.createEl('input', {
				type: 'checkbox',
				attr: { 'data-match': m.id },
			});
			cb.checked = this.selectedFiles.has(fp.path) && this.selectedMatches.has(m.id);
			matchCheckboxes.push(cb);

			const body = row.createDiv({ cls: 'vgr-match-body' });
			const metaLine = body.createDiv({ cls: 'vgr-match-meta' });
			metaLine.createSpan({ cls: 'vgr-match-loc', text: `Line ${m.line}:${m.col}` });
			metaLine.createEl('code', { cls: 'vgr-token-old', text: m.matchedText });
			metaLine.createSpan({ cls: 'vgr-arrow', text: '→' });
			metaLine.createEl('code', {
				cls: 'vgr-token-new',
				text: m.replacementText === '' ? '(deleted)' : m.replacementText,
			});

			const contextLine = body.createDiv({ cls: 'vgr-match-lines' });
			contextLine.createEl('code', { cls: 'vgr-line-old', text: m.lineBefore });
			contextLine.createEl('code', { cls: 'vgr-line-new', text: m.lineAfterPreview });

			cb.addEventListener('change', () => {
				if (cb.checked) {
					this.selectedFiles.add(fp.path);
					this.selectedMatches.add(m.id);
				} else {
					this.selectedMatches.delete(m.id);
					const anyRemaining = fp.matches.some((item) => this.selectedMatches.has(item.id));
					if (!anyRemaining) this.selectedFiles.delete(fp.path);
				}
				refreshFileCardState();
			});
		}

		refreshFileCardState();
	}

	private renderFileDiff(container: HTMLElement, fp: FileReplacePlan, hasSelection: boolean): void {
		container.empty();
		if (!hasSelection) {
			container.createDiv({ cls: 'vgr-diff-empty', text: 'No matches selected in this file.' });
			return;
		}
		const previewAfter = applySelectedMatches(
			fp.originalContent,
			fp.matches,
			this.selectedMatches,
		).output;
		const rows = buildSideBySideDiff(
			fp.originalContent,
			previewAfter,
			this.plugin.settings.diffContextLines,
		);
		if (rows.length === 0) return;

		const scrollWrap = container.createDiv({ cls: 'vgr-diff-scroll' });
		const grid = scrollWrap.createDiv({ cls: 'vgr-diff-grid' });
		const headLeft = grid.createDiv({ cls: 'vgr-diff-header' });
		headLeft.setText('Original');
		const headRight = grid.createDiv({ cls: 'vgr-diff-header' });
		headRight.setText('Replaced');

		for (const row of rows) {
			const leftCell = grid.createDiv({ cls: `vgr-diff-cell vgr-diff-left is-${row.kind}` });
			leftCell.createSpan({
				cls: 'vgr-diff-lineno',
				text: row.leftLineNumber !== null ? String(row.leftLineNumber) : '',
			});
			leftCell.createEl('code', { cls: 'vgr-diff-code', text: row.leftText });

			const rightCell = grid.createDiv({ cls: `vgr-diff-cell vgr-diff-right is-${row.kind}` });
			rightCell.createSpan({
				cls: 'vgr-diff-lineno',
				text: row.rightLineNumber !== null ? String(row.rightLineNumber) : '',
			});
			rightCell.createEl('code', { cls: 'vgr-diff-code', text: row.rightText });
		}
	}

	async runApply(): Promise<BatchApplyResult | null> {
		if (!this.plan || this.isApplying) return null;
		this.isApplying = true;
		this.errorBannerEl?.empty();
		this.syncActionButtons();
		try {
			const label = `${this.query.find} -> ${this.query.replaceWith}`;
			const filesSnapshot = new Set(this.selectedFiles);
			const matchesSnapshot = new Set(this.selectedMatches);
			const res = await this.plugin.applyPlan(
				this.plan,
				filesSnapshot,
				matchesSnapshot,
				label,
			);
			this.lastApplyResult = res;
			if (this.isOpen) {
				this.renderApplyResult(res);
				this.syncActionButtons();
			}
			return res;
		} catch (e) {
			if (this.isOpen) {
				this.showError(e instanceof Error ? e.message : 'Batch replacement failed.');
			}
			return null;
		} finally {
			this.isApplying = false;
			if (this.isOpen) this.syncActionButtons();
		}
	}

	private renderApplyResult(res: BatchApplyResult): void {
		const el = this.resultContainerEl;
		if (!el) return;
		el.empty();
		const fileWord = res.filesUpdated === 1 ? 'file' : 'files';
		const matchWord = res.matchesReplaced === 1 ? 'match' : 'matches';
		const skipWord = res.filesSkipped === 1 ? 'file' : 'files';
		el.createDiv({
			cls: 'vgr-result-summary',
			text: `Updated ${res.filesUpdated} ${fileWord}, replaced ${res.matchesReplaced} ${matchWord}, skipped ${res.filesSkipped} ${skipWord}.`,
		});

		for (const out of res.outcomes) {
			if (out.status === 'skipped') {
				el.createDiv({
					cls: 'vgr-skip-row',
					text: `${out.path}: skipped (${out.reason ?? 'not updated'})`,
				});
			}
		}
	}

	async runUndo(): Promise<UndoBatchResult | null> {
		const res = await this.plugin.undoLastBatch();
		this.lastUndoResult = res;
		if (res && this.isOpen && this.resultContainerEl) {
			this.resultContainerEl.empty();
			const conflictPart = res.conflicts > 0 ? `, ${res.conflicts} skipped due to external edits` : '';
			const missingPart = res.missing > 0 ? `, ${res.missing} missing` : '';
			this.resultContainerEl.createDiv({
				cls: 'vgr-result-summary',
				text: `Restored ${res.restored} ${res.restored === 1 ? 'file' : 'files'} from "${res.label}"${conflictPart}${missingPart}.`,
			});
			for (const out of res.outcomes) {
				if (out.status !== 'restored') {
					this.resultContainerEl.createDiv({
						cls: 'vgr-skip-row',
						text: `${out.path}: ${out.reason ?? out.status}`,
					});
				}
			}
			this.syncActionButtons();
		}
		return res;
	}
}

export class PresetsModal extends Modal {
	private readonly plugin: VaultGlobalReplacePlugin;

	constructor(app: App, plugin: VaultGlobalReplacePlugin) {
		super(app);
		this.plugin = plugin;
	}

	onOpen(): void {
		this.modalEl.addClass('vgr-presets-modal');
		this.setTitle('Saved find and replace presets');
		this.render();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	render(): void {
		const { contentEl } = this;
		contentEl.empty();

		if (!this.plugin.isProActive()) {
			const slot = contentEl.createDiv();
			renderUpgradeCard(
				slot,
				this.plugin,
				'presets',
				'Saved find and replace presets are a Pro feature',
				'Save recurring search patterns, toggles, and scope filters as one-click presets.',
			);
			return;
		}

		const presets = this.plugin.settings.presets;
		if (presets.length === 0) {
			contentEl.createEl('p', {
				cls: 'vgr-subtitle',
				text: 'No saved presets yet. Open Find and replace across notes to configure a search and click Save preset.',
			});
			const openBtn = contentEl.createEl('button', {
				text: 'Open find and replace',
				cls: 'mod-cta',
				attr: { type: 'button' },
			});
			openBtn.addEventListener('click', () => {
				this.close();
				this.plugin.openReplaceModal();
			});
			return;
		}

		const list = contentEl.createDiv({ cls: 'vgr-preset-list' });
		for (const preset of presets) {
			const item = list.createDiv({ cls: 'vgr-preset-card' });
			const info = item.createDiv({ cls: 'vgr-preset-info' });
			info.createDiv({ cls: 'vgr-preset-title', text: preset.name });
			const scopeBits: string[] = [];
			if (preset.scope.folderPrefix) scopeBits.push(`folder: ${preset.scope.folderPrefix}`);
			if (preset.scope.tag) scopeBits.push(`tag: ${preset.scope.tag}`);
			if (preset.scope.frontmatterFilter) scopeBits.push(`property: ${preset.scope.frontmatterFilter}`);
			const mode = preset.query.useRegex ? 'Regex' : 'Plain text';
			info.createDiv({
				cls: 'vgr-preset-meta',
				text: `${mode}: "${preset.query.find}" -> "${preset.query.replaceWith}"${scopeBits.length ? ` (${scopeBits.join(', ')})` : ''}`,
			});

			const buttons = item.createDiv({ cls: 'vgr-preset-actions' });
			const openBtn = buttons.createEl('button', {
				text: 'Load',
				cls: 'mod-cta',
				attr: { type: 'button' },
			});
			openBtn.addEventListener('click', () => {
				this.close();
				this.plugin.openReplaceModal({ preset });
			});

			const delBtn = buttons.createEl('button', {
				text: 'Delete',
				attr: { type: 'button' },
			});
			delBtn.addEventListener('click', () => {
				void this.plugin.deletePreset(preset.id).then(() => {
					this.render();
				});
			});
		}
	}
}

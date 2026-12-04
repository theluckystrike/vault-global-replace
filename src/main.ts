import { Notice, Platform, Plugin, getAllTags } from 'obsidian';
import type { SponsorsManager } from './license/index';
import { WHAT_PRO_TITLE, createGitHubSponsors, type WhatProModal } from './license/github-obsidian';
import { setupHello } from './hello/index';
import WHATS_NEW from './whats-new.json';
import {
	applySelectedMatches,
	normalizeFolderPrefix,
	normalizeTagName,
	planVaultReplace,
} from './engine';
import { PresetsModal, VaultReplaceModal, type ReplaceModalInit } from './modal';
import { SPONSORS, bindPro, bindWhatPro, isPro, onProChange, proNotice, resetPro } from './pro';
import {
	DEFAULT_SETTINGS,
	MAX_PRESET_FIND_LENGTH,
	MAX_PRESET_NAME_LENGTH,
	MAX_PRESET_REPLACE_LENGTH,
	MAX_SAVED_PRESETS,
	VaultGlobalReplaceSettingTab,
	normalizeSettings,
} from './settings';
import type {
	BatchApplyResult,
	FileApplyOutcome,
	NoteInput,
	NoteMetadataInput,
	ReplacePreset,
	ReplaceQuery,
	ScopeFilter,
	UndoBatchResult,
	UndoFileOutcome,
	UndoFileSnapshot,
	VaultGlobalReplaceSettings,
	VaultReplacePlanResult,
	VaultReplacePlanSuccess,
} from './types';
import { UndoStack } from './undo';
import { openWhatPro } from './what-pro';

const PRO_TICK_MS = 6 * 60 * 60 * 1000;

export default class VaultGlobalReplacePlugin extends Plugin {
	settings: VaultGlobalReplaceSettings = normalizeSettings(DEFAULT_SETTINGS);
	pro: SponsorsManager | null = null;
	readonly undoStack = new UndoStack();
	lastApplyResult: BatchApplyResult | null = null;
	lastUndoResult: UndoBatchResult | null = null;

	private settingTab: VaultGlobalReplaceSettingTab | null = null;
	private statusBarEl: HTMLElement | null = null;
	private busy = false;

	async onload(): Promise<void> {
		setupHello(this, WHATS_NEW);
		await this.loadSettings();

		const pro = createGitHubSponsors(this.app, this.manifest.id, SPONSORS, this);
		pro.init();
		this.pro = pro;
		bindPro(pro);
		bindWhatPro(() => this.openWhatPro());

		this.settingTab = new VaultGlobalReplaceSettingTab(this.app, this);
		this.addSettingTab(this.settingTab);

		this.register(
			onProChange(() => {
				this.settingTab?.update();
				this.refreshStatusBar();
			}),
		);

		if (Platform.isDesktop) {
			this.statusBarEl = this.addStatusBarItem();
			this.statusBarEl.addClass('vgr-status-bar');
			this.registerDomEvent(this.statusBarEl, 'click', () => {
				this.openReplaceModal();
			});
			this.refreshStatusBar();
		}

		this.addRibbonIcon('replace', 'Find and replace across notes', () => {
			this.openReplaceModal();
		});

		this.addCommand({
			id: 'find-and-replace',
			name: 'Find and replace across notes',
			callback: () => {
				this.openReplaceModal();
			},
		});

		this.addCommand({
			id: 'regex-find-and-replace',
			name: 'Regex find and replace across notes',
			callback: () => {
				this.openRegexModal();
			},
		});

		this.addCommand({
			id: 'manage-presets',
			name: 'Manage saved presets',
			callback: () => {
				this.openPresetsModal();
			},
		});

		this.addCommand({
			id: 'undo-last-batch',
			name: 'Undo last batch',
			callback: () => {
				void this.undoLastBatch();
			},
		});

		this.addCommand({ id: 'what-pro-adds', name: WHAT_PRO_TITLE, callback: () => this.openWhatPro() });

		if (typeof this.app.workspace.onLayoutReady === 'function') {
			this.app.workspace.onLayoutReady(() => {
				void pro.refresh();
			});
		}
		this.registerInterval(
			window.setInterval(() => {
				void this.pro?.refresh();
			}, PRO_TICK_MS),
		);
	}

	onunload(): void {
		this.pro?.dispose();
		this.pro = null;
		resetPro();
	}

	isProActive(): boolean {
		return isPro();
	}

	needPro(feature: string): boolean {
		if (this.isProActive()) return true;
		proNotice(`${feature} is a Pro feature.`);
		return false;
	}

	openWhatPro(): WhatProModal {
		return openWhatPro(this.app, this.pro, this.manifest.id, this.manifest.name);
	}

	openReplaceModal(init: ReplaceModalInit = {}): VaultReplaceModal {
		const modal = new VaultReplaceModal(this.app, this, init);
		modal.open();
		return modal;
	}

	openRegexModal(): VaultReplaceModal {
		if (this.isProActive()) {
			return this.openReplaceModal({ initialRegex: true });
		}
		return this.openReplaceModal({ initialUpgradeSurface: 'regex' });
	}

	openPresetsModal(): PresetsModal {
		const modal = new PresetsModal(this.app, this);
		modal.open();
		return modal;
	}

	refreshStatusBar(): void {
		if (!this.statusBarEl) return;
		if (!this.settings.showStatusBar) {
			this.statusBarEl.hide();
			return;
		}
		this.statusBarEl.show();
		const undoCount = this.isProActive() ? this.undoStack.size() : 0;
		this.statusBarEl.setText(undoCount > 0 ? `Replace · Undo (${undoCount})` : 'Replace');
	}

	async loadSettings(): Promise<void> {
		this.settings = normalizeSettings(await this.loadData());
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	async updateSetting(key: string, value: unknown): Promise<void> {
		if (
			key !== 'defaultCaseSensitive' &&
			key !== 'defaultWholeWord' &&
			key !== 'diffContextLines' &&
			key !== 'showStatusBar'
		) {
			return;
		}
		this.settings = normalizeSettings({ ...this.settings, [key]: value });
		await this.saveSettings();
		this.refreshStatusBar();
		this.settingTab?.update();
	}

	async collectVaultNotes(
		folderPrefix = '',
		opts?: { shouldCancel?: () => boolean; onProgress?: (scanned: number, total: number) => void },
	): Promise<NoteInput[]> {
		const normPrefix = normalizeFolderPrefix(folderPrefix);
		const mdFiles = [...this.app.vault.getMarkdownFiles()]
			.filter((file) => {
				if (!normPrefix) return true;
				return file.path === normPrefix || file.path.startsWith(`${normPrefix}/`);
			})
			.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
		const notes: NoteInput[] = [];
		const total = mdFiles.length;
		const CHUNK_SIZE = 100;
		for (let idx = 0; idx < total; idx++) {
			if (opts?.shouldCancel?.()) {
				return [];
			}
			const file = mdFiles[idx]!;
			let content: string;
			try {
				content = await this.app.vault.cachedRead(file);
			} catch {
				continue;
			}
			const cache = this.app.metadataCache.getFileCache(file);
			let metadata: NoteMetadataInput | undefined;
			if (cache) {
				const allTags = getAllTags(cache) ?? undefined;
				let frontmatter: Record<string, unknown> | undefined;
				if (cache.frontmatter) {
					frontmatter = {};
					for (const k of Object.keys(cache.frontmatter)) {
						if (k === 'position') continue;
						const rawVal: unknown = cache.frontmatter[k];
						frontmatter[k] = rawVal;
					}
				}
				metadata = { tags: allTags, frontmatter };
			}
			notes.push({ path: file.path, content, metadata });
			if ((idx + 1) % CHUNK_SIZE === 0 && idx + 1 < total) {
				opts?.onProgress?.(idx + 1, total);
				await new Promise<void>((resolve) => {
					window.setTimeout(resolve, 0);
				});
			}
		}
		return notes;
	}

	async buildPreview(
		query: ReplaceQuery,
		scope: ScopeFilter,
		opts?: { shouldCancel?: () => boolean; onProgress?: (scanned: number, total: number) => void },
	): Promise<VaultReplacePlanResult> {
		const pro = this.isProActive();
		const precheck = planVaultReplace([], query, scope, pro, {
			diffContextLines: this.settings.diffContextLines,
		});
		if (!precheck.ok) {
			return precheck;
		}
		const notes = await this.collectVaultNotes(pro ? scope.folderPrefix : '', opts);
		if (opts?.shouldCancel?.()) {
			return { ok: false, error: 'Preview scan was cancelled.' };
		}
		return planVaultReplace(notes, query, scope, pro, {
			diffContextLines: this.settings.diffContextLines,
		});
	}

	/**
	 * Atomically applies selected matches across selected files using app.vault.process().
	 * Never calls vault.modify; skips any file edited externally after preview.
	 */
	async applyPlan(
		plan: VaultReplacePlanSuccess,
		selectedFiles?: ReadonlySet<string>,
		selectedMatches?: ReadonlySet<string>,
		batchLabel = 'Vault replace',
	): Promise<BatchApplyResult> {
		if (this.busy) {
			throw new Error('Another replace operation is already running.');
		}
		this.busy = true;
		try {
			const outcomes: FileApplyOutcome[] = [];
			const snapshots: UndoFileSnapshot[] = [];
			let filesUpdated = 0;
			let matchesReplaced = 0;
			let filesSkipped = 0;

			for (const fp of plan.files) {
				if (selectedFiles && !selectedFiles.has(fp.path)) {
					continue;
				}
				const plannedSelected = selectedMatches
					? fp.matches.filter((m) => selectedMatches.has(m.id))
					: fp.matches;
				if (plannedSelected.length === 0) {
					continue;
				}

				const file = this.app.vault.getFileByPath(fp.path);
				if (!file) {
					filesSkipped += 1;
					outcomes.push({
						path: fp.path,
						status: 'skipped',
						matchesReplaced: 0,
						reason: 'File no longer exists',
					});
					continue;
				}

				try {
					const currentBefore = await this.app.vault.read(file);
					if (currentBefore !== fp.originalContent) {
						filesSkipped += 1;
						outcomes.push({
							path: fp.path,
							status: 'skipped',
							matchesReplaced: 0,
							reason: 'File changed after preview',
						});
						continue;
					}

					let staleDuringProcess = false;
					let writtenContent = fp.originalContent;
					let fileAppliedCount = 0;

					await this.app.vault.process(file, (data) => {
						if (data !== fp.originalContent) {
							staleDuringProcess = true;
							return data;
						}
						const applied = applySelectedMatches(data, fp.matches, selectedMatches);
						writtenContent = applied.output;
						fileAppliedCount = applied.appliedCount;
						return applied.output;
					});

					if (staleDuringProcess) {
						filesSkipped += 1;
						outcomes.push({
							path: fp.path,
							status: 'skipped',
							matchesReplaced: 0,
							reason: 'File changed during write',
						});
						continue;
					}

					if (fileAppliedCount > 0 && writtenContent !== fp.originalContent) {
						filesUpdated += 1;
						matchesReplaced += fileAppliedCount;
						snapshots.push({
							path: fp.path,
							beforeContent: fp.originalContent,
							afterContent: writtenContent,
							matchCount: fileAppliedCount,
						});
						outcomes.push({
							path: fp.path,
							status: 'updated',
							matchesReplaced: fileAppliedCount,
						});
					}
				} catch (e) {
					filesSkipped += 1;
					outcomes.push({
						path: fp.path,
						status: 'skipped',
						matchesReplaced: 0,
						reason: e instanceof Error ? e.message : 'Write error',
					});
				}
			}

			const pushed = this.undoStack.push(batchLabel, snapshots);
			const result: BatchApplyResult = {
				filesUpdated,
				matchesReplaced,
				filesSkipped,
				outcomes,
				undoBatchId: pushed?.id ?? null,
			};
			this.lastApplyResult = result;
			this.refreshStatusBar();
			this.settingTab?.update();

			const fileWord = filesUpdated === 1 ? 'file' : 'files';
			const matchWord = matchesReplaced === 1 ? 'match' : 'matches';
			const skipSuffix = filesSkipped > 0 ? `, ${filesSkipped} skipped` : '';
			new Notice(`Updated ${filesUpdated} ${fileWord} (${matchesReplaced} ${matchWord} replaced${skipSuffix}).`);
			return result;
		} finally {
			this.busy = false;
		}
	}

	async savePreset(input: {
		id?: string;
		name: string;
		query: ReplaceQuery;
		scope: ScopeFilter;
	}): Promise<boolean> {
		if (!this.needPro('Saved presets')) return false;
		const trimmed = input.name.trim();
		if (trimmed.length === 0) {
			new Notice('Preset name cannot be empty.');
			return false;
		}
		if (trimmed.length > MAX_PRESET_NAME_LENGTH) {
			new Notice(`Preset name cannot exceed ${MAX_PRESET_NAME_LENGTH} characters.`);
			return false;
		}
		if (input.query.find.length === 0) {
			new Notice('Preset search text cannot be empty.');
			return false;
		}
		if (input.query.find.length > MAX_PRESET_FIND_LENGTH) {
			new Notice(`Preset search text cannot exceed ${MAX_PRESET_FIND_LENGTH} characters.`);
			return false;
		}
		if (input.query.replaceWith.length > MAX_PRESET_REPLACE_LENGTH) {
			new Notice(`Preset replacement text cannot exceed ${MAX_PRESET_REPLACE_LENGTH} characters.`);
			return false;
		}
		const normTag = normalizeTagName(input.scope.tag);
		const existing = this.settings.presets.find(
			(p) => p.id === input.id || p.name.toLowerCase() === trimmed.toLowerCase(),
		);
		const others = this.settings.presets.filter((p) => p !== existing);
		if (others.length >= MAX_SAVED_PRESETS) {
			new Notice(`You can save up to ${MAX_SAVED_PRESETS} presets. Delete one first.`);
			return false;
		}
		const preset: ReplacePreset = {
			id:
				existing?.id ??
				input.id ??
				`preset-${Date.now()}-${trimmed.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
			name: trimmed,
			query: { ...input.query },
			scope: {
				folderPrefix: normalizeFolderPrefix(input.scope.folderPrefix),
				tag: normTag ? `#${normTag}` : '',
				frontmatterFilter: input.scope.frontmatterFilter.trim(),
			},
		};
		this.settings = normalizeSettings({
			...this.settings,
			presets: [...others, preset],
		});
		await this.saveSettings();
		this.settingTab?.update();
		return true;
	}

	async deletePreset(idOrName: string): Promise<boolean> {
		if (!this.needPro('Saved presets')) return false;
		const next = this.settings.presets.filter(
			(p) => p.id !== idOrName && p.name !== idOrName,
		);
		this.settings = normalizeSettings({ ...this.settings, presets: next });
		await this.saveSettings();
		this.settingTab?.update();
		return true;
	}

	/**
	 * Atomically restores the last batch via app.vault.process(), checking for external edits
	 * before and inside vault.process so post-batch edits are never overwritten.
	 */
	async undoLastBatch(): Promise<UndoBatchResult | null> {
		if (!this.needPro('One-click batch undo')) return null;
		if (this.busy) {
			new Notice('Wait for the current operation to finish.');
			return null;
		}
		const batch = this.undoStack.pop();
		if (!batch) {
			new Notice('No replace batch available to undo.');
			return null;
		}

		this.busy = true;
		try {
			const outcomes: UndoFileOutcome[] = [];
			let restored = 0;
			let conflicts = 0;
			let missing = 0;

			for (const snap of batch.files) {
				try {
					const file = this.app.vault.getFileByPath(snap.path);
					if (!file) {
						missing += 1;
						outcomes.push({
							path: snap.path,
							status: 'missing',
							reason: 'File no longer exists in the vault.',
						});
						continue;
					}

					const current = await this.app.vault.read(file);
					if (current !== snap.afterContent) {
						conflicts += 1;
						outcomes.push({
							path: snap.path,
							status: 'conflict',
							reason: 'File was edited externally after the batch ran.',
						});
						continue;
					}

					let conflictDuringProcess = false;
					await this.app.vault.process(file, (data) => {
						if (data !== snap.afterContent) {
							conflictDuringProcess = true;
							return data;
						}
						return snap.beforeContent;
					});

					if (conflictDuringProcess) {
						conflicts += 1;
						outcomes.push({
							path: snap.path,
							status: 'conflict',
							reason: 'File was edited externally after the batch ran.',
						});
						continue;
					}

					restored += 1;
					outcomes.push({
						path: snap.path,
						status: 'restored',
					});
				} catch (e) {
					conflicts += 1;
					outcomes.push({
						path: snap.path,
						status: 'conflict',
						reason: e instanceof Error ? e.message : 'Restore error',
					});
				}
			}

			const result: UndoBatchResult = {
				label: batch.label,
				restored,
				conflicts,
				missing,
				outcomes,
			};
			this.lastUndoResult = result;
			this.refreshStatusBar();
			this.settingTab?.update();

			const skippedTotal = conflicts + missing;
			const skipNote =
				skippedTotal > 0
					? ` (skipped ${skippedTotal} modified or missing ${skippedTotal === 1 ? 'file' : 'files'}; skipped files are removed from the undo stack)`
					: '';
			new Notice(
				`Restored ${restored} ${restored === 1 ? 'file' : 'files'} from "${batch.label}"${skipNote}.`,
			);
			return result;
		} finally {
			this.busy = false;
		}
	}
}

export const NOTEMODS_TIER2_META = { cutoff: '2026-12-04T00:00:00Z', oneTimeTier: 690565, monthlyTier: 690564, oneTimeUsd: 29, monthlyUsd: 9 };

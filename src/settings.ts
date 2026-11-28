import { type App, PluginSettingTab, type Setting, type SettingDefinitionItem, type SettingGroupItem } from 'obsidian';
import { sponsorsSettingItemsWithWhatPro } from './license/github-obsidian';
import { helloSettingItems } from './hello/settings';
import type VaultGlobalReplacePlugin from './main';
import { FREE_FILE_LIMIT, normalizeFolderPrefix, normalizeTagName } from './engine';
import { PRO_UI, proUpgradeUrl } from './pro';
import type { ReplacePreset, VaultGlobalReplaceSettings } from './types';

export const MAX_SAVED_PRESETS = 30;
export const MAX_PRESET_NAME_LENGTH = 120;
export const MAX_PRESET_FIND_LENGTH = 500;
export const MAX_PRESET_REPLACE_LENGTH = 2000;

export const DEFAULT_SETTINGS: VaultGlobalReplaceSettings = {
	defaultCaseSensitive: false,
	defaultWholeWord: false,
	diffContextLines: 1,
	showStatusBar: true,
	presets: [],
};

function cleanString(val: unknown, fallback: string, maxLen = 1000): string {
	return typeof val === 'string' && val.length <= maxLen ? val : fallback;
}

function parsePreset(raw: unknown, index: number): ReplacePreset | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const rec = raw as Record<string, unknown>;
	const name = cleanString(rec.name, '', MAX_PRESET_NAME_LENGTH).trim();
	if (!name) return null;
	const idRaw = cleanString(rec.id, '', MAX_PRESET_NAME_LENGTH).trim();
	const id = idRaw || `preset-${index + 1}-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;

	const qRaw =
		rec.query && typeof rec.query === 'object' && !Array.isArray(rec.query)
			? (rec.query as Record<string, unknown>)
			: {};
	const sRaw =
		rec.scope && typeof rec.scope === 'object' && !Array.isArray(rec.scope)
			? (rec.scope as Record<string, unknown>)
			: {};

	const rawTag = cleanString(sRaw.tag, '', 200).trim();
	const normTag = normalizeTagName(rawTag);

	return {
		id,
		name,
		query: {
			find: cleanString(qRaw.find, '', MAX_PRESET_FIND_LENGTH),
			replaceWith: cleanString(qRaw.replaceWith, '', MAX_PRESET_REPLACE_LENGTH),
			caseSensitive: typeof qRaw.caseSensitive === 'boolean' ? qRaw.caseSensitive : false,
			wholeWord: typeof qRaw.wholeWord === 'boolean' ? qRaw.wholeWord : false,
			useRegex: typeof qRaw.useRegex === 'boolean' ? qRaw.useRegex : false,
		},
		scope: {
			folderPrefix: normalizeFolderPrefix(cleanString(sRaw.folderPrefix, '', 500)),
			tag: normTag ? `#${normTag}` : '',
			frontmatterFilter: cleanString(sRaw.frontmatterFilter, '', 300).trim(),
		},
	};
}

export function normalizeSettings(saved: unknown): VaultGlobalReplaceSettings {
	const s =
		saved && typeof saved === 'object' && !Array.isArray(saved)
			? (saved as Record<string, unknown>)
			: {};

	const rawDiff =
		typeof s.diffContextLines === 'number'
			? s.diffContextLines
			: typeof s.diffContextLines === 'string'
				? Number(s.diffContextLines)
				: DEFAULT_SETTINGS.diffContextLines;
	const diffContextLines = rawDiff === 3 || rawDiff === 5 ? rawDiff : 1;

	const presets: ReplacePreset[] = [];
	if (Array.isArray(s.presets)) {
		const seenIds = new Set<string>();
		const seenNames = new Set<string>();
		for (let i = 0; i < s.presets.length; i++) {
			if (presets.length >= MAX_SAVED_PRESETS) break;
			const parsed = parsePreset(s.presets[i], i);
			if (!parsed) continue;
			const lowerName = parsed.name.toLowerCase();
			if (seenIds.has(parsed.id) || seenNames.has(lowerName)) continue;
			seenIds.add(parsed.id);
			seenNames.add(lowerName);
			presets.push(parsed);
		}
	}

	return {
		defaultCaseSensitive:
			typeof s.defaultCaseSensitive === 'boolean'
				? s.defaultCaseSensitive
				: DEFAULT_SETTINGS.defaultCaseSensitive,
		defaultWholeWord:
			typeof s.defaultWholeWord === 'boolean' ? s.defaultWholeWord : DEFAULT_SETTINGS.defaultWholeWord,
		diffContextLines,
		showStatusBar: typeof s.showStatusBar === 'boolean' ? s.showStatusBar : DEFAULT_SETTINGS.showStatusBar,
		presets,
	};
}

export class VaultGlobalReplaceSettingTab extends PluginSettingTab {
	declare plugin: VaultGlobalReplacePlugin;

	constructor(app: App, plugin: VaultGlobalReplacePlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		return [...this.productSettingDefinitions(), ...helloSettingItems()];
	}

	productSettingDefinitions(): SettingDefinitionItem[] {
		const p = this.plugin;
		const limitNote = p.isProActive()
			? 'Pro active: unlimited matching files across your vault.'
			: `Free tier previews up to ${FREE_FILE_LIMIT} matching files per run.`;

		const proGroupItems: SettingGroupItem[] = [
			{
				name: 'Regex find and replace across notes',
				desc: 'Search with regular expressions, capture groups ($1, $2, $&), and built-in ReDoS safety checks (Pro).',
				action: () => {
					p.openRegexModal();
				},
			},
			{
				name: 'Manage saved presets',
				desc: `Load, save, or delete ${p.settings.presets.length} saved find and replace presets (Pro).`,
				action: () => {
					p.openPresetsModal();
				},
			},
			{
				name: 'Undo last batch',
				desc: `Atomically restore notes from the most recent batch (${p.undoStack.size()} available in this session, Pro).`,
				action: () => {
					void p.undoLastBatch();
				},
			},
		];

		if (!p.isProActive()) {
			proGroupItems.push({
				name: 'Upgrade overview',
				desc: 'Compare free and Pro features or sponsor to unlock unlimited files, regex, scope filters, diffs, presets, and undo.',
				render: (setting: Setting) => {
					const link = setting.controlEl.createEl('a', {
						text: 'Upgrade to Pro',
						href: proUpgradeUrl('settings'),
						cls: 'vgr-upgrade-link',
					});
					link.setAttr('target', '_blank');
					link.setAttr('rel', 'noopener noreferrer');
				},
			});
		}

		const items: SettingDefinitionItem[] = [
			{
				name: 'Default case sensitivity',
				desc: `Start new find and replace sessions with case-sensitive matching turned on. ${limitNote}`,
				control: {
					type: 'toggle',
					key: 'defaultCaseSensitive',
					defaultValue: DEFAULT_SETTINGS.defaultCaseSensitive,
				},
			},
			{
				name: 'Default whole-word matching',
				desc: 'Start new find and replace sessions with whole-word boundaries turned on.',
				control: {
					type: 'toggle',
					key: 'defaultWholeWord',
					defaultValue: DEFAULT_SETTINGS.defaultWholeWord,
				},
			},
			{
				name: 'Diff context lines',
				desc: 'Number of unchanged surrounding lines shown around each edit in the Pro side-by-side diff preview.',
				control: {
					type: 'dropdown',
					key: 'diffContextLines',
					defaultValue: String(DEFAULT_SETTINGS.diffContextLines),
					options: {
						'1': '1 line',
						'3': '3 lines',
						'5': '5 lines',
					},
				},
			},
			{
				name: 'Show status bar shortcut',
				desc: 'Show the quick-launch replace button and undo counter in the desktop status bar.',
				control: {
					type: 'toggle',
					key: 'showStatusBar',
					defaultValue: DEFAULT_SETTINGS.showStatusBar,
				},
			},
			{
				type: 'group',
				heading: 'Quick actions',
				items: [
					{
						name: 'Find and replace across notes',
						desc: 'Open the interactive vault find and replace modal with per-file and per-match checkboxes.',
						action: () => {
							p.openReplaceModal();
						},
					},
				],
			},
			{
				type: 'group',
				heading: 'Automation and undo (Pro)',
				items: proGroupItems,
			},
		];

		if (p.pro) {
			items.push(...sponsorsSettingItemsWithWhatPro(p.pro, PRO_UI, () => p.openWhatPro()));
		}

		return items;
	}

	getControlValue(key: string): unknown {
		if (key === 'diffContextLines') {
			return String(this.plugin.settings.diffContextLines);
		}
		if (key === 'defaultCaseSensitive') return this.plugin.settings.defaultCaseSensitive;
		if (key === 'defaultWholeWord') return this.plugin.settings.defaultWholeWord;
		if (key === 'showStatusBar') return this.plugin.settings.showStatusBar;
		return undefined;
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		await this.plugin.updateSetting(key, value);
	}
}

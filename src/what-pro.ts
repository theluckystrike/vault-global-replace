// "What Pro adds" demos: each Pro feature runs the real replace engine or undo stack on in-memory sample notes.
// Demos never read or modify vault files and never enable Pro.
import type { App } from 'obsidian';
import type { SponsorsManager } from './license/index';
import { demoText, showWhatProAdds, type WhatProDemoFeature, type WhatProModal } from './license/github-obsidian';
import { FREE_FILE_LIMIT, planVaultReplace, validateRegexPattern } from './engine';
import { PRO_UI, SPONSORS } from './pro';
import { PRO_FEATURES } from './pro-features';
import type { NoteInput, ReplacePreset } from './types';
import { UndoStack, evaluateBatchUndo } from './undo';

export const SAMPLE_REPLACE_DATA: {
	notes: NoteInput[];
	preset: ReplacePreset;
} = {
	notes: [
		{
			path: 'Projects/Q4 Roadmap.md',
			content:
				'---\nstatus: review\ntags:\n  - active\n---\n# Q4 roadmap\nTarget ship date: 2026/11/30.\nSee [[Legacy Guide|Old guide]] before launch.\n',
		},
		{
			path: 'Projects/API Migration.md',
			content:
				'---\nstatus: review\ntags:\n  - active\n---\n# API migration\nCutover window: 2026/12/15.\n',
		},
		{
			path: 'Archive/2024 Retro.md',
			content: '---\nstatus: archived\n---\n# 2024 retro\nCompleted on 2024/06/01.\n',
		},
	],
	preset: {
		id: 'iso-dates-active-projects',
		name: 'Convert slash dates to ISO in active reviews',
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
	},
};

const DEMOS: Record<string, (el: HTMLElement) => void> = {
	unlimited: (el) => {
		const notes: NoteInput[] = Array.from({ length: 62 }, (_, idx) => ({
			path: `Notes/Item-${String(idx + 1).padStart(2, '0')}.md`,
			content: '# Sprint note\nStatus: pending-review\n',
		}));
		const query = {
			find: 'pending-review',
			replaceWith: 'approved',
			caseSensitive: false,
			wholeWord: true,
			useRegex: false,
		};
		const emptyScope = { folderPrefix: '', tag: '', frontmatterFilter: '' };
		const freePlan = planVaultReplace(notes, query, emptyScope, false);
		const proPlan = planVaultReplace(notes, query, emptyScope, true);
		if (!freePlan.ok || !proPlan.ok) throw new Error('Sample unlimited plan failed');
		const lines = [
			`Free mode: ${freePlan.files.length} files included, ${freePlan.omittedFileCount} omitted (${FREE_FILE_LIMIT}-file cap)`,
			`Pro mode: ${proPlan.files.length} files included across the entire vault, ${proPlan.omittedFileCount} omitted`,
		];
		demoText(el, 'Pro removes the 50-file batch cap across large vaults:', lines.join('\n'));
	},
	regex: (el) => {
		const plan = planVaultReplace(
			SAMPLE_REPLACE_DATA.notes,
			SAMPLE_REPLACE_DATA.preset.query,
			{ folderPrefix: '', tag: '', frontmatterFilter: '' },
			true,
		);
		const unsafe = validateRegexPattern('(a+)+$', false);
		if (!plan.ok || unsafe.ok) throw new Error('Sample regex demo failed');
		const firstMatch = plan.files[0]?.matches[0];
		const lines = [
			`Pattern: (\\d{4})/(\\d{2})/(\\d{2}) -> $1-$2-$3`,
			`Matched "${firstMatch?.matchedText ?? ''}" -> "${firstMatch?.replacementText ?? ''}" in ${plan.totalMatchingFiles} notes`,
			`ReDoS guard check on (a+)+$: ${unsafe.error}`,
		];
		demoText(el, 'Capture-group replacement with static ReDoS protection:', lines.join('\n'));
	},
	scope: (el) => {
		const scoped = planVaultReplace(
			SAMPLE_REPLACE_DATA.notes,
			SAMPLE_REPLACE_DATA.preset.query,
			SAMPLE_REPLACE_DATA.preset.scope,
			true,
		);
		if (!scoped.ok) throw new Error('Sample scope demo failed');
		const lines = [
			`Scope: folder="Projects", tag="#active", frontmatter="status=review"`,
			`Matched ${scoped.files.length} of ${scoped.scannedFiles} notes: ${scoped.files.map((f) => f.path).join(', ')}`,
			'Excluded Archive/2024 Retro.md automatically',
		];
		demoText(el, 'Targeted scope filtering before replacement:', lines.join('\n'));
	},
	'diff-and-presets': (el) => {
		const scoped = planVaultReplace(
			SAMPLE_REPLACE_DATA.notes,
			SAMPLE_REPLACE_DATA.preset.query,
			SAMPLE_REPLACE_DATA.preset.scope,
			true,
		);
		const first = scoped.ok ? scoped.files[0] : undefined;
		if (!first) throw new Error('Sample diff demo failed');
		const diffPreview = first.diffRows.map((r) =>
			r.kind === 'context'
				? `  L${r.leftLineNumber ?? ''}: ${r.leftText}`
				: `- L${r.leftLineNumber ?? ''}: ${r.leftText}  |  + L${r.rightLineNumber ?? ''}: ${r.rightText}`,
		);
		const lines = [
			`Preset: ${SAMPLE_REPLACE_DATA.preset.name}`,
			`Side-by-side diff for ${first.path}:`,
			...diffPreview,
		];
		demoText(el, 'Side-by-side line diff and saved preset:', lines.join('\n'));
	},
	undo: (el) => {
		const scoped = planVaultReplace(
			SAMPLE_REPLACE_DATA.notes,
			SAMPLE_REPLACE_DATA.preset.query,
			SAMPLE_REPLACE_DATA.preset.scope,
			true,
		);
		if (!scoped.ok) throw new Error('Sample undo demo failed');
		const stack = new UndoStack();
		stack.push(
			'ISO dates',
			scoped.files.map((f) => ({
				path: f.path,
				beforeContent: f.originalContent,
				afterContent: f.updatedContent,
				matchCount: f.matches.length,
			})),
			1700000000000,
		);
		const popped = stack.pop();
		const roadmap = scoped.files.find((f) => f.path === 'Projects/Q4 Roadmap.md');
		const migration = scoped.files.find((f) => f.path === 'Projects/API Migration.md');
		if (!popped || !roadmap || !migration) throw new Error('Sample undo demo failed');
		const currentFiles: Record<string, string> = {
			'Projects/Q4 Roadmap.md': roadmap.updatedContent,
			'Projects/API Migration.md': `${migration.updatedContent}\nManual note edit.\n`,
		};
		const { result } = evaluateBatchUndo(popped, currentFiles);
		const lines = [
			`Restored cleanly: ${result.restored} note (Projects/Q4 Roadmap.md)`,
			`Skipped external edit: ${result.conflicts} note (Projects/API Migration.md preserved)`,
		];
		demoText(el, 'One-click atomic undo with conflict protection:', lines.join('\n'));
	},
};

export function whatProFeatures(): WhatProDemoFeature[] {
	return PRO_FEATURES.map((f) => ({
		...f,
		demo:
			DEMOS[f.id] ??
			((el: HTMLElement) => {
				el.createEl('p', { text: f.line });
			}),
	}));
}

export function openWhatPro(
	app: App,
	pro: SponsorsManager | null,
	pluginId: string,
	pluginName: string,
): WhatProModal {
	return showWhatProAdds(
		app,
		pro,
		{ pluginId, pluginName, features: whatProFeatures(), priceText: PRO_UI.priceText },
		SPONSORS,
	);
}

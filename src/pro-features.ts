// The Pro features of this plugin, one line each. The "What Pro adds" window, the README Pro section and notemods.com
// use these lines word for word. Each gate is a text of the Pro check in src; tests/what-pro.test.ts checks it.
import type { WhatProFeature } from './license/github-obsidian';

export const PRO_FEATURES: WhatProFeature[] = [
	{
		id: 'unlimited',
		line: 'Search and replace across unlimited matching notes in your entire vault without the 50-file free limit.',
		gate: { file: 'src/engine.ts', text: 'if (!isProUser && matchingFiles.length > FREE_FILE_LIMIT)' },
	},
	{
		id: 'regex',
		line: 'Match patterns with regular expressions, numbered and named capture groups, and built-in ReDoS protection.',
		gate: {
			file: 'src/engine.ts',
			text: "if (query.useRegex && !isProUser) return { ok: false, error: 'Regular expression mode requires Pro.', proSurface: 'regex' };",
		},
	},
	{
		id: 'scope',
		line: 'Filter target notes by folder path prefix, tag, and frontmatter property key or key=value.',
		gate: {
			file: 'src/engine.ts',
			text: "if (hasScopeFilter(scope) && !isProUser) return { ok: false, error: 'Scope filters require Pro.', proSurface: 'scope' };",
		},
	},
	{
		id: 'diff-and-presets',
		line: 'Inspect side-by-side original vs replaced line diffs and save reusable find and replace presets.',
		gate: { file: 'src/main.ts', text: "if (!this.needPro('Saved presets')) return false;" },
	},
	{
		id: 'undo',
		line: 'Restore an entire applied batch in one click while detecting and skipping notes edited afterward.',
		gate: { file: 'src/main.ts', text: "if (!this.needPro('One-click batch undo')) return null;" },
	},
];

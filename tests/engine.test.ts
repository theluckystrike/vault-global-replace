import { describe, expect, it } from 'vitest';
import {
	FREE_FILE_LIMIT,
	applySelectedMatches,
	buildSideBySideDiff,
	expandRegexReplacement,
	extractNoteMetadata,
	findMatchesInNote,
	hasWholeWordBoundaries,
	planVaultReplace,
	validateRegexPattern,
} from '../src/engine';
import type { NoteInput } from '../src/types';
import { MAX_UNDO_BATCHES, UndoStack, evaluateBatchUndo } from '../src/undo';

describe('validateRegexPattern and ReDoS guard', () => {
	it('accepts safe everyday regular expressions', () => {
		const validPatterns = [
			'(\\d{4})/(\\d{2})/(\\d{2})',
			'\\[\\[([^\\]|]+)\\|([^\\]]+)\\]\\]',
			'^(#+)\\s+TODO:\\s*(.+)$',
			'(cat|dog|bird)+',
			'([a-z]|[0-9])+',
			'\\b([A-Za-z]+)\\s+\\1\\b',
			'\\#tag-name',
			'[^]',
			'a[^]+b',
			'(\\S+)\\s+(\\S+)\\s+(\\S+)',
			'(\\D+)\\d+(\\D+)\\d+(\\D+)',
			'(\\W+)\\w+(\\W+)\\w+(\\W+)',
		];
		for (const pattern of validPatterns) {
			const res = validateRegexPattern(pattern, false);
			expect(res.ok, pattern).toBe(true);
		}
	});

	it('replaces multiline [^] spans and multi-token \\S+ patterns while still rejecting 3+ full wildcards', () => {
		expect(validateRegexPattern('[^]*[^]*[^]*', false).ok).toBe(false);
		expect(validateRegexPattern('[\\s\\S]*[\\s\\S]*[\\s\\S]*', false).ok).toBe(false);

		const multiline = planVaultReplace(
			[{ path: 'Block.md', content: 'before /* line 1\nline 2 */ after' }],
			{ find: '/\\*[^]+\\*/', replaceWith: '/* trimmed */', caseSensitive: true, wholeWord: false, useRegex: true },
			{ folderPrefix: '', tag: '', frontmatterFilter: '' },
			true,
		);
		expect(multiline.ok).toBe(true);
		if (multiline.ok) {
			expect(multiline.files[0]?.updatedContent).toBe('before /* trimmed */ after');
		}

		const tripleToken = planVaultReplace(
			[{ path: 'Tokens.md', content: 'alpha beta gamma' }],
			{ find: '(\\S+)\\s+(\\S+)\\s+(\\S+)', replaceWith: '$3 $2 $1', caseSensitive: false, wholeWord: false, useRegex: true },
			{ folderPrefix: '', tag: '', frontmatterFilter: '' },
			true,
		);
		expect(tripleToken.ok).toBe(true);
		if (tripleToken.ok) {
			expect(tripleToken.files[0]?.updatedContent).toBe('gamma beta alpha');
		}
	});

	it('rejects nested quantifiers, empty-capable repeated groups, overlapping alternations, and quantified backrefs', () => {
		const unsafePatterns = [
			'(a+)+',
			'([a-z]*)*',
			'(\\w+\\s*)+',
			'(a?)+',
			'(|foo)+',
			'(foo|foobar)+',
			'(\\w|\\d)+',
			'(a?b|ac)+',
			'([a-z]+)\\1+',
			'(([a-z])+)+',
			'.*.*.*',
			'a{1,5000}',
		];
		for (const pattern of unsafePatterns) {
			const res = validateRegexPattern(pattern, false);
			expect(res.ok, pattern).toBe(false);
		}
	});

	it('rejects lookbehind assertions, empty patterns, oversized patterns, and invalid syntax', () => {
		expect(validateRegexPattern('', false).ok).toBe(false);
		expect(validateRegexPattern('a'.repeat(501), false).ok).toBe(false);
		expect(validateRegexPattern('(?<=foo)bar', false).ok).toBe(false);
		expect(validateRegexPattern('(?<!foo)bar', false).ok).toBe(false);
		expect(validateRegexPattern('[unclosed', false).ok).toBe(false);
		expect(validateRegexPattern('(unclosed', false).ok).toBe(false);
		expect(validateRegexPattern('unmatched)', false).ok).toBe(false);
	});

	it('enforces runtime per-file iteration and match budgets', () => {
		const rxRes = validateRegexPattern('\\w', false);
		expect(rxRes.ok).toBe(true);
		if (!rxRes.ok) return;

		const cappedMatches = findMatchesInNote(
			'Big.md',
			'a b c d e f g',
			{ find: '\\w', replaceWith: 'x', caseSensitive: false, wholeWord: false, useRegex: true },
			rxRes.regex,
			{ maxMatchesPerFile: 3 },
		);
		expect(cappedMatches.ok).toBe(false);
		if (!cappedMatches.ok) {
			expect(cappedMatches.reason).toContain('3-match');
		}

		const cappedSteps = findMatchesInNote(
			'Steps.md',
			'a b c d e f g h i j',
			{ find: '\\w', replaceWith: 'x', caseSensitive: false, wholeWord: false, useRegex: true },
			rxRes.regex,
			{ maxIterationsPerFile: 4 },
		);
		expect(cappedSteps.ok).toBe(false);
		if (!cappedSteps.ok) {
			expect(cappedSteps.reason).toContain('4-iteration');
		}
	});

	it('handles zero-length regex matches safely without infinite loops', () => {
		const rxRes = validateRegexPattern('^', true);
		expect(rxRes.ok).toBe(true);
		if (!rxRes.ok) return;
		const found = findMatchesInNote(
			'Lines.md',
			'first\nsecond',
			{ find: '^', replaceWith: '- ', caseSensitive: true, wholeWord: false, useRegex: true },
			rxRes.regex,
		);
		expect(found.ok).toBe(true);
		if (!found.ok) return;
		expect(found.matches).toHaveLength(2);
		expect(applySelectedMatches('first\nsecond', found.matches).output).toBe('- first\n- second');
	});
});

describe('replacement expansion, word boundaries, scope filters, and Free 50-file cap', () => {
	it('expands $$, $&, $`, $\', two-digit capture groups, and literal $1 in plain-text mode', () => {
		const groups = Array.from({ length: 12 }, (_, idx) => `g${idx + 1}`);
		expect(expandRegexReplacement('$10-$1-$$-$&', 'FULL', groups, undefined, 0, 'FULL')).toBe(
			'g10-g1-$-FULL',
		);
		expect(expandRegexReplacement('$`|$&|$\'', 'mid', [], undefined, 4, 'pre-mid-post')).toBe(
			'pre-|mid|-post',
		);

		// Plain-text mode treats $1 literally
		const plain = planVaultReplace(
			[{ path: 'Note.md', content: 'Price: 10' }],
			{ find: '10', replaceWith: '$100 ($1)', caseSensitive: false, wholeWord: true, useRegex: false },
			{ folderPrefix: '', tag: '', frontmatterFilter: '' },
			false,
		);
		expect(plain.ok).toBe(true);
		if (plain.ok) {
			expect(plain.files[0]?.updatedContent).toBe('Price: $100 ($1)');
		}
	});

	it('matches mixed-case plain text and preserves exact UTF-16 offsets after case-folding length changes like İ', () => {
		const mixed = planVaultReplace(
			[{ path: 'Mixed.md', content: 'Use legacyapi, LEGACYAPI, and LegacyApi.' }],
			{ find: 'LegacyApi', replaceWith: 'ModernApi', caseSensitive: false, wholeWord: true, useRegex: false },
			{ folderPrefix: '', tag: '', frontmatterFilter: '' },
			false,
		);
		expect(mixed.ok).toBe(true);
		if (mixed.ok) {
			expect(mixed.totalMatches).toBe(3);
			expect(mixed.files[0]?.updatedContent).toBe('Use ModernApi, ModernApi, and ModernApi.');
		}

		// 'İ' (\u0130) expands to 'i\u0307' (UTF-16 length 2) under .toLowerCase()
		const dottedI = planVaultReplace(
			[
				{
					path: 'Turkish.md',
					content: 'İstanbul notes: LegacyToken first and legacytoken second after İİİ ($10.00 usd).\n',
				},
			],
			{ find: 'legacytoken', replaceWith: 'ModernToken', caseSensitive: false, wholeWord: true, useRegex: false },
			{ folderPrefix: '', tag: '', frontmatterFilter: '' },
			false,
		);
		expect(dottedI.ok).toBe(true);
		if (dottedI.ok) {
			expect(dottedI.totalMatches).toBe(2);
			expect(dottedI.files[0]?.matches.map((m) => m.matchedText)).toEqual([
				'LegacyToken',
				'legacytoken',
			]);
			expect(dottedI.files[0]?.updatedContent).toBe(
				'İstanbul notes: ModernToken first and ModernToken second after İİİ ($10.00 usd).\n',
			);
		}

		const literalMetaAfterDottedI = planVaultReplace(
			[{ path: 'Meta.md', content: 'İstanbul price: $10.00 (usd) and $10.00 (USD).' }],
			{ find: '$10.00 (USD)', replaceWith: '$12.00 (EUR)', caseSensitive: false, wholeWord: false, useRegex: false },
			{ folderPrefix: '', tag: '', frontmatterFilter: '' },
			false,
		);
		expect(literalMetaAfterDottedI.ok).toBe(true);
		if (literalMetaAfterDottedI.ok) {
			expect(literalMetaAfterDottedI.totalMatches).toBe(2);
			expect(literalMetaAfterDottedI.files[0]?.updatedContent).toBe(
				'İstanbul price: $12.00 (EUR) and $12.00 (EUR).',
			);
		}
	});

	it('checks Unicode and ASCII whole-word boundaries accurately', () => {
		expect(hasWholeWordBoundaries('café lait', 0, 4)).toBe(true);
		expect(hasWholeWordBoundaries('cafés', 0, 4)).toBe(false);
		expect(hasWholeWordBoundaries('text #tag, next', 5, 9)).toBe(true);
		expect(hasWholeWordBoundaries('text #tag2', 5, 9)).toBe(false);
	});

	it('rejects adjacent overlapping unbounded quantifiers while allowing disjoint and fixed-count patterns', () => {
		expect(validateRegexPattern('\\w*\\w*\\w*!', false).ok).toBe(false);
		expect(validateRegexPattern('\\s*\\s*\\s*$', false).ok).toBe(false);
		expect(validateRegexPattern('a+a+a+b', false).ok).toBe(false);
		expect(validateRegexPattern('(\\S+)\\s+(\\S+)\\s+(\\S+)', false).ok).toBe(true);
		expect(validateRegexPattern('(\\d{2}:){2}\\d{2}', false).ok).toBe(true);
		expect(validateRegexPattern('([0-9a-f]{2}:){5}[0-9a-f]{2}', false).ok).toBe(true);
	});

	it('caps Free batches at 50 matching files and lifts the cap in Pro', () => {
		const notes: NoteInput[] = Array.from({ length: 58 }, (_, idx) => ({
			path: `Vault/Note-${String(idx + 1).padStart(3, '0')}.md`,
			content: 'Replace old-term here.\n',
		}));
		const query = {
			find: 'old-term',
			replaceWith: 'new-term',
			caseSensitive: false,
			wholeWord: true,
			useRegex: false,
		};
		const scope = { folderPrefix: '', tag: '', frontmatterFilter: '' };

		const freePlan = planVaultReplace(notes, query, scope, false);
		expect(freePlan.ok).toBe(true);
		if (freePlan.ok) {
			expect(freePlan.totalMatchingFiles).toBe(58);
			expect(freePlan.files).toHaveLength(FREE_FILE_LIMIT);
			expect(freePlan.cappedByFreeLimit).toBe(true);
			expect(freePlan.omittedFileCount).toBe(8);
		}

		const proPlan = planVaultReplace(notes, query, scope, true);
		expect(proPlan.ok).toBe(true);
		if (proPlan.ok) {
			expect(proPlan.totalMatchingFiles).toBe(58);
			expect(proPlan.files).toHaveLength(58);
			expect(proPlan.cappedByFreeLimit).toBe(false);
			expect(proPlan.omittedFileCount).toBe(0);
		}
	});

	it('ignores #tags inside fenced and inline code while reading frontmatter block lists and key existence', () => {
		const noteContent = [
			'---',
			'category: reference',
			'tags:',
			'  - engineering/backend',
			'---',
			'Inline `#ignored-tag` here.',
			'```md',
			'#also-ignored',
			'```',
			'Real body tag #shipped/v1.',
		].join('\n');

		const meta = extractNoteMetadata(noteContent);
		expect(meta.tags.has('engineering/backend')).toBe(true);
		expect(meta.tags.has('shipped/v1')).toBe(true);
		expect(meta.tags.has('ignored-tag')).toBe(false);
		expect(meta.tags.has('also-ignored')).toBe(false);

		const byParentTag = planVaultReplace(
			[{ path: 'Docs/Service.md', content: noteContent }],
			{ find: 'Real', replaceWith: 'Verified', caseSensitive: true, wholeWord: true, useRegex: false },
			{ folderPrefix: 'Docs', tag: '#engineering', frontmatterFilter: 'category' },
			true,
		);
		expect(byParentTag.ok && byParentTag.files.length).toBe(1);
	});

	it('computes side-by-side diff rows for removed lines as well as modified lines', () => {
		const rows = buildSideBySideDiff('A\nB\nC\nD', 'A\nD', 1);
		expect(rows).toEqual([
			{ leftLineNumber: 1, leftText: 'A', rightLineNumber: 1, rightText: 'A', kind: 'context' },
			{ leftLineNumber: 2, leftText: 'B', rightLineNumber: null, rightText: '', kind: 'removed' },
			{ leftLineNumber: 3, leftText: 'C', rightLineNumber: null, rightText: '', kind: 'removed' },
			{ leftLineNumber: 4, leftText: 'D', rightLineNumber: 2, rightText: 'D', kind: 'context' },
		]);
	});
});

describe('UndoStack bounded capacity', () => {
	it('retains up to MAX_UNDO_BATCHES recent batches in LIFO order', () => {
		const stack = new UndoStack();
		expect(stack.push('empty', [])).toBeNull();
		for (let i = 1; i <= MAX_UNDO_BATCHES + 5; i++) {
			stack.push(`batch-${i}`, [
				{ path: 'A.md', beforeContent: `v${i - 1}`, afterContent: `v${i}`, matchCount: 1 },
			]);
		}
		expect(stack.size()).toBe(MAX_UNDO_BATCHES);
		expect(stack.peek()?.label).toBe(`batch-${MAX_UNDO_BATCHES + 5}`);
		const popped = stack.pop();
		expect(popped?.label).toBe(`batch-${MAX_UNDO_BATCHES + 5}`);
		const { result } = evaluateBatchUndo(popped!, { 'A.md': `v${MAX_UNDO_BATCHES + 5}` });
		expect(result.restored).toBe(1);
	});
});

import type {
	FileReplacePlan,
	MatchItem,
	NoteInput,
	NoteMetadataInput,
	PlanOptions,
	ReplaceQuery,
	ScopeFilter,
	SideBySideDiffRow,
	SkippedFileEntry,
	UndoBatchEntry,
	UndoBatchResult,
	VaultReplacePlanResult,
} from './types';
import { evaluateBatchUndo } from './undo';

export const FREE_FILE_LIMIT = 50;
export const MAX_REGEX_PATTERN_LENGTH = 500;
export const MAX_REGEX_QUANTIFIERS = 20;
export const MAX_REGEX_GROUP_DEPTH = 6;
export const MAX_REGEX_REPEAT_BOUND = 1000;
export const DEFAULT_MAX_MATCHES_PER_FILE = 2000;
export const DEFAULT_MAX_ITERATIONS_PER_FILE = 10000;
export const MAX_REGEX_FILE_CHARS = 500000;

const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

interface CharMask {
	ascii: Uint8Array;
	nonAscii: boolean;
}

function emptyMask(): CharMask {
	return { ascii: new Uint8Array(128), nonAscii: false };
}

function fullLineMask(): CharMask {
	const ascii = new Uint8Array(128);
	ascii.fill(1);
	ascii[10] = 0;
	ascii[13] = 0;
	return { ascii, nonAscii: true };
}

function fullAnyMask(): CharMask {
	const ascii = new Uint8Array(128);
	ascii.fill(1);
	return { ascii, nonAscii: true };
}

function cloneMask(src: CharMask): CharMask {
	const ascii = new Uint8Array(128);
	ascii.set(src.ascii);
	return { ascii, nonAscii: src.nonAscii };
}

function unionInto(target: CharMask, other: CharMask): void {
	for (let i = 0; i < 128; i++) {
		if (other.ascii[i] === 1) target.ascii[i] = 1;
	}
	if (other.nonAscii) target.nonAscii = true;
}

function masksOverlap(a: CharMask, b: CharMask): boolean {
	if (a.nonAscii && b.nonAscii) return true;
	for (let i = 0; i < 128; i++) {
		if (a.ascii[i] === 1 && b.ascii[i] === 1) return true;
	}
	return false;
}

function addCharToMask(mask: CharMask, ch: string, caseSensitive: boolean): void {
	const code = ch.codePointAt(0);
	if (code === undefined) return;
	if (code >= 128) {
		mask.nonAscii = true;
		return;
	}
	mask.ascii[code] = 1;
	if (!caseSensitive) {
		const upper = ch.toUpperCase().codePointAt(0);
		const lower = ch.toLowerCase().codePointAt(0);
		if (upper !== undefined && upper < 128) mask.ascii[upper] = 1;
		if (lower !== undefined && lower < 128) mask.ascii[lower] = 1;
	}
}

function addEscapeToMask(mask: CharMask, esc: string, caseSensitive: boolean): void {
	if (esc === 'd') {
		for (let c = 48; c <= 57; c++) mask.ascii[c] = 1;
		return;
	}
	if (esc === 'D') {
		for (let c = 0; c < 128; c++) {
			if (c < 48 || c > 57) mask.ascii[c] = 1;
		}
		mask.nonAscii = true;
		return;
	}
	if (esc === 'w') {
		for (let c = 48; c <= 57; c++) mask.ascii[c] = 1;
		for (let c = 65; c <= 90; c++) mask.ascii[c] = 1;
		for (let c = 97; c <= 122; c++) mask.ascii[c] = 1;
		mask.ascii[95] = 1;
		return;
	}
	if (esc === 'W') {
		for (let c = 0; c < 128; c++) {
			const isWord = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
			if (!isWord) mask.ascii[c] = 1;
		}
		mask.nonAscii = true;
		return;
	}
	if (esc === 's') {
		for (const c of [9, 10, 11, 12, 13, 32]) mask.ascii[c] = 1;
		mask.nonAscii = true;
		return;
	}
	if (esc === 'S') {
		const ws = new Set([9, 10, 11, 12, 13, 32]);
		for (let c = 0; c < 128; c++) {
			if (!ws.has(c)) mask.ascii[c] = 1;
		}
		mask.nonAscii = true;
		return;
	}
	const controlMap: Record<string, number> = { n: 10, r: 13, t: 9, f: 12, v: 11, '0': 0 };
	const ctrl = controlMap[esc];
	if (ctrl !== undefined) {
		mask.ascii[ctrl] = 1;
		return;
	}
	addCharToMask(mask, esc, caseSensitive);
}

interface ParsedQuantifier {
	endIndex: number;
	min: number;
	max: number | null;
}

function readQuantifierAt(pattern: string, index: number): ParsedQuantifier | null {
	const ch = pattern[index];
	if (ch === '*') {
		const lazy = pattern[index + 1] === '?' ? 1 : 0;
		return { endIndex: index + 1 + lazy, min: 0, max: null };
	}
	if (ch === '+') {
		const lazy = pattern[index + 1] === '?' ? 1 : 0;
		return { endIndex: index + 1 + lazy, min: 1, max: null };
	}
	if (ch === '?') {
		const lazy = pattern[index + 1] === '?' ? 1 : 0;
		return { endIndex: index + 1 + lazy, min: 0, max: 1 };
	}
	if (ch === '{') {
		const close = pattern.indexOf('}', index + 1);
		if (close > index + 1) {
			const body = pattern.slice(index + 1, close);
			const m = /^(\d+)(?:,(\d*))?$/.exec(body);
			if (m) {
				const min = Number(m[1]);
				const max = m[2] === undefined ? min : m[2] === '' ? null : Number(m[2]);
				const lazy = pattern[close + 1] === '?' ? 1 : 0;
				return { endIndex: close + 1 + lazy, min, max };
			}
		}
	}
	return null;
}

function parseCharClass(
	pattern: string,
	openBracketIndex: number,
	caseSensitive: boolean,
): { endIndex: number; mask: CharMask; matchesAll: boolean } | null {
	let i = openBracketIndex + 1;
	let negated = false;
	if (pattern[i] === '^') {
		negated = true;
		i += 1;
	}
	const firstPos = i;
	const inner = emptyMask();
	let hasS = false;
	let hasUpperS = false;

	while (i < pattern.length) {
		const ch = pattern[i]!;
		if (ch === ']') {
			if (i === firstPos) {
				if (negated) {
					// Empty negated class [^] matches everything
					return { endIndex: i + 1, mask: fullAnyMask(), matchesAll: true };
				}
				return null;
			}
			const finalMask = emptyMask();
			if (negated) {
				for (let c = 0; c < 128; c++) {
					finalMask.ascii[c] = inner.ascii[c] === 1 ? 0 : 1;
				}
				finalMask.nonAscii = true;
			} else {
				unionInto(finalMask, inner);
			}
			const allAscii = finalMask.ascii.every((b) => b === 1);
			const matchesAll = (hasS && hasUpperS && !negated) || (allAscii && finalMask.nonAscii);
			return { endIndex: i + 1, mask: finalMask, matchesAll };
		}
		if (ch === '\\') {
			const next = pattern[i + 1];
			if (next === undefined) return null;
			if (next === 's') hasS = true;
			if (next === 'S') hasUpperS = true;
			addEscapeToMask(inner, next, caseSensitive);
			i += 2;
			continue;
		}
		// Check simple literal range a-z
		if (
			pattern[i + 1] === '-' &&
			pattern[i + 2] !== undefined &&
			pattern[i + 2] !== ']' &&
			pattern[i + 2] !== '\\'
		) {
			const startCode = ch.codePointAt(0) ?? 0;
			const endCode = pattern[i + 2]!.codePointAt(0) ?? 0;
			if (startCode <= endCode && endCode - startCode <= 128) {
				for (let cp = startCode; cp <= endCode; cp++) {
					addCharToMask(inner, String.fromCodePoint(cp), caseSensitive);
				}
			} else {
				inner.nonAscii = true;
			}
			i += 3;
			continue;
		}
		addCharToMask(inner, ch, caseSensitive);
		i += 1;
	}
	return null;
}

interface GroupFrame {
	lookaround: boolean;
	hasRepeater: boolean;
	hasBackref: boolean;
	canMatchEmpty: boolean;
	branchRequiredAtoms: number;
	currentBranchMask: CharMask;
	currentBranchHasFirst: boolean;
	branchMasks: CharMask[];
	prevUnboundedMask: CharMask | null;
}

function makeGroupFrame(lookaround: boolean): GroupFrame {
	return {
		lookaround,
		hasRepeater: false,
		hasBackref: false,
		canMatchEmpty: false,
		branchRequiredAtoms: 0,
		currentBranchMask: emptyMask(),
		currentBranchHasFirst: false,
		branchMasks: [],
		prevUnboundedMask: null,
	};
}

function finishBranch(frame: GroupFrame): void {
	if (frame.branchRequiredAtoms === 0) {
		frame.canMatchEmpty = true;
	}
	frame.branchMasks.push(frame.currentBranchHasFirst ? frame.currentBranchMask : fullAnyMask());
	frame.branchRequiredAtoms = 0;
	frame.currentBranchMask = emptyMask();
	frame.currentBranchHasFirst = false;
	frame.prevUnboundedMask = null;
}

/**
 * Validates a user-supplied regular expression for syntax, cross-platform compatibility,
 * and static ReDoS safety (nested quantifiers, repeated empty-capable groups, overlapping
 * repeated alternations, quantified backreferences, excessive bounds, and unbounded wildcard chains).
 */
export function validateRegexPattern(
	pattern: string,
	caseSensitive: boolean,
): { ok: true; regex: RegExp } | { ok: false; error: string } {
	if (pattern.length === 0) {
		return { ok: false, error: 'Regular expression pattern cannot be empty.' };
	}
	if (pattern.length > MAX_REGEX_PATTERN_LENGTH) {
		return {
			ok: false,
			error: `Regular expression exceeds the ${MAX_REGEX_PATTERN_LENGTH}-character safety limit.`,
		};
	}

	const stack: GroupFrame[] = [];
	let totalQuantifiers = 0;
	let unboundedWildcards = 0;
	let rootPrevUnboundedMask: CharMask | null = null;
	let i = 0;

	const recordAtom = (atomMask: CharMask, atomCanBeEmpty: boolean, quant: ParsedQuantifier | null, isWildcard: boolean): string | null => {
		if (quant) {
			totalQuantifiers += 1;
			if (totalQuantifiers > MAX_REGEX_QUANTIFIERS) {
				return `Regular expression exceeds the ${MAX_REGEX_QUANTIFIERS}-quantifier complexity limit.`;
			}
			if (
				quant.min > MAX_REGEX_REPEAT_BOUND ||
				(quant.max !== null && quant.max > MAX_REGEX_REPEAT_BOUND)
			) {
				return `Quantifier bound exceeds the ${MAX_REGEX_REPEAT_BOUND}-repeat safety limit.`;
			}
			if (quant.max !== null && quant.max < quant.min) {
				return 'Invalid quantifier range in regular expression.';
			}
			const nextAfterQuant = readQuantifierAt(pattern, quant.endIndex);
			if (nextAfterQuant) {
				return 'Invalid chained quantifiers in regular expression.';
			}
			const isRepeater = quant.max === null || (quant.max >= 2 && quant.min !== quant.max);
			if (isRepeater) {
				for (const frame of stack) {
					if (!frame.lookaround) frame.hasRepeater = true;
				}
				if (isWildcard && quant.max === null) {
					unboundedWildcards += 1;
					if (unboundedWildcards >= 3) {
						return 'Unsafe regular expression: 3 or more unbounded wildcards can cause slow backtracking.';
					}
				}
			}
		}

		const top = stack[stack.length - 1];
		const optional = atomCanBeEmpty || (quant !== null && quant.min === 0);
		if (!top || !top.lookaround) {
			const prevMask = top ? top.prevUnboundedMask : rootPrevUnboundedMask;
			const isUnbounded = quant !== null && quant.max === null;
			if (isUnbounded) {
				if (prevMask !== null && masksOverlap(prevMask, atomMask)) {
					return 'Unsafe regular expression: adjacent overlapping unbounded quantifiers can cause polynomial backtracking.';
				}
				if (top) {
					top.prevUnboundedMask = atomMask;
				} else {
					rootPrevUnboundedMask = atomMask;
				}
			} else if (!optional) {
				if (top) {
					top.prevUnboundedMask = null;
				} else {
					rootPrevUnboundedMask = null;
				}
			}
		}
		if (top && !top.lookaround) {
			if (!top.currentBranchHasFirst) {
				unionInto(top.currentBranchMask, atomMask);
				if (!optional) {
					top.currentBranchHasFirst = true;
				}
			}
			if (!optional) {
				top.branchRequiredAtoms += 1;
			}
		}
		return null;
	};

	while (i < pattern.length) {
		const ch = pattern[i]!;

		if (ch === '[') {
			const parsedClass = parseCharClass(pattern, i, caseSensitive);
			if (!parsedClass) {
				return { ok: false, error: 'Unclosed character class in regular expression.' };
			}
			const quant = readQuantifierAt(pattern, parsedClass.endIndex);
			const err = recordAtom(parsedClass.mask, false, quant, parsedClass.matchesAll);
			if (err) return { ok: false, error: err };
			i = quant ? quant.endIndex : parsedClass.endIndex;
			continue;
		}

		if (ch === '(') {
			if (pattern[i + 1] === '?' && pattern[i + 2] === '<' && (pattern[i + 3] === '=' || pattern[i + 3] === '!')) {
				return {
					ok: false,
					error: 'Lookbehind assertions are not supported across all mobile platforms.',
				};
			}
			if (stack.length >= MAX_REGEX_GROUP_DEPTH) {
				return {
					ok: false,
					error: `Regular expression exceeds the ${MAX_REGEX_GROUP_DEPTH}-level group nesting limit.`,
				};
			}
			let headerLen = 1;
			let lookaround = false;
			if (pattern[i + 1] === '?') {
				const sub = pattern[i + 2];
				if (sub === ':' || sub === '=' || sub === '!') {
					headerLen = 3;
					lookaround = sub === '=' || sub === '!';
				} else if (sub === '<') {
					const closeName = pattern.indexOf('>', i + 3);
					if (closeName > i + 3) {
						headerLen = closeName - i + 1;
					}
				}
			}
			stack.push(makeGroupFrame(lookaround));
			i += headerLen;
			continue;
		}

		if (ch === '|') {
			const top = stack[stack.length - 1];
			if (top) {
				finishBranch(top);
			} else {
				rootPrevUnboundedMask = null;
			}
			i += 1;
			continue;
		}

		if (ch === ')') {
			const frame = stack.pop();
			if (!frame) {
				return { ok: false, error: 'Unmatched closing parenthesis in regular expression.' };
			}
			finishBranch(frame);
			const quant = readQuantifierAt(pattern, i + 1);
			const isRepeatedGroup = quant !== null && (quant.max === null || quant.max >= 2);
			if (isRepeatedGroup && !frame.lookaround) {
				if (frame.hasRepeater) {
					return {
						ok: false,
						error: 'Unsafe regular expression: nested quantifiers inside a repeated group can cause catastrophic backtracking.',
					};
				}
				if (frame.hasBackref) {
					return {
						ok: false,
						error: 'Unsafe regular expression: backreferences inside a repeated group can cause catastrophic backtracking.',
					};
				}
				if (frame.canMatchEmpty) {
					return {
						ok: false,
						error: 'Unsafe regular expression: repeated group can match empty text and cause catastrophic backtracking.',
					};
				}
				if (frame.branchMasks.length >= 2) {
					for (let a = 0; a < frame.branchMasks.length; a++) {
						for (let b = a + 1; b < frame.branchMasks.length; b++) {
							if (masksOverlap(frame.branchMasks[a]!, frame.branchMasks[b]!)) {
								return {
									ok: false,
									error: 'Unsafe regular expression: overlapping alternatives inside a repeated group can cause catastrophic backtracking.',
								};
							}
						}
					}
				}
			}
			const combinedMask = emptyMask();
			for (const bm of frame.branchMasks) unionInto(combinedMask, bm);
			if (frame.hasBackref) {
				for (const parent of stack) {
					if (!parent.lookaround) parent.hasBackref = true;
				}
			}
			if (frame.hasRepeater) {
				for (const parent of stack) {
					if (!parent.lookaround) parent.hasRepeater = true;
				}
			}
			const err = recordAtom(
				frame.lookaround ? emptyMask() : combinedMask,
				frame.lookaround || frame.canMatchEmpty,
				quant,
				false,
			);
			if (err) return { ok: false, error: err };
			i = quant ? quant.endIndex : i + 1;
			continue;
		}

		if (ch === '^' || ch === '$') {
			const quant = readQuantifierAt(pattern, i + 1);
			if (quant) {
				return { ok: false, error: 'Unsafe regular expression: quantified line anchor.' };
			}
			i += 1;
			continue;
		}

		if (ch === '\\') {
			const next = pattern[i + 1];
			if (next === undefined) {
				return { ok: false, error: 'Trailing backslash in regular expression.' };
			}
			if (next === 'b' || next === 'B') {
				const quant = readQuantifierAt(pattern, i + 2);
				if (quant) {
					return { ok: false, error: 'Unsafe regular expression: quantified word boundary.' };
				}
				i += 2;
				continue;
			}
			if (next >= '1' && next <= '9') {
				let endRef = i + 2;
				while (endRef < pattern.length && pattern[endRef]! >= '0' && pattern[endRef]! <= '9') {
					endRef += 1;
				}
				const quant = readQuantifierAt(pattern, endRef);
				if (quant && (quant.max === null || quant.max >= 2)) {
					return {
						ok: false,
						error: 'Unsafe regular expression: quantified backreferences can cause catastrophic backtracking.',
					};
				}
				for (const frame of stack) {
					if (!frame.lookaround) frame.hasBackref = true;
				}
				const err = recordAtom(fullLineMask(), true, quant, false);
				if (err) return { ok: false, error: err };
				i = quant ? quant.endIndex : endRef;
				continue;
			}
			if (next === 'k' && pattern[i + 2] === '<') {
				const closeAngle = pattern.indexOf('>', i + 3);
				if (closeAngle < 0) {
					return { ok: false, error: 'Unclosed named backreference in regular expression.' };
				}
				const quant = readQuantifierAt(pattern, closeAngle + 1);
				if (quant && (quant.max === null || quant.max >= 2)) {
					return {
						ok: false,
						error: 'Unsafe regular expression: quantified backreferences can cause catastrophic backtracking.',
					};
				}
				for (const frame of stack) {
					if (!frame.lookaround) frame.hasBackref = true;
				}
				const err = recordAtom(fullLineMask(), true, quant, false);
				if (err) return { ok: false, error: err };
				i = quant ? quant.endIndex : closeAngle + 1;
				continue;
			}
			let escEnd = i + 2;
			const m = emptyMask();
			if (next === 'x' && /^[0-9a-fA-F]{2}$/.test(pattern.slice(i + 2, i + 4))) {
				const cp = parseInt(pattern.slice(i + 2, i + 4), 16);
				addCharToMask(m, String.fromCodePoint(cp), caseSensitive);
				escEnd = i + 4;
			} else if (next === 'u' && pattern[i + 2] === '{') {
				const closeBrace = pattern.indexOf('}', i + 3);
				const hex = closeBrace > i + 3 ? pattern.slice(i + 3, closeBrace) : '';
				if (/^[0-9a-fA-F]{1,6}$/.test(hex)) {
					const cp = parseInt(hex, 16);
					if (cp <= 0x10ffff) addCharToMask(m, String.fromCodePoint(cp), caseSensitive);
					escEnd = closeBrace + 1;
				} else {
					addEscapeToMask(m, next, caseSensitive);
				}
			} else if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(pattern.slice(i + 2, i + 6))) {
				const cp = parseInt(pattern.slice(i + 2, i + 6), 16);
				addCharToMask(m, String.fromCodePoint(cp), caseSensitive);
				escEnd = i + 6;
			} else {
				addEscapeToMask(m, next, caseSensitive);
			}
			const quant = readQuantifierAt(pattern, escEnd);
			const err = recordAtom(cloneMask(m), false, quant, false);
			if (err) return { ok: false, error: err };
			i = quant ? quant.endIndex : escEnd;
			continue;
		}

		if (ch === '.' ) {
			const quant = readQuantifierAt(pattern, i + 1);
			const err = recordAtom(fullLineMask(), false, quant, true);
			if (err) return { ok: false, error: err };
			i = quant ? quant.endIndex : i + 1;
			continue;
		}

		if (ch === '*' || ch === '+' || ch === '?') {
			return { ok: false, error: `Nothing to repeat before "${ch}" in regular expression.` };
		}

		const m = emptyMask();
		addCharToMask(m, ch, caseSensitive);
		const quant = readQuantifierAt(pattern, i + 1);
		const err = recordAtom(m, false, quant, false);
		if (err) return { ok: false, error: err };
		i = quant ? quant.endIndex : i + 1;
	}

	if (stack.length > 0) {
		return { ok: false, error: 'Unclosed group parenthesis in regular expression.' };
	}

	const flags = caseSensitive ? 'gm' : 'gim';
	try {
		return { ok: true, regex: new RegExp(pattern, flags) };
	} catch (e) {
		return {
			ok: false,
			error: `Invalid regular expression: ${e instanceof Error ? e.message : 'syntax error'}`,
		};
	}
}

/**
 * Expands ECMAScript-style replacement tokens ($1..$99, $&, $`, $', $$, $<name>).
 */
export function expandRegexReplacement(
	template: string,
	matchedText: string,
	captures: readonly (string | undefined)[],
	namedGroups: Record<string, string | undefined> | undefined,
	matchOffset: number,
	fullText: string,
): string {
	if (!template.includes('$')) return template;
	let out = '';
	let i = 0;
	while (i < template.length) {
		const ch = template[i]!;
		if (ch !== '$' || i + 1 >= template.length) {
			out += ch;
			i += 1;
			continue;
		}
		const next = template[i + 1]!;
		if (next === '$') {
			out += '$';
			i += 2;
			continue;
		}
		if (next === '&') {
			out += matchedText;
			i += 2;
			continue;
		}
		if (next === '`') {
			out += fullText.slice(0, matchOffset);
			i += 2;
			continue;
		}
		if (next === "'") {
			out += fullText.slice(matchOffset + matchedText.length);
			i += 2;
			continue;
		}
		if (next === '<') {
			if (namedGroups === undefined) {
				out += '$<';
				i += 2;
				continue;
			}
			const close = template.indexOf('>', i + 2);
			if (close < 0) {
				out += '$<';
				i += 2;
				continue;
			}
			const groupName = template.slice(i + 2, close);
			out += namedGroups[groupName] ?? '';
			i = close + 1;
			continue;
		}
		if (next >= '0' && next <= '9') {
			const second = template[i + 2];
			if (second !== undefined && second >= '0' && second <= '9') {
				const twoDigit = Number(next + second);
				if (twoDigit >= 1 && twoDigit <= captures.length) {
					out += captures[twoDigit - 1] ?? '';
					i += 3;
					continue;
				}
			}
			const oneDigit = Number(next);
			if (oneDigit >= 1 && oneDigit <= captures.length) {
				out += captures[oneDigit - 1] ?? '';
				i += 2;
				continue;
			}
		}
		out += ch;
		i += 1;
	}
	return out;
}

function codePointBefore(text: string, index: number): string {
	if (index <= 0) return '';
	const low = text.charCodeAt(index - 1);
	if (low >= 0xdc00 && low <= 0xdfff && index >= 2) {
		const high = text.charCodeAt(index - 2);
		if (high >= 0xd800 && high <= 0xdbff) {
			return text.slice(index - 2, index);
		}
	}
	return text[index - 1] ?? '';
}

function codePointAfter(text: string, index: number): string {
	if (index >= text.length) return '';
	const cp = text.codePointAt(index);
	if (cp === undefined) return '';
	return String.fromCodePoint(cp);
}

function isWordChar(ch: string): boolean {
	return ch !== '' && WORD_CHAR_RE.test(ch);
}

export function hasWholeWordBoundaries(text: string, start: number, end: number): boolean {
	if (end <= start) return false;
	const prev = codePointBefore(text, start);
	const next = codePointAfter(text, end);
	return !isWordChar(prev) && !isWordChar(next);
}

interface LineIndex {
	starts: number[];
	lines: string[];
}

function buildLineIndex(text: string): LineIndex {
	const starts: number[] = [0];
	const lines: string[] = [];
	let lineStart = 0;
	for (let i = 0; i < text.length; i++) {
		if (text[i] === '\n') {
			const end = i > lineStart && text[i - 1] === '\r' ? i - 1 : i;
			lines.push(text.slice(lineStart, end));
			lineStart = i + 1;
			starts.push(lineStart);
		}
	}
	const tailEnd = text.length > lineStart && text[text.length - 1] === '\r' ? text.length - 1 : text.length;
	lines.push(text.slice(lineStart, tailEnd));
	return { starts, lines };
}

function locateLine(lineIndex: LineIndex, offset: number): { line: number; col: number; lineStart: number } {
	const { starts } = lineIndex;
	let lo = 0;
	let hi = starts.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if (starts[mid]! <= offset) {
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	const idx = Math.max(0, hi);
	const lineStart = starts[idx]!;
	return {
		line: idx + 1,
		col: offset - lineStart + 1,
		lineStart,
	};
}

export function matchIdFor(path: string, index: number, start: number, end: number): string {
	return `${path}#${index}:${start}-${end}`;
}

function escapeRegex(literal: string): string {
	return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function findMatchesInNote(
	path: string,
	content: string,
	query: ReplaceQuery,
	compiledRegex: RegExp | null,
	options: PlanOptions = {},
): { ok: true; matches: MatchItem[] } | { ok: false; reason: string } {
	const maxMatches = options.maxMatchesPerFile ?? DEFAULT_MAX_MATCHES_PER_FILE;
	const maxIterations = options.maxIterationsPerFile ?? DEFAULT_MAX_ITERATIONS_PER_FILE;

	if (query.find.length === 0) {
		return { ok: false, reason: 'Search query cannot be empty.' };
	}

	if (query.useRegex) {
		if (content.length > MAX_REGEX_FILE_CHARS) {
			return {
				ok: false,
				reason: `Skipped file larger than ${MAX_REGEX_FILE_CHARS} characters in regular expression mode.`,
			};
		}
		if (!compiledRegex) {
			return { ok: false, reason: 'Regular expression was not compiled.' };
		}
	}

	const matches: MatchItem[] = [];
	let lineIndex: LineIndex | null = null;

	const pushMatch = (start: number, end: number, matchedText: string, replacementText: string): boolean => {
		if (matches.length >= maxMatches) {
			return false;
		}
		lineIndex ??= buildLineIndex(content);
		const loc = locateLine(lineIndex, start);
		const lineBefore = lineIndex.lines[loc.line - 1] ?? '';
		const relStart = start - loc.lineStart;
		const endLoc = end - loc.lineStart > lineBefore.length ? locateLine(lineIndex, end) : loc;
		const endLine = lineIndex.lines[endLoc.line - 1] ?? '';
		const suffix = endLine.slice(Math.min(endLine.length, end - endLoc.lineStart));
		const lineAfterPreview = `${lineBefore.slice(0, relStart)}${replacementText}${suffix}`;
		const index = matches.length;
		matches.push({
			id: matchIdFor(path, index, start, end),
			index,
			start,
			end,
			line: loc.line,
			col: loc.col,
			matchedText,
			replacementText,
			lineBefore,
			lineAfterPreview,
		});
		return true;
	};

	if (!query.useRegex) {
		if (query.caseSensitive) {
			let pos = 0;
			while (pos <= content.length - query.find.length) {
				const foundAt = content.indexOf(query.find, pos);
				if (foundAt < 0) break;
				const endAt = foundAt + query.find.length;
				if (query.wholeWord && !hasWholeWordBoundaries(content, foundAt, endAt)) {
					pos = foundAt + 1;
					continue;
				}
				if (!pushMatch(foundAt, endAt, query.find, query.replaceWith)) {
					return {
						ok: false,
						reason: `Exceeded the ${maxMatches}-match per-file safety limit.`,
					};
				}
				pos = Math.max(endAt, foundAt + 1);
			}
			return { ok: true, matches };
		}

		const plainRx = new RegExp(escapeRegex(query.find), 'gi');
		plainRx.lastIndex = 0;
		while (plainRx.lastIndex <= content.length) {
			const execRes = plainRx.exec(content);
			if (!execRes) break;
			const matchedText = execRes[0];
			const foundAt = execRes.index;
			const endAt = foundAt + matchedText.length;
			if (query.wholeWord && !hasWholeWordBoundaries(content, foundAt, endAt)) {
				const stepCp = content.codePointAt(foundAt);
				plainRx.lastIndex = foundAt + (stepCp !== undefined && stepCp > 0xffff ? 2 : 1);
				continue;
			}
			if (!pushMatch(foundAt, endAt, matchedText, query.replaceWith)) {
				return {
					ok: false,
					reason: `Exceeded the ${maxMatches}-match per-file safety limit.`,
				};
			}
			if (matchedText.length === 0) {
				if (plainRx.lastIndex >= content.length) break;
				const cp = content.codePointAt(plainRx.lastIndex);
				plainRx.lastIndex += cp !== undefined && cp > 0xffff ? 2 : 1;
			}
		}
		return { ok: true, matches };
	}

	if (compiledRegex === null) {
		return { ok: false, reason: 'Regular expression was not compiled.' };
	}
	const rx = new RegExp(compiledRegex.source, compiledRegex.flags);
	rx.lastIndex = 0;
	let steps = 0;
	while (rx.lastIndex <= content.length) {
		steps += 1;
		if (steps > maxIterations) {
			return {
				ok: false,
				reason: `Exceeded the ${maxIterations}-iteration regular expression budget in this file.`,
			};
		}
		const execRes = rx.exec(content);
		if (!execRes) break;
		const matchedText = execRes[0];
		const start = execRes.index;
		const end = start + matchedText.length;

		if (query.wholeWord && !hasWholeWordBoundaries(content, start, end)) {
			const stepCp = content.codePointAt(start);
			rx.lastIndex = start + (stepCp !== undefined && stepCp > 0xffff ? 2 : 1);
			continue;
		}

		const captures = execRes.slice(1);
		const replacementText = expandRegexReplacement(
			query.replaceWith,
			matchedText,
			captures,
			execRes.groups,
			start,
			content,
		);
		if (!pushMatch(start, end, matchedText, replacementText)) {
			return {
				ok: false,
				reason: `Exceeded the ${maxMatches}-match per-file safety limit.`,
			};
		}

		if (matchedText.length === 0) {
			if (rx.lastIndex >= content.length) break;
			const cp = content.codePointAt(rx.lastIndex);
			rx.lastIndex += cp !== undefined && cp > 0xffff ? 2 : 1;
		}
	}

	return { ok: true, matches };
}

/**
 * Applies all matches (or only matches whose id is in selectedIds) to content,
 * preserving every byte and line ending outside the matched spans verbatim.
 */
export function applySelectedMatches(
	content: string,
	matches: readonly MatchItem[],
	selectedIds?: ReadonlySet<string>,
): { output: string; appliedCount: number } {
	const chosen = selectedIds ? matches.filter((m) => selectedIds.has(m.id)) : matches;
	if (chosen.length === 0) {
		return { output: content, appliedCount: 0 };
	}
	const ordered = [...chosen].sort((a, b) => a.start - b.start || a.end - b.end);
	let out = '';
	let cursor = 0;
	let appliedCount = 0;
	for (const m of ordered) {
		if (m.start < cursor || m.end > content.length) continue;
		if (content.slice(m.start, m.end) !== m.matchedText) continue;
		out += content.slice(cursor, m.start) + m.replacementText;
		cursor = m.end;
		appliedCount += 1;
	}
	out += content.slice(cursor);
	return { output: out, appliedCount };
}

function splitDisplayLines(text: string): string[] {
	const clean = text.startsWith('\uFEFF') ? text.slice(1) : text;
	return clean.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
}

interface RawEditOp {
	kind: 'equal' | 'delete' | 'insert';
	leftIdx?: number;
	rightIdx?: number;
}

function computeMiddleEdits(left: readonly string[], right: readonly string[]): RawEditOp[] {
	const n = left.length;
	const m = right.length;
	if (n === 0 && m === 0) return [];
	if (n === 0) {
		return right.map((_, j) => ({ kind: 'insert', rightIdx: j }));
	}
	if (m === 0) {
		return left.map((_, i) => ({ kind: 'delete', leftIdx: i }));
	}

	// Fallback linear alignment for very large changed regions so diffing never stalls
	if (n * m > 40000) {
		const ops: RawEditOp[] = [];
		const common = Math.min(n, m);
		for (let k = 0; k < common; k++) {
			if (left[k] === right[k]) {
				ops.push({ kind: 'equal', leftIdx: k, rightIdx: k });
			} else {
				ops.push({ kind: 'delete', leftIdx: k });
				ops.push({ kind: 'insert', rightIdx: k });
			}
		}
		for (let i = common; i < n; i++) ops.push({ kind: 'delete', leftIdx: i });
		for (let j = common; j < m; j++) ops.push({ kind: 'insert', rightIdx: j });
		return ops;
	}

	const cols = m + 1;
	const dp = new Int32Array((n + 1) * cols);
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			if (left[i] === right[j]) {
				dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)]! + 1;
			} else {
				const down = dp[(i + 1) * cols + j]!;
				const across = dp[i * cols + (j + 1)]!;
				dp[i * cols + j] = down >= across ? down : across;
			}
		}
	}

	const ops: RawEditOp[] = [];
	let i = 0;
	let j = 0;
	while (i < n && j < m) {
		if (left[i] === right[j]) {
			ops.push({ kind: 'equal', leftIdx: i, rightIdx: j });
			i += 1;
			j += 1;
		} else if (dp[(i + 1) * cols + j]! >= dp[i * cols + (j + 1)]!) {
			ops.push({ kind: 'delete', leftIdx: i });
			i += 1;
		} else {
			ops.push({ kind: 'insert', rightIdx: j });
			j += 1;
		}
	}
	while (i < n) {
		ops.push({ kind: 'delete', leftIdx: i });
		i += 1;
	}
	while (j < m) {
		ops.push({ kind: 'insert', rightIdx: j });
		j += 1;
	}
	return ops;
}

/**
 * Generates side-by-side diff rows pairing original and replaced lines with 1-based line numbers.
 */
export function buildSideBySideDiff(
	originalContent: string,
	updatedContent: string,
	contextLines = 1,
): SideBySideDiffRow[] {
	if (originalContent === updatedContent) return [];
	const leftLines = splitDisplayLines(originalContent);
	const rightLines = splitDisplayLines(updatedContent);

	let prefix = 0;
	while (
		prefix < leftLines.length &&
		prefix < rightLines.length &&
		leftLines[prefix] === rightLines[prefix]
	) {
		prefix += 1;
	}

	let leftEnd = leftLines.length;
	let rightEnd = rightLines.length;
	while (
		leftEnd > prefix &&
		rightEnd > prefix &&
		leftLines[leftEnd - 1] === rightLines[rightEnd - 1]
	) {
		leftEnd -= 1;
		rightEnd -= 1;
	}

	const allRows: SideBySideDiffRow[] = [];
	for (let k = 0; k < prefix; k++) {
		allRows.push({
			leftLineNumber: k + 1,
			leftText: leftLines[k]!,
			rightLineNumber: k + 1,
			rightText: rightLines[k]!,
			kind: 'context',
		});
	}

	const midLeft = leftLines.slice(prefix, leftEnd);
	const midRight = rightLines.slice(prefix, rightEnd);
	const edits = computeMiddleEdits(midLeft, midRight);

	let p = 0;
	while (p < edits.length) {
		const op = edits[p]!;
		if (op.kind === 'equal') {
			const li = prefix + op.leftIdx!;
			const ri = prefix + op.rightIdx!;
			allRows.push({
				leftLineNumber: li + 1,
				leftText: leftLines[li]!,
				rightLineNumber: ri + 1,
				rightText: rightLines[ri]!,
				kind: 'context',
			});
			p += 1;
			continue;
		}

		const deletes: number[] = [];
		const inserts: number[] = [];
		while (p < edits.length && edits[p]!.kind !== 'equal') {
			const cur = edits[p]!;
			if (cur.kind === 'delete') deletes.push(prefix + cur.leftIdx!);
			else inserts.push(prefix + cur.rightIdx!);
			p += 1;
		}
		const pairCount = Math.max(deletes.length, inserts.length);
		for (let k = 0; k < pairCount; k++) {
			const d = deletes[k];
			const a = inserts[k];
			if (d !== undefined && a !== undefined) {
				allRows.push({
					leftLineNumber: d + 1,
					leftText: leftLines[d]!,
					rightLineNumber: a + 1,
					rightText: rightLines[a]!,
					kind: 'modified',
				});
			} else if (d !== undefined) {
				allRows.push({
					leftLineNumber: d + 1,
					leftText: leftLines[d]!,
					rightLineNumber: null,
					rightText: '',
					kind: 'removed',
				});
			} else if (a !== undefined) {
				allRows.push({
					leftLineNumber: null,
					leftText: '',
					rightLineNumber: a + 1,
					rightText: rightLines[a]!,
					kind: 'added',
				});
			}
		}
	}

	const suffixLen = leftLines.length - leftEnd;
	for (let k = 0; k < suffixLen; k++) {
		const li = leftEnd + k;
		const ri = rightEnd + k;
		allRows.push({
			leftLineNumber: li + 1,
			leftText: leftLines[li]!,
			rightLineNumber: ri + 1,
			rightText: rightLines[ri]!,
			kind: 'context',
		});
	}

	if (contextLines < 0) return allRows;

	const keep = new Uint8Array(allRows.length);
	for (let idx = 0; idx < allRows.length; idx++) {
		if (allRows[idx]!.kind !== 'context') {
			const lo = Math.max(0, idx - contextLines);
			const hi = Math.min(allRows.length - 1, idx + contextLines);
			for (let c = lo; c <= hi; c++) keep[c] = 1;
		}
	}
	return allRows.filter((_, idx) => keep[idx] === 1);
}

// ---------- Scope filters & lightweight metadata extraction ----------

export function normalizeFolderPrefix(raw: string): string {
	return raw
		.trim()
		.replace(/\\/g, '/')
		.replace(/^\/+|\/+$/g, '')
		.replace(/\/+/g, '/');
}

export function normalizeTagName(raw: string): string {
	return raw
		.trim()
		.replace(/^#+/, '')
		.replace(/\/+$/g, '')
		.toLowerCase();
}

export function hasScopeFilter(scope: ScopeFilter): boolean {
	return (
		normalizeFolderPrefix(scope.folderPrefix) !== '' ||
		normalizeTagName(scope.tag) !== '' ||
		scope.frontmatterFilter.trim() !== ''
	);
}

function unquoteYamlScalar(raw: string): string {
	const trimmed = raw.trim();
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
	) {
		return trimmed.slice(1, -1);
	}
	// Strip trailing inline YAML comment when preceded by whitespace
	const commentMatch = /^(\S.*?|\S)\s+#.*$/.exec(trimmed);
	return commentMatch ? commentMatch[1]!.trim() : trimmed;
}

function splitFlowArray(inner: string): string[] {
	const items: string[] = [];
	let cur = '';
	let quote: '"' | "'" | null = null;
	for (let i = 0; i < inner.length; i++) {
		const ch = inner[i]!;
		if (quote) {
			if (ch === '\\' && i + 1 < inner.length) {
				cur += ch + inner[i + 1]!;
				i += 1;
				continue;
			}
			if (ch === quote) quote = null;
			cur += ch;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			cur += ch;
			continue;
		}
		if (ch === ',') {
			const cleaned = unquoteYamlScalar(cur);
			if (cleaned !== '') items.push(cleaned);
			cur = '';
			continue;
		}
		cur += ch;
	}
	const tail = unquoteYamlScalar(cur);
	if (tail !== '') items.push(tail);
	return items;
}

interface ParsedNoteMetadata {
	tags: Set<string>;
	frontmatter: Map<string, string[]>;
}

function scalarValuesOf(raw: unknown): string[] {
	if (raw === null || raw === undefined) return [''];
	if (typeof raw === 'string') return [raw.trim()];
	if (typeof raw === 'number' || typeof raw === 'boolean') return [String(raw)];
	if (Array.isArray(raw)) {
		const out: string[] = [];
		for (const item of raw) {
			for (const s of scalarValuesOf(item)) {
				if (s !== '') out.push(s);
			}
		}
		return out;
	}
	return [];
}

function addTagTokens(target: Set<string>, rawValue: string): void {
	for (const part of rawValue.split(/[\s,]+/)) {
		const norm = normalizeTagName(part);
		if (norm !== '') target.add(norm);
	}
}

export function extractNoteMetadata(content: string, cached?: NoteMetadataInput): ParsedNoteMetadata {
	const tags = new Set<string>();
	const frontmatter = new Map<string, string[]>();

	const clean = content.startsWith('\uFEFF') ? content.slice(1) : content;
	const lines = clean.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
	let bodyStartLine = 0;

	if (lines[0] !== undefined && /^---[ \t]*$/.test(lines[0])) {
		let closeLine = -1;
		for (let idx = 1; idx < lines.length; idx++) {
			if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[idx]!)) {
				closeLine = idx;
				break;
			}
		}
		if (closeLine > 0) {
			bodyStartLine = closeLine + 1;
			let activeKey: string | null = null;
			for (let idx = 1; idx < closeLine; idx++) {
				const line = lines[idx]!;
				if (/^\s*(?:#.*)?$/.test(line)) continue;
				const listMatch = /^\s*-\s+(.*)$/.exec(line);
				if (listMatch && activeKey !== null) {
					const val = unquoteYamlScalar(listMatch[1]!);
					const arr = frontmatter.get(activeKey) ?? [];
					arr.push(val);
					frontmatter.set(activeKey, arr);
					continue;
				}
				const kvMatch = /^([A-Za-z0-9_.-]+(?:\s+[A-Za-z0-9_.-]+)*)\s*:\s*(.*)$/.exec(line);
				if (kvMatch) {
					const key = kvMatch[1]!.trim();
					const rest = kvMatch[2]!.trim();
					activeKey = key;
					if (rest === '' || rest.startsWith('#')) {
						if (!frontmatter.has(key)) frontmatter.set(key, []);
					} else if (rest.startsWith('[') && rest.endsWith(']')) {
						frontmatter.set(key, splitFlowArray(rest.slice(1, -1)));
						activeKey = null;
					} else {
						frontmatter.set(key, [unquoteYamlScalar(rest)]);
						activeKey = null;
					}
				} else {
					activeKey = null;
				}
			}
		}
	}

	for (const tagKey of ['tags', 'tag']) {
		const fmTags = frontmatter.get(tagKey);
		if (fmTags) {
			for (const v of fmTags) addTagTokens(tags, v);
		}
	}

	// Scan inline #tags in the Markdown body outside fenced and inline code
	let fenceMarker: string | null = null;
	for (let idx = bodyStartLine; idx < lines.length; idx++) {
		const line = lines[idx]!;
		const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
		if (fenceMatch) {
			const mark = fenceMatch[1]![0]!;
			if (fenceMarker === null) fenceMarker = mark;
			else if (fenceMarker === mark) fenceMarker = null;
			continue;
		}
		if (fenceMarker !== null) continue;

		const strippedInline = line.replace(/`[^`]*`/g, ' ');
		const tagRegex = /(^|[\s([{"'])(#[A-Za-z0-9_/-]*[A-Za-z_/-][A-Za-z0-9_/-]*)/g;
		let tm: RegExpExecArray | null;
		while ((tm = tagRegex.exec(strippedInline)) !== null) {
			const norm = normalizeTagName(tm[2]!);
			if (norm !== '') tags.add(norm);
		}
	}

	if (cached?.tags) {
		for (const t of cached.tags) {
			const norm = normalizeTagName(t);
			if (norm !== '') tags.add(norm);
		}
	}

	if (cached?.frontmatter) {
		for (const [key, rawVal] of Object.entries(cached.frontmatter)) {
			if (key === 'position') continue;
			const vals = scalarValuesOf(rawVal);
			frontmatter.set(key, vals);
			if (key === 'tags' || key === 'tag') {
				for (const v of vals) addTagTokens(tags, v);
			}
		}
	}

	return { tags, frontmatter };
}

export function parseFrontmatterFilter(
	raw: string,
): { ok: true; filter: { key: string; value: string | null } | null } | { ok: false; error: string } {
	const trimmed = raw.trim();
	if (trimmed === '') return { ok: true, filter: null };
	const eq = trimmed.indexOf('=');
	if (eq === 0) {
		return { ok: false, error: 'Frontmatter filter needs a property name before "=".' };
	}
	if (eq < 0) {
		return { ok: true, filter: { key: trimmed, value: null } };
	}
	const key = trimmed.slice(0, eq).trim();
	if (key === '') {
		return { ok: false, error: 'Frontmatter filter needs a property name before "=".' };
	}
	const value = unquoteYamlScalar(trimmed.slice(eq + 1));
	return { ok: true, filter: { key, value } };
}

export function matchesScope(
	note: NoteInput,
	scope: ScopeFilter,
	parsedFmFilter: { key: string; value: string | null } | null,
): boolean {
	const folderPrefix = normalizeFolderPrefix(scope.folderPrefix);
	if (folderPrefix !== '') {
		const normPath = note.path.replace(/\\/g, '/').replace(/^\/+/, '');
		if (!normPath.startsWith(`${folderPrefix}/`)) {
			return false;
		}
	}

	const wantTag = normalizeTagName(scope.tag);
	const needMeta = wantTag !== '' || parsedFmFilter !== null;
	if (!needMeta) return true;

	const meta = extractNoteMetadata(note.content, note.metadata);

	if (wantTag !== '') {
		let tagMatched = false;
		for (const t of meta.tags) {
			if (t === wantTag || t.startsWith(`${wantTag}/`)) {
				tagMatched = true;
				break;
			}
		}
		if (!tagMatched) return false;
	}

	if (parsedFmFilter !== null) {
		const values = meta.frontmatter.get(parsedFmFilter.key);
		if (values === undefined) return false;
		if (parsedFmFilter.value !== null) {
			const want = parsedFmFilter.value;
			if (!values.some((v) => v === want)) {
				return false;
			}
		}
	}

	return true;
}

// ---------- Vault-wide batch planner ----------

export function planVaultReplace(
	notes: readonly NoteInput[],
	query: ReplaceQuery,
	scope: ScopeFilter,
	isProUser: boolean,
	options: PlanOptions = {},
): VaultReplacePlanResult {
	if (query.find.length === 0) {
		return { ok: false, error: 'Enter search text to find matches.' };
	}
	if (query.useRegex && !isProUser) return { ok: false, error: 'Regular expression mode requires Pro.', proSurface: 'regex' };
	if (hasScopeFilter(scope) && !isProUser) return { ok: false, error: 'Scope filters require Pro.', proSurface: 'scope' };

	const fmParsed = parseFrontmatterFilter(scope.frontmatterFilter);
	if (!fmParsed.ok) {
		return { ok: false, error: fmParsed.error };
	}

	let compiledRegex: RegExp | null = null;
	if (query.useRegex) {
		const validated = validateRegexPattern(query.find, query.caseSensitive);
		if (!validated.ok) {
			return { ok: false, error: validated.error };
		}
		compiledRegex = validated.regex;
	}

	const sorted = [...notes].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	const diffContextLines = options.diffContextLines ?? 1;

	let scopedFiles = 0;
	const matchingFiles: FileReplacePlan[] = [];
	const skippedFiles: SkippedFileEntry[] = [];

	for (const note of sorted) {
		if (!matchesScope(note, scope, fmParsed.filter)) {
			continue;
		}
		scopedFiles += 1;
		const found = findMatchesInNote(note.path, note.content, query, compiledRegex, options);
		if (!found.ok) {
			skippedFiles.push({ path: note.path, reason: found.reason });
			continue;
		}
		if (found.matches.length === 0) {
			continue;
		}
		const { output } = applySelectedMatches(note.content, found.matches);
		const diffRows = buildSideBySideDiff(note.content, output, diffContextLines);
		matchingFiles.push({
			path: note.path,
			originalContent: note.content,
			updatedContent: output,
			matches: found.matches,
			diffRows,
		});
	}

	const totalMatchingFiles = matchingFiles.length;
	let files = matchingFiles;
	let cappedByFreeLimit = false;
	let omittedFileCount = 0;

	if (!isProUser && matchingFiles.length > FREE_FILE_LIMIT) {
		files = matchingFiles.slice(0, FREE_FILE_LIMIT);
		cappedByFreeLimit = true;
		omittedFileCount = totalMatchingFiles - FREE_FILE_LIMIT;
	}

	const totalMatches = files.reduce((sum, f) => sum + f.matches.length, 0);

	return {
		ok: true,
		scannedFiles: sorted.length,
		scopedFiles,
		totalMatchingFiles,
		totalMatches,
		files,
		cappedByFreeLimit,
		omittedFileCount,
		skippedFiles,
	};
}

// ---------- Golden vector runner ----------

export interface GoldenPlanInput {
	action: 'plan-and-apply';
	notes: NoteInput[];
	query: ReplaceQuery;
	scope?: Partial<ScopeFilter>;
	isPro: boolean;
	selectedFiles?: string[];
	selectedMatchIds?: string[];
	diffContextLines?: number;
}

export interface GoldenUndoInput {
	action: 'undo';
	batch: Pick<UndoBatchEntry, 'label' | 'files'>;
	currentVaultFiles: Record<string, string | undefined>;
}

export type GoldenCaseInput = GoldenPlanInput | GoldenUndoInput;

export interface GoldenPlanOutput {
	ok: boolean;
	error?: string;
	proSurface?: string;
	totalMatchingFiles?: number;
	includedFileCount?: number;
	totalMatches?: number;
	cappedByFreeLimit?: boolean;
	omittedFileCount?: number;
	filesUpdated?: number;
	matchesReplaced?: number;
	updatedVault?: Record<string, string>;
	diffRowsByFile?: Record<string, SideBySideDiffRow[]>;
}

export interface GoldenUndoOutput {
	result: UndoBatchResult;
	nextVaultFiles: Record<string, string>;
}

export function runGoldenCase(input: GoldenCaseInput): GoldenPlanOutput | GoldenUndoOutput {
	if (input.action === 'undo') {
		return evaluateBatchUndo(input.batch, input.currentVaultFiles);
	}

	const scope: ScopeFilter = {
		folderPrefix: input.scope?.folderPrefix ?? '',
		tag: input.scope?.tag ?? '',
		frontmatterFilter: input.scope?.frontmatterFilter ?? '',
	};
	const plan = planVaultReplace(input.notes, input.query, scope, input.isPro, {
		diffContextLines: input.diffContextLines ?? 1,
	});
	if (!plan.ok) {
		return {
			ok: false,
			error: plan.error,
			...(plan.proSurface ? { proSurface: plan.proSurface } : {}),
		};
	}

	const fileSet = input.selectedFiles ? new Set(input.selectedFiles) : null;
	const matchSet = input.selectedMatchIds ? new Set(input.selectedMatchIds) : null;

	const updatedVault: Record<string, string> = {};
	for (const n of input.notes) {
		updatedVault[n.path] = n.content;
	}

	let filesUpdated = 0;
	let matchesReplaced = 0;
	const diffRowsByFile: Record<string, SideBySideDiffRow[]> = {};

	for (const fp of plan.files) {
		diffRowsByFile[fp.path] = fp.diffRows;
		if (fileSet && !fileSet.has(fp.path)) continue;
		const applied = applySelectedMatches(fp.originalContent, fp.matches, matchSet ?? undefined);
		if (applied.appliedCount > 0 && applied.output !== fp.originalContent) {
			updatedVault[fp.path] = applied.output;
			filesUpdated += 1;
			matchesReplaced += applied.appliedCount;
		}
	}

	return {
		ok: true,
		totalMatchingFiles: plan.totalMatchingFiles,
		includedFileCount: plan.files.length,
		totalMatches: plan.totalMatches,
		cappedByFreeLimit: plan.cappedByFreeLimit,
		omittedFileCount: plan.omittedFileCount,
		filesUpdated,
		matchesReplaced,
		updatedVault,
		diffRowsByFile,
	};
}

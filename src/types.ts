export type ProUpgradeSurface =
	| 'free-limit'
	| 'regex'
	| 'scope'
	| 'diff'
	| 'presets'
	| 'undo'
	| 'settings';

export interface ReplaceQuery {
	find: string;
	replaceWith: string;
	caseSensitive: boolean;
	wholeWord: boolean;
	useRegex: boolean;
}

export interface ScopeFilter {
	folderPrefix: string;
	tag: string;
	frontmatterFilter: string;
}

export interface ReplacePreset {
	id: string;
	name: string;
	query: ReplaceQuery;
	scope: ScopeFilter;
}

export interface NoteMetadataInput {
	tags?: string[];
	frontmatter?: Record<string, unknown>;
}

export interface NoteInput {
	path: string;
	content: string;
	metadata?: NoteMetadataInput;
}

export interface MatchItem {
	id: string;
	index: number;
	start: number;
	end: number;
	line: number;
	col: number;
	matchedText: string;
	replacementText: string;
	lineBefore: string;
	lineAfterPreview: string;
}

export type DiffRowKind = 'context' | 'modified' | 'removed' | 'added';

export interface SideBySideDiffRow {
	leftLineNumber: number | null;
	leftText: string;
	rightLineNumber: number | null;
	rightText: string;
	kind: DiffRowKind;
}

export interface FileReplacePlan {
	path: string;
	originalContent: string;
	updatedContent: string;
	matches: MatchItem[];
	diffRows: SideBySideDiffRow[];
}

export interface SkippedFileEntry {
	path: string;
	reason: string;
}

export interface VaultReplacePlanSuccess {
	ok: true;
	scannedFiles: number;
	scopedFiles: number;
	totalMatchingFiles: number;
	totalMatches: number;
	files: FileReplacePlan[];
	cappedByFreeLimit: boolean;
	omittedFileCount: number;
	skippedFiles: SkippedFileEntry[];
}

export interface VaultReplacePlanFailure {
	ok: false;
	error: string;
	proSurface?: ProUpgradeSurface;
}

export type VaultReplacePlanResult = VaultReplacePlanSuccess | VaultReplacePlanFailure;

export interface PlanOptions {
	diffContextLines?: number;
	maxMatchesPerFile?: number;
	maxIterationsPerFile?: number;
}

export interface FileApplyOutcome {
	path: string;
	status: 'updated' | 'skipped';
	matchesReplaced: number;
	reason?: string;
}

export interface BatchApplyResult {
	filesUpdated: number;
	matchesReplaced: number;
	filesSkipped: number;
	outcomes: FileApplyOutcome[];
	undoBatchId: string | null;
}

export interface UndoFileSnapshot {
	path: string;
	beforeContent: string;
	afterContent: string;
	matchCount: number;
}

export interface UndoBatchEntry {
	id: string;
	label: string;
	timestamp: number;
	files: UndoFileSnapshot[];
}

export interface UndoFileOutcome {
	path: string;
	status: 'restored' | 'conflict' | 'missing';
	reason?: string;
}

export interface UndoBatchResult {
	label: string;
	restored: number;
	conflicts: number;
	missing: number;
	outcomes: UndoFileOutcome[];
}

export interface VaultGlobalReplaceSettings {
	defaultCaseSensitive: boolean;
	defaultWholeWord: boolean;
	diffContextLines: number;
	showStatusBar: boolean;
	presets: ReplacePreset[];
}

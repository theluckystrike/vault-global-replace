import type { UndoBatchEntry, UndoBatchResult, UndoFileOutcome, UndoFileSnapshot } from './types';

export const MAX_UNDO_BATCHES = 20;
export const MAX_UNDO_TOTAL_CHARS = 8_000_000;

function batchCharSize(entry: UndoBatchEntry): number {
	let total = 0;
	for (const f of entry.files) {
		total += f.beforeContent.length + f.afterContent.length;
	}
	return total;
}

export class UndoStack {
	private readonly entries: UndoBatchEntry[] = [];
	private totalChars = 0;
	private seq = 0;

	push(label: string, files: UndoFileSnapshot[], now = Date.now()): UndoBatchEntry | null {
		if (files.length === 0) return null;
		this.seq += 1;
		const entry: UndoBatchEntry = {
			id: `batch-${now}-${this.seq}`,
			label,
			timestamp: now,
			files: files.map((f) => ({ ...f })),
		};
		this.entries.push(entry);
		this.totalChars += batchCharSize(entry);
		while (
			this.entries.length > MAX_UNDO_BATCHES ||
			(this.entries.length > 1 && this.totalChars > MAX_UNDO_TOTAL_CHARS)
		) {
			const evicted = this.entries.shift();
			if (evicted) {
				this.totalChars -= batchCharSize(evicted);
			}
		}
		return entry;
	}

	pop(): UndoBatchEntry | null {
		const popped = this.entries.pop() ?? null;
		if (popped) {
			this.totalChars = Math.max(0, this.totalChars - batchCharSize(popped));
		}
		return popped;
	}

	peek(): UndoBatchEntry | null {
		return this.entries[this.entries.length - 1] ?? null;
	}

	size(): number {
		return this.entries.length;
	}

	clear(): void {
		this.entries.length = 0;
		this.totalChars = 0;
	}
}

/**
 * Pure atomic undo planner used by both golden vectors and vault undo verification.
 * Compares each snapshot's post-batch content against current vault content before restoring.
 */
export function evaluateBatchUndo(
	batch: Pick<UndoBatchEntry, 'label' | 'files'>,
	currentVaultFiles: Record<string, string | undefined>,
): { result: UndoBatchResult; nextVaultFiles: Record<string, string> } {
	const nextVaultFiles: Record<string, string> = {};
	for (const [path, text] of Object.entries(currentVaultFiles)) {
		if (text !== undefined) nextVaultFiles[path] = text;
	}

	const outcomes: UndoFileOutcome[] = [];
	let restored = 0;
	let conflicts = 0;
	let missing = 0;

	for (const snap of batch.files) {
		const current = currentVaultFiles[snap.path];
		if (current === undefined) {
			missing += 1;
			outcomes.push({
				path: snap.path,
				status: 'missing',
				reason: 'File no longer exists in the vault.',
			});
			continue;
		}
		if (current !== snap.afterContent) {
			conflicts += 1;
			outcomes.push({
				path: snap.path,
				status: 'conflict',
				reason: 'File was edited externally after the batch ran.',
			});
			continue;
		}
		nextVaultFiles[snap.path] = snap.beforeContent;
		restored += 1;
		outcomes.push({
			path: snap.path,
			status: 'restored',
		});
	}

	return {
		result: {
			label: batch.label,
			restored,
			conflicts,
			missing,
			outcomes,
		},
		nextVaultFiles,
	};
}

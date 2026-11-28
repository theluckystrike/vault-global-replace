import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runGoldenCase, type GoldenCaseInput } from '../src/engine';

describe('golden vectors for vault-global-replace', () => {
	it('passes all golden spec vectors when present', () => {
		const vectorPath = resolve(__dirname, '../../../packages/spec/vectors/vault-global-replace.json');
		if (!existsSync(vectorPath)) return;
		const vectors = JSON.parse(readFileSync(vectorPath, 'utf8')) as {
			cases: Array<{ name: string; args: unknown[]; expected: unknown }>;
		};
		for (const c of vectors.cases) {
			expect(runGoldenCase(c.args[0] as unknown as GoldenCaseInput), c.name).toEqual(c.expected);
		}
	});
});

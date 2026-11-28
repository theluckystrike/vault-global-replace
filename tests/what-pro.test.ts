import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { missingGates, whatProModel, whatProUrl } from '../src/license/github-obsidian';
import { PRO_FEATURES } from '../src/pro-features';
import { PRO_UI, SPONSORS } from '../src/pro';
import { SAMPLE_REPLACE_DATA, whatProFeatures } from '../src/what-pro';
import manifest from '../manifest.json';

const ROOT = join(import.meta.dirname, '..');
const read = (file: string): string | null => {
	try {
		return readFileSync(join(ROOT, file), 'utf8');
	} catch {
		return null;
	}
};

const runDemo = (id: string): HTMLElement => {
	const el = document.createElement('div');
	const feature = whatProFeatures().find((f) => f.id === id);
	if (!feature) throw new Error(`missing feature ${id}`);
	feature.demo(el);
	return el;
};

describe('What Pro adds: feature list and source gates', () => {
	it('lists all 5 Pro features with clean single-sentence descriptions', () => {
		expect(PRO_FEATURES.map((f) => f.id)).toEqual([
			'unlimited',
			'regex',
			'scope',
			'diff-and-presets',
			'undo',
		]);
		for (const f of PRO_FEATURES) {
			expect(f.line).toMatch(/^[A-Z].{20,160}\.$/);
		}
		expect(whatProFeatures().map((f) => f.line)).toEqual(PRO_FEATURES.map((f) => f.line));
	});

	it('verifies every listed Pro feature has its exact gate in src', () => {
		expect(missingGates(PRO_FEATURES, read)).toEqual([]);
	});

	it('negative control: detects a missing gate in src', () => {
		const fake = {
			id: 'ghost',
			line: 'Sync replacements to an external server.',
			gate: { file: 'src/main.ts', text: "if (!this.needPro('Remote sync')) return;" },
		};
		expect(missingGates([...PRO_FEATURES, fake], read)).toEqual(['ghost']);
	});

	it('matches the README Pro section lines and price text', () => {
		const readme = read('README.md') ?? '';
		const section = readme.slice(readme.indexOf('\n## Pro\n'));
		expect(section.startsWith('\n## Pro\n')).toBe(true);
		for (const f of PRO_FEATURES) {
			expect(section).toContain(`\n- ${f.line}\n`);
		}
		expect(section).toContain(PRO_UI.priceText);
	});
});

describe('What Pro adds: price, Sponsor URL, and demos', () => {
	it('builds the one-time Sponsor button URL with metadata_source', () => {
		const model = whatProModel(
			null,
			{ pluginId: manifest.id, features: PRO_FEATURES, priceText: PRO_UI.priceText },
			SPONSORS,
		);
		expect(model.sponsorText).toBe('Sponsor $15 once');
		expect(model.sponsorUrl).toBe(
			'https://github.com/sponsors/theluckystrike/sponsorships?tier_id=666162&frequency=one-time&metadata_source=vault-global-replace-whatpro-all',
		);
		expect(model.sponsorUrl).toBe(whatProUrl(SPONSORS, manifest.id));
		expect(model.priceText).toBe(PRO_UI.priceText);
	});

	it('runs all 5 interactive demos cleanly without mutating sample data', () => {
		const before = JSON.stringify(SAMPLE_REPLACE_DATA);
		for (const f of PRO_FEATURES) {
			const el = runDemo(f.id);
			expect(el.querySelectorAll('code').length).toBeGreaterThan(0);
			expect(el.textContent).not.toContain('could not run');
		}
		expect(JSON.stringify(SAMPLE_REPLACE_DATA)).toBe(before);
	});

	it('wires command, settings item, and Pro notice link', () => {
		const main = read('src/main.ts') ?? '';
		const settings = read('src/settings.ts') ?? '';
		expect(main).toContain(
			"this.addCommand({ id: 'what-pro-adds', name: WHAT_PRO_TITLE, callback: () => this.openWhatPro() });",
		);
		expect(main).toContain('bindWhatPro(() => this.openWhatPro());');
		expect(settings).toContain('sponsorsSettingItemsWithWhatPro(p.pro, PRO_UI, () => p.openWhatPro())');
		expect(read('src/pro.ts')).toContain('showProNoticeWithWhatPro(manager, lead, () => whatPro?.());');
	});
});

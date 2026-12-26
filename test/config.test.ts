import {
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
} from 'vitest';
import {
	defaultConfig,
	loadConfigFromPath,
	setReviewerModel,
	setReviewScope,
} from '../src/config.ts';

describe('config', () => {
	let dir: string;
	let filePath: string;

	beforeEach(async () => {
		dir = await mkdtemp(path.join(tmpdir(), 'pi-agent-review-config-'));
		filePath = path.join(dir, 'config.json');
	});

	afterEach(async () => {
		await rm(dir, {recursive: true, force: true});
	});

	it('returns default config when file is missing', async () => {
		const result = await loadConfigFromPath(filePath);
		expect(result).toEqual({ok: true, value: defaultConfig});
	});

	it('loads valid config with canonical fields', async () => {
		await writeFile(filePath, JSON.stringify({
			review: {
				input: false,
				output: true,
				timeoutMs: 10_000,
				consecutiveDenialLimit: 2,
				rollingDenialLimit: 5,
				maxOutputChunks: 4,
			},
			reviewer: {
				provider: 'anthropic',
				model: 'claude-sonnet-4',
			},
		}));

		const result = await loadConfigFromPath(filePath);
		expect(result).toEqual({
			ok: true,
			value: {
				review: {
					input: false,
					output: true,
					timeoutMs: 10_000,
					consecutiveDenialLimit: 2,
					rollingDenialLimit: 5,
					maxOutputChunks: 4,
				},
				reviewer: {
					provider: 'anthropic',
					model: 'claude-sonnet-4',
				},
			},
		});
	});

	it('falls back to legacy reviewInput/reviewOutput when canonical keys are absent', async () => {
		await writeFile(filePath, JSON.stringify({
			review: {
				reviewInput: false,
				reviewOutput: false,
				denyOnReviewerFailure: true,
			},
			reviewer: {
				type: 'direct-model',
				provider: 'openai',
				model: 'gpt-5',
			},
		}));

		const result = await loadConfigFromPath(filePath);
		expect(result).toEqual({
			ok: true,
			value: {
				...defaultConfig,
				review: {
					...defaultConfig.review,
					input: false,
					output: false,
				},
				reviewer: {
					provider: 'openai',
					model: 'gpt-5',
				},
			},
		});
	});

	it('fails closed when canonical input has an invalid type even if legacy key is valid', async () => {
		await writeFile(filePath, JSON.stringify({
			review: {
				input: 'yes',
				reviewInput: true,
			},
		}));

		const result = await loadConfigFromPath(filePath);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain('review.input');
		}
	});

	it('fails closed on malformed JSON, non-object root, and bad sections', async () => {
		const cases = [
			'{bad json',
			'[]',
			JSON.stringify({review: 'invalid'}),
			JSON.stringify({reviewer: 42}),
			JSON.stringify({review: {maxOutputChunks: 0}}),
			JSON.stringify({reviewer: {provider: '  '}}),
		];

		for (const content of cases) {
			// eslint-disable-next-line no-await-in-loop
			await writeFile(filePath, content);
			// eslint-disable-next-line no-await-in-loop
			const result = await loadConfigFromPath(filePath);
			expect(result.ok, content).toBe(false);
		}
	});

	it('persists model and scope updates without writing legacy fields', async () => {
		await writeFile(filePath, JSON.stringify({
			review: {reviewInput: false, denyOnReviewerFailure: true},
			reviewer: {type: 'direct-model', provider: 'current', model: 'current'},
		}));

		const scopeResult = await setReviewScope(filePath, {output: false});
		expect(scopeResult.ok).toBe(true);

		const modelResult = await setReviewerModel(filePath, 'anthropic/claude-haiku');
		expect(modelResult.ok).toBe(true);

		const written = JSON.parse(await readFile(filePath, 'utf8')) as Record<string, Record<string, unknown>>;
		expect(written.review).toMatchObject({input: false, output: false});
		expect(written.review).not.toHaveProperty('reviewInput');
		expect(written.review).not.toHaveProperty('reviewOutput');
		expect(written.review).not.toHaveProperty('denyOnReviewerFailure');
		expect(written.reviewer).toEqual({provider: 'anthropic', model: 'claude-haiku'});
	});

	it('rejects invalid reviewer model specs', async () => {
		const invalid = await setReviewerModel(filePath, 'invalid');
		const noModel = await setReviewerModel(filePath, 'openai/');
		const noProvider = await setReviewerModel(filePath, '/gpt-5');
		const current = await setReviewerModel(filePath, 'current');
		expect(invalid.ok).toBe(false);
		expect(noModel.ok).toBe(false);
		expect(noProvider.ok).toBe(false);
		expect(current.ok).toBe(true);
	});
});

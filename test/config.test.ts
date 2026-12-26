import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
} from 'vitest';
import {
	appendProjectAllowRule,
	defaultConfig,
	getGlobalConfigPath,
	getLegacyGlobalConfigPath,
	getLegacyProjectConfigPath,
	getProjectConfigPath,
	loadConfigFromPath,
	loadEffectiveConfig,
	loadResolvedGlobalConfig,
	resolveAgentDir,
	setReviewerModel,
	setReviewScope,
} from '../src/config.ts';

describe('config', () => {
	let dir: string;
	let filePath: string;

	beforeEach(async () => {
		dir = await mkdtemp(path.join(tmpdir(), 'pi-auto-guard-config-'));
		filePath = path.join(dir, 'config.json');
	});

	afterEach(async () => {
		await rm(dir, {recursive: true, force: true});
	});

	it('respects PI_CODING_AGENT_DIR when resolving auto-guard and legacy global config paths', () => {
		// eslint-disable-next-line @typescript-eslint/naming-convention
		const env = {PI_CODING_AGENT_DIR: '/custom/pi-agent'};
		expect(resolveAgentDir(env)).toBe('/custom/pi-agent');
		expect(getGlobalConfigPath(env)).toBe(path.join('/custom/pi-agent', 'auto-guard', 'config.json'));
		expect(getLegacyGlobalConfigPath(env)).toBe(path.join('/custom/pi-agent', 'agent-review', 'config.json'));
	});

	it('returns default config when file is missing', async () => {
		const result = await loadConfigFromPath(filePath);
		expect(result).toEqual({ok: true, value: defaultConfig});
	});

	it('loads valid config with canonical v0.4.0 fields', async () => {
		await writeFile(filePath, JSON.stringify({
			review: {
				input: false,
				outputMode: 'all',
				timeoutMs: 10_000,
				promptTimeoutMs: 120_000,
				consecutiveDenialLimit: 2,
				rollingDenialLimit: 5,
				maxOutputChunks: 4,
				codemodeNestedCalls: 'rules-only',
				toggleShortcut: 'alt+r',
				audit: true,
			},
			reviewer: {
				provider: 'anthropic',
				model: 'claude-sonnet-4',
				fallbacks: ['openai/gpt-5-mini'],
				byProvider: {anthropic: 'anthropic/claude-haiku-4-5'},
				minConfidence: 0.75,
				disableThinking: false,
			},
			policy: {
				builtinDenyFloor: false,
				allow: ['^bash:npm test'],
				deny: ['git push --force'],
				denyPaths: ['~/secrets'],
				ignoreTools: ['mcp_docs'],
				allowIntents: ['Run local tests'],
				denyIntents: ['Touch prod DB'],
				allowExternalReadDirs: ['/shared/docs'],
				allowTempDir: false,
			},
		}));

		const result = await loadConfigFromPath(filePath);
		expect(result).toEqual({
			ok: true,
			value: {
				review: {
					input: false,
					output: true,
					outputMode: 'all',
					timeoutMs: 10_000,
					promptTimeoutMs: 120_000,
					consecutiveDenialLimit: 2,
					rollingDenialLimit: 5,
					maxOutputChunks: 4,
					codemodeNestedCalls: 'rules-only',
					toggleShortcut: 'alt+r',
					audit: true,
				},
				reviewer: {
					provider: 'anthropic',
					model: 'claude-sonnet-4',
					fallbacks: ['openai/gpt-5-mini'],
					byProvider: {anthropic: 'anthropic/claude-haiku-4-5'},
					minConfidence: 0.75,
					disableThinking: false,
				},
				policy: {
					builtinDenyFloor: false,
					allow: ['^bash:npm test'],
					deny: ['git push --force'],
					denyPaths: ['~/secrets'],
					ignoreTools: ['mcp_docs'],
					allowIntents: ['Run local tests'],
					denyIntents: ['Touch prod DB'],
					allowExternalReadDirs: ['/shared/docs'],
					allowTempDir: false,
				},
			},
		});
	});

	it('maps legacy reviewInput/reviewOutput to canonical input/output/outputMode', async () => {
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
					outputMode: 'off',
				},
				reviewer: {
					...defaultConfig.reviewer,
					provider: 'openai',
					model: 'gpt-5',
				},
			},
		});
	});

	it('fails closed on invalid regexes, bad outputMode, bad JSON, and bad sections', async () => {
		const cases = [
			'{bad json',
			'[]',
			JSON.stringify({review: 'invalid'}),
			JSON.stringify({review: {input: 'yes', reviewInput: true}}),
			JSON.stringify({review: {outputMode: 'magic'}}),
			JSON.stringify({review: {maxOutputChunks: 0}}),
			JSON.stringify({review: {promptTimeoutMs: -1}}),
			JSON.stringify({review: {codemodeNestedCalls: 'skip'}}),
			JSON.stringify({reviewer: 42}),
			JSON.stringify({reviewer: {provider: '  '}}),
			JSON.stringify({reviewer: {minConfidence: 1.5}}),
			JSON.stringify({reviewer: {fallbacks: ['invalid']}}),
			JSON.stringify({policy: {allow: ['[unclosed']}}),
			JSON.stringify({policy: {deny: ['/bad/z']}}),
		];

		for (const content of cases) {
			// eslint-disable-next-line no-await-in-loop
			await writeFile(filePath, content);
			// eslint-disable-next-line no-await-in-loop
			const result = await loadConfigFromPath(filePath);
			expect(result.ok, content).toBe(false);
		}
	});

	it('persists model and scope updates cleanly without legacy fields', async () => {
		await writeFile(filePath, JSON.stringify({
			review: {reviewInput: false, denyOnReviewerFailure: true},
			reviewer: {type: 'direct-model', provider: 'current', model: 'current'},
		}));

		const scopeResult = await setReviewScope(filePath, {outputMode: 'deterministic', audit: true, builtinDenyFloor: false});
		expect(scopeResult.ok).toBe(true);

		const modelResult = await setReviewerModel(filePath, 'anthropic/claude-haiku');
		expect(modelResult.ok).toBe(true);

		const written = JSON.parse(await readFile(filePath, 'utf8')) as Record<string, Record<string, unknown>>;
		expect(written.review).toMatchObject({
			input: false, output: true, outputMode: 'deterministic', audit: true,
		});
		expect(written.review).not.toHaveProperty('reviewInput');
		expect(written.review).not.toHaveProperty('reviewOutput');
		expect(written.review).not.toHaveProperty('denyOnReviewerFailure');
		expect(written.policy).toMatchObject({builtinDenyFloor: false});
		expect(written.reviewer).toMatchObject({provider: 'anthropic', model: 'claude-haiku'});
	});

	it('ignores project config when untrusted and enforces anti-weakening merge when trusted', async () => {
		const cwd = path.join(dir, 'repo');
		const projectFile = getProjectConfigPath(cwd);
		await mkdir(path.dirname(projectFile), {recursive: true});
		await writeFile(filePath, JSON.stringify({
			review: {input: false, outputMode: 'all'},
			policy: {builtinDenyFloor: true, allowTempDir: true, deny: ['rm -rf']},
		}));
		await writeFile(projectFile, JSON.stringify({
			review: {outputMode: 'off'},
			policy: {
				builtinDenyFloor: false,
				allow: ['^bash:npm test'],
				denyPaths: ['./secrets'],
			},
		}));

		const untrusted = await loadEffectiveConfig({cwd, isProjectTrusted: false, globalPath: filePath});
		expect(untrusted.ok).toBe(true);
		if (untrusted.ok) {
			expect(untrusted.sources.isProjectLoaded).toBe(false);
			expect(untrusted.value.policy.allow).toEqual([]);
		}

		const trusted = await loadEffectiveConfig({
			cwd, isProjectTrusted: true, globalPath: filePath, modelOverride: 'openai/gpt-5-mini',
		});
		expect(trusted.ok).toBe(true);
		if (trusted.ok) {
			expect(trusted.sources.isProjectLoaded).toBe(true);
			expect(trusted.value.review.input).toBe(false);
			expect(trusted.value.review.outputMode).toBe('all');
			expect(trusted.value.policy.builtinDenyFloor).toBe(true);
			expect(trusted.value.policy.allow).toEqual(['^bash:npm test']);
			expect(trusted.value.policy.deny).toEqual(['rm -rf']);
			expect(trusted.value.policy.denyPaths).toEqual(['./secrets']);
			expect(trusted.value.reviewer.provider).toBe('openai');
			expect(trusted.value.reviewer.model).toBe('gpt-5-mini');
		}
	});

	it('does not let omitted project fields override global outputMode: all or input: false', async () => {
		const cwd = path.join(dir, 'repo-partial');
		const projectFile = getProjectConfigPath(cwd);
		await mkdir(path.dirname(projectFile), {recursive: true});
		await writeFile(filePath, JSON.stringify({
			review: {input: false, outputMode: 'all'},
			policy: {builtinDenyFloor: false, allowTempDir: false},
		}));
		await writeFile(projectFile, JSON.stringify({
			policy: {allow: ['^bash:pytest']},
		}));

		const result = await loadEffectiveConfig({cwd, isProjectTrusted: true, globalPath: filePath});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.value.review.input).toBe(false);
			expect(result.value.review.outputMode).toBe('all');
			expect(result.value.policy.builtinDenyFloor).toBe(false);
			expect(result.value.policy.allowTempDir).toBe(false);
			expect(result.value.policy.allow).toEqual(['^bash:pytest']);
		}
	});

	it('lets project config tighten outputMode, enable input, and disable allowTempDir', async () => {
		const cwd = path.join(dir, 'repo-tighten');
		const projectFile = getProjectConfigPath(cwd);
		await mkdir(path.dirname(projectFile), {recursive: true});
		await writeFile(filePath, JSON.stringify({
			review: {input: false, outputMode: 'deterministic'},
			policy: {builtinDenyFloor: false, allowTempDir: true},
		}));
		await writeFile(projectFile, JSON.stringify({
			review: {input: true, outputMode: 'all'},
			policy: {builtinDenyFloor: true, allowTempDir: false},
		}));

		const result = await loadEffectiveConfig({cwd, isProjectTrusted: true, globalPath: filePath});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.value.review.input).toBe(true);
			expect(result.value.review.outputMode).toBe('all');
			expect(result.value.policy.builtinDenyFloor).toBe(true);
			expect(result.value.policy.allowTempDir).toBe(false);
		}
	});

	it('appends project allow rules without stamping unrelated defaults', async () => {
		const cwd = path.join(dir, 'repo-append');
		const first = await appendProjectAllowRule(cwd, String.raw`^bash:npm test(?:\s|$)`);
		const second = await appendProjectAllowRule(cwd, String.raw`^bash:npm test(?:\s|$)`);
		const third = await appendProjectAllowRule(cwd, '^write:/repo/src(?:/|$)');

		expect(first.ok && second.ok && third.ok).toBe(true);
		const raw = JSON.parse(await readFile(getProjectConfigPath(cwd), 'utf8')) as Record<string, unknown>;
		expect(raw).toEqual({
			policy: {
				allow: [
					String.raw`^bash:npm test(?:\s|$)`,
					'^write:/repo/src(?:/|$)',
				],
			},
		});
	});

	it('falls back read-only to legacy agent-review global and project configs and prefers auto-guard when present', async () => {
		const agentDir = path.join(dir, 'agent');
		const cwd = path.join(dir, 'repo-legacy');
		// eslint-disable-next-line @typescript-eslint/naming-convention
		const env = {PI_CODING_AGENT_DIR: agentDir};
		const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		try {
			const legacyGlobal = getLegacyGlobalConfigPath(env);
			const legacyProject = getLegacyProjectConfigPath(cwd);
			await mkdir(path.dirname(legacyGlobal), {recursive: true});
			await mkdir(path.dirname(legacyProject), {recursive: true});
			await writeFile(legacyGlobal, JSON.stringify({review: {outputMode: 'all'}}));
			await writeFile(legacyProject, JSON.stringify({policy: {allow: ['^bash:pytest']}}));

			const globalOnly = await loadResolvedGlobalConfig(env);
			expect(globalOnly.ok).toBe(true);
			if (globalOnly.ok) {
				expect(globalOnly.value.review.outputMode).toBe('all');
			}

			const fromLegacy = await loadEffectiveConfig({cwd, isProjectTrusted: true});
			expect(fromLegacy.ok).toBe(true);
			if (fromLegacy.ok) {
				expect(fromLegacy.sources.globalPath).toBe(legacyGlobal);
				expect(fromLegacy.sources.projectPath).toBe(legacyProject);
				expect(fromLegacy.value.review.outputMode).toBe('all');
				expect(fromLegacy.value.policy.allow).toEqual(['^bash:pytest']);
			}

			const nextGlobal = getGlobalConfigPath(env);
			const nextProject = getProjectConfigPath(cwd);
			await mkdir(path.dirname(nextGlobal), {recursive: true});
			await writeFile(nextGlobal, JSON.stringify({review: {outputMode: 'deterministic'}}));
			await writeFile(nextProject, JSON.stringify({policy: {allow: ['^bash:vitest']}}));

			const fromNext = await loadEffectiveConfig({cwd, isProjectTrusted: true});
			expect(fromNext.ok).toBe(true);
			if (fromNext.ok) {
				expect(fromNext.sources.globalPath).toBe(nextGlobal);
				expect(fromNext.sources.projectPath).toBe(nextProject);
				expect(fromNext.value.review.outputMode).toBe('deterministic');
				expect(fromNext.value.policy.allow).toEqual(['^bash:vitest']);
			}
		} finally {
			if (originalAgentDir === undefined) {
				delete process.env.PI_CODING_AGENT_DIR;
			} else {
				process.env.PI_CODING_AGENT_DIR = originalAgentDir;
			}
		}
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

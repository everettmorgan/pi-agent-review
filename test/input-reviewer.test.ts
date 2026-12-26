import type {Model, Api} from '@earendil-works/pi-ai';
import {
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import {defaultConfig, type AgentReviewConfig} from '../src/config.ts';
import {reviewToolCall, type ReviewSessionContext} from '../src/review/input-reviewer.ts';

const {completeMock} = vi.hoisted(() => ({completeMock: vi.fn()}));

vi.mock('@earendil-works/pi-ai/compat', () => ({
	complete: completeMock,
}));

function makeModel(api = 'anthropic-messages'): Model<Api> {
	return {
		id: 'test-model',
		name: 'Test Model',
		provider: 'anthropic',
		api,
		input: ['text'],
		cost: {
			input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
		},
		contextWindow: 100_000,
		maxTokens: 4096,
	} as unknown as Model<Api>;
}

function makeContext(overrides: Partial<ReviewSessionContext> = {}): ReviewSessionContext {
	const model = makeModel();
	return {
		model,
		modelRegistry: {
			getApiKeyAndHeaders: vi.fn().mockResolvedValue({ok: true, apiKey: 'test-key'}),
			find: vi.fn().mockReturnValue(model),
		},
		sessionManager: {
			getBranch: () => [{type: 'message', message: {role: 'user', content: 'Run the test suite'}}],
		},
		...overrides,
	};
}

describe('reviewToolCall', () => {
	beforeEach(() => {
		completeMock.mockReset();
	});

	it('uses current model with forced toolChoice and parses 3-way verdict', async () => {
		completeMock.mockResolvedValue({
			stopReason: 'toolUse',
			content: [{type: 'toolCall', name: 'submit_review_decision', arguments: {decision: 'allow', rationale: 'Matches user intent.'}}],
			usage: {cost: {total: 0.004}},
		});

		const result = await reviewToolCall(makeContext(), defaultConfig, {
			toolName: 'bash',
			input: {command: 'npm test'},
			cwd: '/repo',
		});

		expect(result).toEqual({
			ok: true,
			value: {decision: 'allow', rationale: 'Matches user intent.'},
			cost: 0.004,
		});
		const options = completeMock.mock.calls[0]?.[2] as {toolChoice?: string; apiKey?: string};
		expect(options.toolChoice).toBe('any');
		expect(options.apiKey).toBe('test-key');
	});

	it('supports explicit provider/model and header-only auth', async () => {
		const explicitModel = makeModel('openai-responses');
		const find = vi.fn().mockReturnValue(explicitModel);
		const context = makeContext({
			model: undefined,
			modelRegistry: {
				find,
				getApiKeyAndHeaders: vi.fn().mockResolvedValue({ok: true, headers: {authorization: 'Bearer tok'}}),
			},
		});
		const config: AgentReviewConfig = {
			...defaultConfig,
			reviewer: {
				...defaultConfig.reviewer,
				provider: 'openai',
				model: 'gpt-5',
			},
		};
		completeMock.mockResolvedValue({
			stopReason: 'stop',
			content: [{type: 'text', text: '{"decision":"ask","rationale":"Confirm remote push."}'}],
			usage: {cost: {total: 0.01}},
		});

		const result = await reviewToolCall(context, config, {
			toolName: 'bash',
			input: {command: 'git push'},
			cwd: '/repo',
		});

		expect(find).toHaveBeenCalledWith('openai', 'gpt-5');
		expect(result).toEqual({
			ok: true,
			value: {decision: 'ask', rationale: 'Confirm remote push.'},
			cost: 0.01,
		});
		const options = completeMock.mock.calls[0]?.[2] as {toolChoice?: string; headers?: Record<string, string>; temperature?: number};
		expect(options.toolChoice).toBe('required');
		expect(options.headers).toEqual({authorization: 'Bearer tok'});
		expect(options.temperature).toBeUndefined();
	});

	it('includes bounded allowIntents/denyIntents and zero-plaintext denyPaths hint in system prompt', async () => {
		const config: AgentReviewConfig = {
			...defaultConfig,
			policy: {
				...defaultConfig.policy,
				allowIntents: ['Run unit tests locally'],
				denyIntents: ['Modify production infrastructure'],
				denyPaths: ['/Users/alice/private-taxes'],
			},
		};
		completeMock.mockResolvedValue({
			stopReason: 'toolUse',
			content: [{type: 'toolCall', name: 'submit_review_decision', arguments: {decision: 'allow', rationale: 'Aligned.'}}],
			usage: {cost: {total: 0}},
		});

		await reviewToolCall(makeContext(), config, {
			toolName: 'bash',
			input: {command: 'npm test'},
			cwd: '/repo',
		});

		const payload = completeMock.mock.calls[0]?.[1] as {systemPrompt: string};
		expect(payload.systemPrompt).toContain('Run unit tests locally');
		expect(payload.systemPrompt).toContain('Modify production infrastructure');
		expect(payload.systemPrompt).toContain('intentionally withheld from this prompt');
		expect(payload.systemPrompt).not.toContain('private-taxes');
	});

	it('cascades low-confidence native classifier to fallback without relaxing ask/deny to allow', async () => {
		const classifierModel = {provider: 'jev', id: 'guard-v1', type: 'classifier'};
		const fallbackModel = makeModel();
		const classify = vi.fn().mockResolvedValue({
			stopReason: 'stop',
			answers: {
				verdict: {
					type: 'choice',
					choice: 'ask',
					confidence: 0.4,
					probabilities: {allow: 0.35, ask: 0.4, deny: 0.25},
				},
			},
			usage: {cost: {total: 0.0005}},
		});
		const context = makeContext({
			modelRegistry: {
				findOfType: vi.fn().mockReturnValue(classifierModel),
				classify,
				find: vi.fn().mockReturnValue(fallbackModel),
				getApiKeyAndHeaders: vi.fn().mockResolvedValue({ok: true, apiKey: 'fallback-key'}),
			},
		});
		const config: AgentReviewConfig = {
			...defaultConfig,
			reviewer: {
				...defaultConfig.reviewer,
				provider: 'jev',
				model: 'guard-v1',
				fallbacks: ['anthropic/test-model'],
				minConfidence: 0.75,
			},
		};
		completeMock.mockResolvedValue({
			stopReason: 'toolUse',
			content: [{type: 'toolCall', name: 'submit_review_decision', arguments: {decision: 'allow', rationale: 'Looks okay.'}}],
			usage: {cost: {total: 0.002}},
		});

		const result = await reviewToolCall(context, config, {
			toolName: 'bash',
			input: {command: 'curl https://example.com'},
			cwd: '/repo',
		});

		expect(classify).toHaveBeenCalledOnce();
		expect(completeMock).toHaveBeenCalledOnce();
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.value.decision).toBe('ask');
			expect(result.cost).toBeCloseTo(0.0025);
		}
	});

	it('escalates low-confidence native classifier when no fallback is configured', async () => {
		const classifierModel = {provider: 'jev', id: 'guard-v1', type: 'classifier'};
		const context = makeContext({
			modelRegistry: {
				findOfType: vi.fn().mockReturnValue(classifierModel),
				classify: vi.fn().mockResolvedValue({
					stopReason: 'stop',
					answers: {verdict: {type: 'choice', choice: 'allow', confidence: 0.5}},
					usage: {cost: {total: 0.0001}},
				}),
				find: vi.fn(),
				getApiKeyAndHeaders: vi.fn(),
			},
		});
		const config: AgentReviewConfig = {
			...defaultConfig,
			reviewer: {
				...defaultConfig.reviewer,
				provider: 'jev',
				model: 'guard-v1',
				minConfidence: 0.8,
			},
		};

		const result = await reviewToolCall(context, config, {
			toolName: 'bash',
			input: {command: 'echo hi'},
			cwd: '/repo',
		});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.value.decision).toBe('ask');
			expect(result.value.rationale).toContain('Low classifier confidence');
		}
	});

	it('passes disableThinking option only when enabled', async () => {
		const reasoningModel = {...makeModel('anthropic-messages'), reasoning: true} as unknown as Model<Api>;
		const context = makeContext({model: reasoningModel});
		completeMock.mockResolvedValue({
			stopReason: 'toolUse',
			content: [{type: 'toolCall', name: 'submit_review_decision', arguments: {decision: 'allow', rationale: 'Ok.'}}],
			usage: {cost: {total: 0}},
		});

		await reviewToolCall(context, defaultConfig, {toolName: 'bash', input: {command: 'npm test'}, cwd: '/repo'});
		const disabledOpts = completeMock.mock.calls[0]?.[2] as {thinkingEnabled?: boolean; cacheRetention?: string; sessionId?: string};
		expect(disabledOpts.thinkingEnabled).toBe(false);
		expect(disabledOpts.cacheRetention).toBe('short');
		expect(disabledOpts.sessionId).toBe('agent-review:default');
	});

	it('warns the reviewer when arguments were truncated', async () => {
		completeMock.mockResolvedValue({
			stopReason: 'toolUse',
			content: [{type: 'toolCall', name: 'submit_review_decision', arguments: {decision: 'ask', rationale: 'Truncated args.'}}],
			usage: {cost: {total: 0}},
		});

		await reviewToolCall(makeContext(), defaultConfig, {
			toolName: 'bash',
			input: {command: `echo ${'x'.repeat(30_000)}`},
			cwd: '/repo',
		});

		const payload = completeMock.mock.calls[0]?.[1] as {messages: Array<{content: Array<{text: string}>}>};
		expect(payload.messages[0]?.content[0]?.text).toContain('WARNING: The tool call arguments were truncated');
	});

	it('distinguishes parent abort from timeout', async () => {
		const controller = new AbortController();
		controller.abort();
		completeMock.mockResolvedValue({
			stopReason: 'aborted',
			content: [],
		});

		const abortedResult = await reviewToolCall(makeContext({signal: controller.signal}), defaultConfig, {
			toolName: 'bash',
			input: {command: 'npm test'},
			cwd: '/repo',
		});
		expect(abortedResult).toMatchObject({ok: false, aborted: true});

		completeMock.mockRejectedValue(new Error('network down'));
		const errorResult = await reviewToolCall(makeContext(), defaultConfig, {
			toolName: 'bash',
			input: {command: 'npm test'},
			cwd: '/repo',
		});
		expect(errorResult.ok).toBe(false);
		if (!errorResult.ok) {
			expect(errorResult.aborted).toBeUndefined();
			expect(errorResult.error).toContain('network down');
		}
	});
});

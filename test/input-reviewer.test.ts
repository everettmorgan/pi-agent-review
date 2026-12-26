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
			reviewer: {provider: 'openai', model: 'gpt-5'},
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
		const options = completeMock.mock.calls[0]?.[2] as {toolChoice?: string; headers?: Record<string, string>};
		expect(options.toolChoice).toBe('required');
		expect(options.headers).toEqual({authorization: 'Bearer tok'});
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

import process from 'node:process';
import type {ExtensionAPI, ExtensionCommandContext} from '@earendil-works/pi-coding-agent';
import {
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import * as ConfigModule from '../src/config.ts';
import agentReview from '../src/index.ts';
import type * as InputReviewer from '../src/review/input-reviewer.ts';
import {reviewLogEntryType} from '../src/ui/review-log.ts';

const {reviewToolCallMock, loadConfigMock} = vi.hoisted(() => ({
	reviewToolCallMock: vi.fn(),
	loadConfigMock: vi.fn(),
}));

vi.mock('../src/review/input-reviewer.ts', async importOriginal => ({
	...(await importOriginal<typeof InputReviewer>()),
	reviewToolCall: reviewToolCallMock,
}));

vi.mock('../src/config.ts', async importOriginal => ({
	...(await importOriginal<typeof ConfigModule>()),
	loadConfigFromPath: loadConfigMock,
}));

function makePiHarness(withEntryRenderer: boolean) {
	const handlers = new Map<string, Array<(...args: any[]) => any>>();
	let command: {handler: (args: string, context: ExtensionCommandContext) => Promise<void>} | undefined;
	const sendMessage = vi.fn();
	const appendEntry = vi.fn();
	const registerMessageRenderer = vi.fn();
	const registerEntryRenderer = vi.fn();

	const pi = {
		on(event: string, handler: (...args: any[]) => any) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerCommand(_name: string, definition: {handler: (args: string, context: ExtensionCommandContext) => Promise<void>}) {
			command = definition;
		},
		sendMessage,
		appendEntry,
		registerMessageRenderer,
		...(withEntryRenderer && {registerEntryRenderer}),
	} as unknown as ExtensionAPI;

	return {
		pi,
		handlers,
		getCommand: () => command,
		sendMessage,
		appendEntry,
		registerMessageRenderer,
		registerEntryRenderer,
	};
}

function makeContext(overrides: {selectChoice?: string} = {}) {
	const notify = vi.fn();
	const setStatus = vi.fn();
	const select = vi.fn().mockResolvedValue(overrides.selectChoice);
	const abort = vi.fn();
	const context = {
		cwd: process.cwd(),
		// eslint-disable-next-line @typescript-eslint/naming-convention
		hasUI: true,
		abort,
		ui: {notify, setStatus, select},
		sessionManager: {getBranch: () => []},
	} as unknown as ExtensionCommandContext;
	return {
		context, notify, setStatus, select, abort,
	};
}

describe('agentReview extension wiring', () => {
	beforeEach(() => {
		reviewToolCallMock.mockReset();
		loadConfigMock.mockReset();
		loadConfigMock.mockResolvedValue({ok: true, value: ConfigModule.defaultConfig});
	});

	it('preserves toggle and allowlist on fork, resets them on new/resume, and resets circuit breaker on agent_start', async () => {
		const harness = makePiHarness(false);
		agentReview(harness.pi);

		const command = harness.getCommand();
		const sessionStart = harness.handlers.get('session_start')?.[0];
		const agentStart = harness.handlers.get('agent_start')?.[0];
		const toolCall = harness.handlers.get('tool_call')?.[0];

		reviewToolCallMock.mockResolvedValueOnce({ok: true, value: {decision: 'ask', rationale: 'Allow test'}, cost: 0});
		const askCtx = makeContext({selectChoice: 'Allow for session: npm test *'});
		expect(await toolCall?.({toolName: 'bash', input: {command: 'npm test'}}, askCtx.context)).toBeUndefined();

		const cmdCtx = makeContext();
		await command?.handler('off', cmdCtx.context);
		expect(cmdCtx.setStatus).toHaveBeenLastCalledWith('agent-review', 'review off');

		await sessionStart?.({reason: 'fork'}, cmdCtx.context);
		expect(cmdCtx.setStatus).toHaveBeenLastCalledWith('agent-review', 'review off');

		await sessionStart?.({reason: 'new'}, cmdCtx.context);
		expect(cmdCtx.setStatus).toHaveBeenLastCalledWith('agent-review', 'review on');

		await command?.handler('rules', cmdCtx.context);
		expect(cmdCtx.notify).toHaveBeenLastCalledWith('No active session allowlist rules.', 'info');

		reviewToolCallMock.mockResolvedValue({ok: true, value: {decision: 'deny', rationale: 'bad'}, cost: 0});
		await toolCall?.({toolName: 'bash', input: {command: 'rm -rf /tmp/x'}}, makeContext().context);
		await toolCall?.({toolName: 'bash', input: {command: 'rm -rf /tmp/x'}}, makeContext().context);
		await toolCall?.({toolName: 'bash', input: {command: 'rm -rf /tmp/x'}}, makeContext().context);

		reviewToolCallMock.mockClear();
		await toolCall?.({toolName: 'read', input: {path: 'README.md'}}, makeContext().context);
		expect(reviewToolCallMock).not.toHaveBeenCalled();

		await agentStart?.({}, makeContext().context);
		expect(await toolCall?.({toolName: 'read', input: {path: 'README.md'}}, makeContext().context)).toBeUndefined();
	});

	it('uses appendEntry everywhere with notify fallback on pi 0.80.x and registerEntryRenderer on pi 1.x', async () => {
		const legacyHarness = makePiHarness(false);
		agentReview(legacyHarness.pi);
		expect(legacyHarness.registerMessageRenderer).not.toHaveBeenCalled();
		expect(legacyHarness.handlers.get('context')).toBeUndefined();

		const allowCtx = makeContext();
		reviewToolCallMock.mockResolvedValueOnce({ok: true, value: {decision: 'allow', rationale: 'ok'}, cost: 0});
		await legacyHarness.handlers.get('tool_call')?.[0]?.({toolName: 'bash', input: {command: 'git status'}}, allowCtx.context);
		expect(legacyHarness.appendEntry).toHaveBeenCalledWith(reviewLogEntryType, expect.objectContaining({summary: 'Allowed: bash'}));
		expect(allowCtx.notify).not.toHaveBeenCalled();
		expect(legacyHarness.sendMessage).not.toHaveBeenCalled();

		const blockCtx = makeContext();
		reviewToolCallMock.mockResolvedValueOnce({ok: true, value: {decision: 'deny', rationale: 'nope'}, cost: 0});
		await legacyHarness.handlers.get('tool_call')?.[0]?.({toolName: 'bash', input: {command: 'rm -rf /tmp/x'}}, blockCtx.context);
		expect(blockCtx.notify).toHaveBeenCalledWith('Agent Review: Denied: bash', 'warning');
		expect(legacyHarness.sendMessage).not.toHaveBeenCalled();

		const modernHarness = makePiHarness(true);
		agentReview(modernHarness.pi);
		expect(modernHarness.registerEntryRenderer).toHaveBeenCalledOnce();
		expect(modernHarness.handlers.get('context')).toBeUndefined();

		const modernCtx = makeContext();
		reviewToolCallMock.mockResolvedValueOnce({ok: true, value: {decision: 'deny', rationale: 'nope'}, cost: 0});
		await modernHarness.handlers.get('tool_call')?.[0]?.({toolName: 'bash', input: {command: 'rm -rf /tmp/x'}}, modernCtx.context);
		expect(modernHarness.appendEntry).toHaveBeenCalledWith(reviewLogEntryType, expect.objectContaining({summary: 'Denied: bash'}));
		expect(modernCtx.notify).not.toHaveBeenCalled();
		expect(modernHarness.sendMessage).not.toHaveBeenCalled();
	});

	it('supports /agent-review status, rules clear, and dry-run test', async () => {
		const harness = makePiHarness(false);
		agentReview(harness.pi);
		const command = harness.getCommand();
		const ctx = makeContext();

		await command?.handler('test read {"path":".env"}', ctx.context);
		expect(ctx.notify).toHaveBeenLastCalledWith(expect.stringContaining('Hard-denied'), 'warning');

		await command?.handler('test read {"path":"README.md"}', ctx.context);
		expect(ctx.notify).toHaveBeenLastCalledWith(expect.stringContaining('Fast-allowed'), 'info');

		await command?.handler('status', ctx.context);
		expect(ctx.notify).toHaveBeenLastCalledWith(expect.stringContaining('Circuit breaker: ok'), 'info');

		await command?.handler('rules clear', ctx.context);
		expect(ctx.notify).toHaveBeenLastCalledWith('Cleared all session allowlist rules.', 'info');
	});
});

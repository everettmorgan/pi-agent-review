import process from 'node:process';
import type {ExtensionAPI, ExtensionContext, ToolCallEvent} from '@earendil-works/pi-coding-agent';
import {
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import * as ConfigModule from '../src/config.ts';
import type * as InputReviewer from '../src/review/input-reviewer.ts';
import {createRuntimeState} from '../src/runtime-state.ts';
import {createToolCallHandler} from '../src/tool-call-handler.ts';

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

function makePi() {
	const sendMessage = vi.fn();
	const appendEntry = vi.fn();
	return {
		pi: {sendMessage, appendEntry} as unknown as ExtensionAPI,
		sendMessage,
		appendEntry,
	};
}

function makeContext(overrides: {hasUI?: boolean; selectChoice?: string | undefined; aborted?: boolean} = {}) {
	const select = vi.fn().mockResolvedValue(overrides.selectChoice);
	const setStatus = vi.fn();
	const abort = vi.fn();
	const controller = new AbortController();
	if (overrides.aborted === true) {
		controller.abort();
	}

	const context = {
		cwd: process.cwd(),
		// eslint-disable-next-line @typescript-eslint/naming-convention
		hasUI: overrides.hasUI ?? true,
		signal: controller.signal,
		abort,
		ui: {select, setStatus, notify: vi.fn()},
		sessionManager: {getBranch: () => []},
	} as unknown as ExtensionContext;
	return {
		context, select, setStatus, abort,
	};
}

function makeEvent(toolName = 'bash', input?: unknown): ToolCallEvent {
	return {toolName, input: input ?? {command: 'npm test'}} as unknown as ToolCallEvent;
}

describe('createToolCallHandler', () => {
	beforeEach(() => {
		reviewToolCallMock.mockReset();
		loadConfigMock.mockReset();
		loadConfigMock.mockResolvedValue({ok: true, value: ConfigModule.defaultConfig});
	});

	it('skips review when disabled or when input stage is off', async () => {
		const state = createRuntimeState();
		state.isReviewEnabled = false;
		const handler = createToolCallHandler(makePi().pi, state);

		expect(await handler(makeEvent(), makeContext().context)).toBeUndefined();
		expect(reviewToolCallMock).not.toHaveBeenCalled();

		state.isReviewEnabled = true;
		loadConfigMock.mockResolvedValue({
			ok: true,
			value: {...ConfigModule.defaultConfig, review: {...ConfigModule.defaultConfig.review, input: false}},
		});
		expect(await handler(makeEvent(), makeContext().context)).toBeUndefined();
		expect(reviewToolCallMock).not.toHaveBeenCalled();
	});

	it('blocks on invalid config and short-circuits when circuit breaker is tripped', async () => {
		const state = createRuntimeState({consecutiveDenialLimit: 1, rollingDenialLimit: 5});
		loadConfigMock.mockResolvedValueOnce({ok: false, error: 'bad json'});
		const handler = createToolCallHandler(makePi().pi, state);

		const badConfig = await handler(makeEvent(), makeContext().context);
		expect(badConfig?.block).toBe(true);
		expect(badConfig?.reason).toContain('invalid config');

		state.tracker.recordDenied();
		const tripped = await handler(makeEvent('read', {path: 'README.md'}), makeContext().context);
		expect(tripped?.block).toBe(true);
		expect(tripped?.reason).toContain('circuit breaker');
		expect(reviewToolCallMock).not.toHaveBeenCalled();
	});

	it('enforces secret gate before session allowlist and fast-allow', async () => {
		const state = createRuntimeState();
		state.allowlist.add({
			kind: 'tool-dir', toolName: 'read', directory: process.cwd(), label: 'read in repo',
		});
		const handler = createToolCallHandler(makePi().pi, state);

		const result = await handler(makeEvent('read', {path: '.env'}), makeContext().context);
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain('secret');
		expect(reviewToolCallMock).not.toHaveBeenCalled();
	});

	it('fast-allows workspace-local reads and session allowlist matches silently', async () => {
		const state = createRuntimeState();
		const {pi, appendEntry} = makePi();
		const handler = createToolCallHandler(pi, state);

		expect(await handler(makeEvent('read', {path: 'README.md'}), makeContext().context)).toBeUndefined();
		expect(state.lastInputReview?.verdict).toBe('fast-allow');
		expect(appendEntry).not.toHaveBeenCalled();

		state.allowlist.add({
			kind: 'bash-prefix', cwd: process.cwd(), prefix: 'npm test', label: 'npm test *',
		});
		expect(await handler(makeEvent('bash', {command: 'npm test -- --run'}), makeContext().context)).toBeUndefined();
		expect(state.lastInputReview?.verdict).toBe('session-allow');
		expect(appendEntry).not.toHaveBeenCalled();
		expect(reviewToolCallMock).not.toHaveBeenCalled();
	});

	it('escalates ask verdicts inline for allow-once, allow-session, and deny', async () => {
		reviewToolCallMock.mockResolvedValue({
			ok: true,
			value: {decision: 'ask', rationale: 'Runs test script.'},
			cost: 0.005,
		});
		const state = createRuntimeState();
		const handler = createToolCallHandler(makePi().pi, state);

		const onceContext = makeContext({selectChoice: 'Allow once'});
		expect(await handler(makeEvent(), onceContext.context)).toBeUndefined();
		expect(state.lastInputReview?.verdict).toBe('user-allow');
		expect(state.allowlist.list()).toHaveLength(0);

		const sessionContext = makeContext({selectChoice: 'Allow for session: npm test *'});
		expect(await handler(makeEvent(), sessionContext.context)).toBeUndefined();
		expect(state.lastInputReview?.verdict).toBe('user-allow-session');
		expect(state.allowlist.list()).toHaveLength(1);

		const denyContext = makeContext({selectChoice: 'Deny'});
		const denied = await handler(makeEvent('bash', {command: 'git push'}), denyContext.context);
		expect(denied?.block).toBe(true);
		expect(denied?.reason).toContain('User declined');
	});

	it('fails closed on ask without UI and does not count aborted reviews as denials', async () => {
		reviewToolCallMock.mockResolvedValueOnce({
			ok: true,
			value: {decision: 'ask', rationale: 'Needs confirmation.'},
			cost: 0.001,
		});
		const state = createRuntimeState();
		const handler = createToolCallHandler(makePi().pi, state);

		// eslint-disable-next-line @typescript-eslint/naming-convention
		const headless = await handler(makeEvent(), makeContext({hasUI: false}).context);
		expect(headless?.block).toBe(true);
		expect(headless?.reason).toContain('no interactive UI');
		expect(state.tracker.snapshot().consecutiveDenials).toBe(1);

		reviewToolCallMock.mockResolvedValueOnce({
			ok: false, error: 'Review aborted.', cost: 0, aborted: true,
		});
		const aborted = await handler(makeEvent(), makeContext({aborted: true}).context);
		expect(aborted?.block).toBe(true);
		expect(state.tracker.snapshot().consecutiveDenials).toBe(1);
	});

	it('aborts the turn when consecutive denials trip the circuit breaker', async () => {
		reviewToolCallMock.mockResolvedValue({
			ok: true,
			value: {decision: 'deny', rationale: 'Injection detected.'},
			cost: 0.002,
		});
		loadConfigMock.mockResolvedValue({
			ok: true,
			value: {...ConfigModule.defaultConfig, review: {...ConfigModule.defaultConfig.review, consecutiveDenialLimit: 2}},
		});
		const state = createRuntimeState({consecutiveDenialLimit: 2, rollingDenialLimit: 10});
		const handler = createToolCallHandler(makePi().pi, state);

		const firstContext = makeContext();
		const first = await handler(makeEvent(), firstContext.context);
		expect(first?.block).toBe(true);
		expect(first?.reason).not.toContain('request_user_approval');
		expect(firstContext.abort).not.toHaveBeenCalled();

		const secondContext = makeContext();
		const second = await handler(makeEvent(), secondContext.context);
		expect(second?.block).toBe(true);
		expect(second?.reason).toContain('circuit breaker tripped');
		expect(secondContext.abort).not.toHaveBeenCalled();

		reviewToolCallMock.mockClear();
		const thirdContext = makeContext();
		const third = await handler(makeEvent('read', {path: 'README.md'}), thirdContext.context);
		expect(third?.block).toBe(true);
		expect(third?.reason).toContain('circuit breaker tripped');
		expect(thirdContext.abort).toHaveBeenCalledOnce();
		expect(reviewToolCallMock).not.toHaveBeenCalled();
	});
});

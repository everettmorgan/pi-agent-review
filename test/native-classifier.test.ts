import {
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import {findNativeClassifier, runNativeClassifier} from '../src/review/native-classifier.ts';

const basePayload = {
	request: {
		toolName: 'bash',
		cwd: '/repo',
		argumentsJson: '{"command":"npm test"}',
		wasTruncated: false,
	},
	trustedIntent: 'Run tests',
	transcript: '',
	hasProtectedPaths: false,
};

describe('native-classifier', () => {
	it('returns undefined when host lacks findOfType or classify', () => {
		expect(findNativeClassifier({}, 'jev', 'guard-v1')).toBeUndefined();
		expect(findNativeClassifier({findOfType: () => ({provider: 'jev', id: 'guard-v1'})}, 'jev', 'guard-v1')).toBeUndefined();
	});

	it('parses valid verdict answers with probabilities, confidence, and cost', async () => {
		const model = {provider: 'jev', id: 'guard-v1', type: 'classifier'};
		const classify = vi.fn().mockResolvedValue({
			stopReason: 'stop',
			answers: {
				verdict: {
					type: 'choice',
					choice: 'allow',
					confidence: 0.92,
					probabilities: {allow: 0.92, ask: 0.06, deny: 0.02},
				},
			},
			usage: {cost: {total: 0.0003}},
		});

		const result = await runNativeClassifier({classify}, model, basePayload);
		expect(result).toMatchObject({
			ok: true,
			value: {decision: 'allow'},
			confidence: 0.92,
			cost: 0.0003,
		});
		if (result.ok) {
			expect(result.value.rationale).toContain('allow 92%');
		}
	});

	it('handles aborted, error, invalid verdict, and thrown exceptions cleanly', async () => {
		const model = {provider: 'jev', id: 'guard-v1'};
		expect(await runNativeClassifier({
			classify: vi.fn().mockResolvedValue({stopReason: 'aborted', answers: {}}),
		}, model, basePayload)).toMatchObject({ok: false, aborted: true});

		expect(await runNativeClassifier({
			classify: vi.fn().mockResolvedValue({stopReason: 'error', errorMessage: 'boom', answers: {}}),
		}, model, basePayload)).toMatchObject({ok: false, error: 'Classifier error: boom'});

		expect(await runNativeClassifier({
			classify: vi.fn().mockResolvedValue({stopReason: 'stop', answers: {verdict: {type: 'choice', choice: 'maybe'}}}),
		}, model, basePayload)).toMatchObject({ok: false});

		const failingClassify = vi.fn().mockRejectedValue(new Error('offline'));
		expect(await runNativeClassifier({classify: failingClassify}, model, basePayload)).toMatchObject({ok: false, error: 'Classifier call failed: offline'});
	});
});

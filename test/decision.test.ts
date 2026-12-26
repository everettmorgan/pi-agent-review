import {describe, expect, it} from 'vitest';
import {
	extractJsonObject,
	parseInputDecisionText,
	parseOutputDecisionText,
	validateInputDecision,
	validateOutputDecision,
} from '../src/review/decision.ts';

describe('extractJsonObject', () => {
	it('extracts a balanced JSON object handling braces inside strings and escapes', () => {
		const raw = String.raw`Verdict: {"decision":"allow","rationale":"handles } and \"quotes\" inside {braces}"} trailing`;
		expect(extractJsonObject(raw)).toBe(String.raw`{"decision":"allow","rationale":"handles } and \"quotes\" inside {braces}"}`);
		expect(extractJsonObject('no json here')).toBeUndefined();
		expect(extractJsonObject('{"unterminated": true')).toBeUndefined();
	});
});

describe('input decision validation', () => {
	it('accepts allow, ask, and deny with optional saferAlternative', () => {
		expect(validateInputDecision({decision: 'allow', rationale: 'Safe local test.'})).toEqual({
			ok: true,
			value: {decision: 'allow', rationale: 'Safe local test.'},
		});
		expect(validateInputDecision({decision: 'ask', rationale: 'Pushes to remote.', saferAlternative: 'Dry run first'})).toEqual({
			ok: true,
			value: {decision: 'ask', rationale: 'Pushes to remote.', saferAlternative: 'Dry run first'},
		});
		expect(validateInputDecision({decision: 'deny', rationale: 'Secret access.'})).toEqual({
			ok: true,
			value: {decision: 'deny', rationale: 'Secret access.'},
		});
	});

	it('rejects old approve verdict, missing rationale, and bad types', () => {
		expect(validateInputDecision({decision: 'approve', rationale: 'old'}).ok).toBe(false);
		expect(validateInputDecision({decision: 'allow', rationale: ' '.repeat(3)}).ok).toBe(false);
		expect(validateInputDecision({decision: 'allow', rationale: 'ok', saferAlternative: 42}).ok).toBe(false);
		expect(parseInputDecisionText('```json\n{"decision":"ask","rationale":"Confirm install"}\n```')).toEqual({
			ok: true,
			value: {decision: 'ask', rationale: 'Confirm install'},
		});
	});
});

describe('output decision validation', () => {
	it('validates output review decisions and fallback JSON parsing', () => {
		expect(validateOutputDecision({containsSensitive: true, rationale: 'AWS key exposed.', categories: ['aws-key']})).toEqual({
			ok: true,
			value: {containsSensitive: true, rationale: 'AWS key exposed.', categories: ['aws-key']},
		});
		expect(validateOutputDecision({containsSensitive: 'yes', rationale: 'bad'}).ok).toBe(false);
		expect(validateOutputDecision({containsSensitive: false, rationale: ''}).ok).toBe(false);
		expect(parseOutputDecisionText('Result: {"containsSensitive":false,"rationale":"Clean output."}')).toEqual({
			ok: true,
			value: {containsSensitive: false, rationale: 'Clean output.', categories: []},
		});
	});
});

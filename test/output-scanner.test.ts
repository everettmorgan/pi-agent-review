import {describe, expect, it} from 'vitest';
import {redactSecrets, scanOutputDeterministic} from '../src/policy/output-scanner.ts';

describe('output-scanner', () => {
	it('returns clean for empty and ordinary source/log output', () => {
		expect(scanOutputDeterministic('').kind).toBe('clean');
		expect(scanOutputDeterministic('export function add(a: number, b: number) { return a + b; }').kind).toBe('clean');
		expect(scanOutputDeterministic('API_KEY=your_example_placeholder_value_123').kind).toBe('clean');
	});

	it('detects definite-leak provider keys and private keys', () => {
		const gh = `ghp_${'a1B2'.repeat(9)}`;
		expect(scanOutputDeterministic(`token=${gh}`)).toMatchObject({kind: 'definite-leak', categories: ['github-token']});
		expect(scanOutputDeterministic('-----BEGIN RSA PRIVATE KEY-----\nabc\n')).toMatchObject({kind: 'definite-leak', categories: ['private-key']});
		expect(scanOutputDeterministic('AKIA0123456789ABCDEF')).toMatchObject({kind: 'definite-leak', categories: ['aws-access-key']});
		expect(scanOutputDeterministic(`sk-ant-${'x9Y8'.repeat(7)}`)).toMatchObject({kind: 'definite-leak', categories: ['anthropic-key']});
	});

	it('classifies connection strings, JWTs, and high-entropy env assignments as suspicious', () => {
		expect(scanOutputDeterministic('postgres://admin:supersecretpw@db.local/app')).toMatchObject({kind: 'suspicious', categories: ['connection-string']});
		expect(scanOutputDeterministic('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123456')).toMatchObject({kind: 'suspicious', categories: ['jwt']});
		expect(scanOutputDeterministic('API_KEY=9fK2mP7qR4tW8xZ1vB3nC6dH0jL5sA')).toMatchObject({kind: 'suspicious', categories: ['env-secret']});
	});

	it('redacts matched secrets with deterministic SHA-256 tag prefixes and leaves placeholders intact', () => {
		const gh = `ghp_${'a1B2'.repeat(9)}`;
		const raw = `export TOKEN=${gh}\nAPI_KEY=9fK2mP7qR4tW8xZ1vB3nC6dH0jL5sA\nAPI_KEY=your_example_placeholder_value_123`;
		const redacted = redactSecrets(raw);
		expect(redacted).not.toContain(gh);
		expect(redacted).not.toContain('9fK2mP7qR4tW8xZ1vB3nC6dH0jL5sA');
		expect(redacted).toMatch(/<redacted:github-token#[0-9a-f]{8}>/v);
		expect(redacted).toMatch(/<redacted:env-secret#[0-9a-f]{8}>/v);
		expect(redacted).toContain('your_example_placeholder_value_123');
	});
});

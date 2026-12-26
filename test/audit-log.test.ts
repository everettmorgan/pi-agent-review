import {
	mkdtemp,
	readdir,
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
import {appendAuditEntry, getAuditDir} from '../src/audit/audit-log.ts';

describe('audit-log', () => {
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	let agentDir: string;

	beforeEach(async () => {
		agentDir = await mkdtemp(path.join(tmpdir(), 'pi-audit-'));
		process.env.PI_CODING_AGENT_DIR = agentDir;
	});

	afterEach(async () => {
		if (originalAgentDir === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = originalAgentDir;
		}

		await rm(agentDir, {recursive: true, force: true});
	});

	it('writes secret-redacted JSONL entries and sanitizes session ids', async () => {
		const gh = `ghp_${'a1B2'.repeat(9)}`;
		await appendAuditEntry('../weird/session:1', {
			kind: 'input',
			toolName: 'bash',
			stage: 'classifier',
			verdict: 'deny',
			rationale: `Leaked ${gh}`,
			cost: 0.001,
			userAnswer: `note:${gh}`,
		});

		const auditDir = getAuditDir(agentDir);
		const files = await readdir(auditDir);
		expect(files).toHaveLength(1);
		expect(files[0]).not.toContain('..');

		const content = await readFile(path.join(auditDir, files[0] ?? ''), 'utf8');
		expect(content).not.toContain(gh);
		const parsed = JSON.parse(content.trim()) as Record<string, unknown>;
		expect(parsed.toolName).toBe('bash');
		expect(String(parsed.rationale)).toMatch(/<redacted:github-token#[0-9a-f]{8}>/v);
		expect(String(parsed.userAnswer)).toMatch(/<redacted:github-token#[0-9a-f]{8}>/v);
	});

	it('prunes audit logs down to the 20 most recent files', async () => {
		const auditDir = getAuditDir(agentDir);
		const {mkdir} = await import('node:fs/promises');
		await mkdir(auditDir, {recursive: true});
		for (let index = 0; index < 21; index += 1) {
			// eslint-disable-next-line no-await-in-loop
			await writeFile(path.join(auditDir, `old-${String(index)}.jsonl`), '{}\n');
		}

		await appendAuditEntry('newest', {
			kind: 'output',
			toolName: 'bash',
			stage: 'output-deterministic',
			verdict: 'blocked',
			categories: ['github-token'],
			chunksReviewed: 0,
			cost: 0,
		});

		const allEntries = await readdir(auditDir);
		const files = allEntries.filter(name => name.endsWith('.jsonl'));
		expect(files.length).toBeLessThanOrEqual(20);
		expect(files).toContain('newest.jsonl');
	});
});

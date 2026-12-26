import {
	appendFile,
	mkdir,
	readdir,
	stat,
	unlink,
} from 'node:fs/promises';
import path from 'node:path';
import {getGlobalConfigPath} from '../config.ts';
import {redactSecrets} from '../policy/output-scanner.ts';

export type AuditInputEvent = {
	kind: 'input';
	toolName: string;
	toolCallId?: string;
	parentToolCallId?: string;
	stage: string;
	verdict: string;
	rationale: string;
	userAnswer?: string;
	cost: number;
	latencyMs?: number;
};

export type AuditOutputEvent = {
	kind: 'output';
	toolName: string;
	stage: string;
	verdict: string;
	categories: string[];
	chunksReviewed: number;
	cost: number;
};

export type AuditEvent = AuditInputEvent | AuditOutputEvent;

const maxAuditFiles = 20;

export function getAuditDir(agentDir?: string): string {
	const base = agentDir ?? path.dirname(path.dirname(getGlobalConfigPath()));
	return path.join(base, 'agent-review', 'audit');
}

function sanitizeSessionId(sessionId: string): string {
	const cleaned = sessionId.replaceAll(/[^\w\-.]/gv, '_').replaceAll(/\.{2,}/gv, '_').slice(0, 80);
	return cleaned === '' ? 'default' : cleaned;
}

async function pruneOldAuditFiles(dir: string): Promise<void> {
	try {
		const names = await readdir(dir);
		const jsonl = names.filter(name => name.endsWith('.jsonl'));
		if (jsonl.length <= maxAuditFiles) {
			return;
		}

		const withTimes = await Promise.all(jsonl.map(async name => {
			const fullPath = path.join(dir, name);
			const info = await stat(fullPath);
			return {fullPath, mtimeMs: info.mtimeMs};
		}));
		withTimes.sort((a, b) => b.mtimeMs - a.mtimeMs);
		await Promise.all(withTimes.slice(maxAuditFiles).map(async item => unlink(item.fullPath)));
	} catch {
		// Best-effort retention cleanup; never break tool execution.
	}
}

function redactEvent(event: AuditEvent): Record<string, unknown> {
	const base: Record<string, unknown> = {
		timestamp: new Date().toISOString(),
		...event,
	};
	if (event.kind === 'input') {
		base.rationale = redactSecrets(event.rationale);
		if (event.userAnswer !== undefined) {
			base.userAnswer = redactSecrets(event.userAnswer);
		}
	}

	return base;
}

export async function appendAuditEntry(sessionId: string, event: AuditEvent, auditDir: string = getAuditDir()): Promise<void> {
	try {
		await mkdir(auditDir, {recursive: true});
		const filePath = path.join(auditDir, `${sanitizeSessionId(sessionId)}.jsonl`);
		const line = `${JSON.stringify(redactEvent(event))}\n`;
		await appendFile(filePath, line, 'utf8');
		await pruneOldAuditFiles(auditDir);
	} catch {
		// Never fail tool execution due to audit log I/O errors.
	}
}

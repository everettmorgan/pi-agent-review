import {createHash} from 'node:crypto';

export type DeterministicScanKind = 'clean' | 'suspicious' | 'definite-leak';

export type DeterministicScanResult = {
	kind: DeterministicScanKind;
	categories: string[];
	rationale: string;
};

type SignatureRule = {
	category: string;
	pattern: RegExp;
	kind: Exclude<DeterministicScanKind, 'clean'>;
};

const signatureRules: readonly SignatureRule[] = [
	{category: 'private-key', pattern: /-----BEGIN\s+(?:[0-9A-Z]+\s+)?PRIVATE\s+KEY-----/v, kind: 'definite-leak'},
	{category: 'aws-access-key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/v, kind: 'definite-leak'},
	{category: 'gcp-service-account', pattern: /"private_key"\s*:\s*"-----BEGIN/v, kind: 'definite-leak'},
	{category: 'azure-account-key', pattern: /AccountKey=[+\/0-9=A-Za-z]{32,}/v, kind: 'definite-leak'},
	{category: 'github-token', pattern: /\b(?:gh[oprsu]_[0-9A-Za-z]{20,}|github_pat_\w{22,})\b/v, kind: 'definite-leak'},
	{category: 'gitlab-token', pattern: /\bglpat-[\w\-]{20,}\b/v, kind: 'definite-leak'},
	{category: 'anthropic-key', pattern: /\bsk-ant-[\w\-]{20,}\b/v, kind: 'definite-leak'},
	{category: 'openai-key', pattern: /\bsk-(?!ant-)[\w\-]{20,}\b/v, kind: 'definite-leak'},
	{category: 'stripe-key', pattern: /\b(?:sk|rk)_live_[0-9A-Za-z]{16,}\b/v, kind: 'definite-leak'},
	{category: 'slack-token', pattern: /\bxox[abprs]-[\-0-9A-Za-z]{16,}\b/v, kind: 'definite-leak'},
	{category: 'sendgrid-key', pattern: /\bSG\.[\w\-]{16,}\.[\w\-]{16,}\b/v, kind: 'definite-leak'},
	{category: 'google-api-key', pattern: /\bAIza[\w\-]{35}\b/v, kind: 'definite-leak'},
	{category: 'npm-token', pattern: /\bnpm_[0-9A-Za-z]{36}\b/v, kind: 'definite-leak'},
	{category: 'connection-string', pattern: /\b(?:postgres|postgresql|mysql|mongodb|mongodb\+srv|redis|rediss):\/\/[^\s\/:]+:[^\s\/@]{8,}@/iv, kind: 'suspicious'},
	{category: 'jwt', pattern: /\beyJ[\w\-]{10,}\.eyJ[\w\-]{10,}\.[\w\-]{10,}\b/v, kind: 'suspicious'},
];

const envAssignmentPattern = /\b(?:api_key|access_key|secret_key|auth_token|access_token|private_key|password|client_secret)\s*[:=]\s*["']?(?<value>[\w+\-.\/]{16,})/giv;
const placeholderPattern = /example|sample|changeme|placeholder|your[\-_]|dummy|fake|test[\-_]?key|redacted/iv;
const repeatedCharPattern = /^(?<ch>.)\k<ch>{5,}$/v;

function shannonEntropy(value: string): number {
	const counts = new Map<string, number>();
	for (const ch of value) {
		counts.set(ch, (counts.get(ch) ?? 0) + 1);
	}

	let entropy = 0;
	for (const count of counts.values()) {
		const probability = count / value.length;
		entropy -= probability * Math.log2(probability);
	}

	return entropy;
}

function isPlaceholder(value: string): boolean {
	return placeholderPattern.test(value) || repeatedCharPattern.test(value);
}

function hasHighEntropyEnvSecret(text: string): boolean {
	envAssignmentPattern.lastIndex = 0;
	for (;;) {
		const match = envAssignmentPattern.exec(text);
		if (match === null) {
			return false;
		}

		const candidate = match.groups?.value ?? '';
		if (candidate !== '' && !isPlaceholder(candidate) && shannonEntropy(candidate) >= 3.3) {
			return true;
		}
	}
}

export function scanOutputDeterministic(text: string): DeterministicScanResult {
	if (text === '') {
		return {kind: 'clean', categories: [], rationale: 'Empty output.'};
	}

	const categories: string[] = [];
	let kind: DeterministicScanKind = 'clean';

	for (const rule of signatureRules) {
		if (rule.pattern.test(text)) {
			categories.push(rule.category);
			if (rule.kind === 'definite-leak') {
				kind = 'definite-leak';
			} else if (kind === 'clean') {
				kind = 'suspicious';
			}
		}
	}

	if (hasHighEntropyEnvSecret(text)) {
		categories.push('env-secret');
		if (kind === 'clean') {
			kind = 'suspicious';
		}
	}

	if (kind === 'clean') {
		return {kind: 'clean', categories: [], rationale: 'No deterministic secret signatures matched.'};
	}

	return {
		kind,
		categories,
		rationale: `Detected potential secret pattern(s): ${categories.join(', ')}.`,
	};
}

function formatRedaction(category: string, secret: string): string {
	const digest = createHash('sha256').update(secret).digest('hex').slice(0, 8);
	return `<redacted:${category}#${digest}>`;
}

export function redactSecrets(text: string): string {
	let output = text;
	for (const rule of signatureRules) {
		const globalPattern = new RegExp(rule.pattern.source, `${rule.pattern.flags}g`);
		output = output.replaceAll(globalPattern, match => formatRedaction(rule.category, match));
	}

	envAssignmentPattern.lastIndex = 0;
	return output.replaceAll(envAssignmentPattern, (full, ...rest: unknown[]) => {
		const groups = rest.at(-1);
		const candidate = typeof groups === 'object' && groups !== null && 'value' in groups && typeof groups.value === 'string'
			? groups.value
			: '';
		if (candidate === '' || isPlaceholder(candidate) || shannonEntropy(candidate) < 3.3) {
			return full;
		}

		const pos = full.lastIndexOf(candidate);
		if (pos === -1) {
			return full;
		}

		return `${full.slice(0, pos)}${formatRedaction('env-secret', candidate)}${full.slice(pos + candidate.length)}`;
	});
}

/**
 * Accounts created with `agy-accounts.sh`: where they are, how to run `agy` in one,
 * and which of them has the most quota left. Without accounts, `agy` runs directly on the host.
 */
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAgyBinary, waitForSetup } from "./acp-client.ts";

const COMMAND_TIMEOUT_MS = 15_000;
/** Used when an account is out of quota, but it is not known until when. */
const DEFAULT_COOLDOWN_MS = 10 * 60_000;
const USAGE_STALE_MS = 2 * 60_000;
/** Accounts whose usage cannot be checked come after all others. */
const UNKNOWN_USAGE = 101;

export interface AgyAccount {
	name: string;
}

export interface AgyCommand {
	bin: string;
	args: string[];
	env: NodeJS.ProcessEnv;
}

/** Antigravity meters Gemini separately from Claude and GPT models. */
export type QuotaPool = "gemini" | "other";

/** Percentage used of each quota. */
export type QuotaUsage = Partial<Record<QuotaPool, number>>;

const POOL_LABELS: Record<QuotaPool, string> = { gemini: "Gemini", other: "Claude/GPT" };
const QUOTA_POOLS = Object.keys(POOL_LABELS) as QuotaPool[];

/** Same lookup as `agy-accounts.sh`, so existing accounts are found. */
export function accountsDir(): string {
	return path.resolve(
		process.env.AGY_ACCOUNTS_DIR ||
			path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "agy-accounts"),
	);
}

export function accountsScript(): string {
	return process.env.PI_GRAVITY_ACCOUNTS_SCRIPT || fileURLToPath(new URL("./bin/agy-accounts.sh", import.meta.url));
}

function accountsEnabled(): boolean {
	return !["0", "false", "no", "off"].includes((process.env.PI_GRAVITY_ACCOUNTS ?? "").trim().toLowerCase());
}

function readAccounts(): AgyAccount[] {
	const root = path.join(accountsDir(), "accounts");
	let names: string[];
	try {
		names = fs.readdirSync(root);
	} catch {
		return [];
	}
	return names
		.filter((name) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && fs.existsSync(path.join(root, name, "home")))
		.sort()
		.map((name) => ({ name }));
}

/** The command that runs `agy` in an account's sandbox, or on the host without one. */
export function agyCommand(account: AgyAccount | undefined, args: readonly string[]): AgyCommand {
	const agy = resolveAgyBinary();
	if (!account) return { bin: agy, args: [...args], env: process.env };
	return {
		bin: "bash",
		args: [accountsScript(), "run", "-a", account.name, ...args],
		env: {
			...process.env,
			AGY_ACCOUNTS_DIR: accountsDir(),
			...(path.isAbsolute(agy) ? { AGY_BIN: agy } : {}),
		},
	};
}

let scratch: string | undefined;

/** The sandbox shares its working directory, so give one-off commands an empty one. */
export function scratchDir(): string {
	if (!scratch || !fs.existsSync(scratch)) {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-gravity-"));
		process.once("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
		scratch = dir;
	}
	return scratch;
}

/** Run `agy usage --json`, which costs no tokens. */
export function fetchAgyUsage(account: AgyAccount | undefined, cwd: string, signal?: AbortSignal): Promise<any> {
	const { bin, args, env } = agyCommand(account, ["usage", "--json"]);
	return new Promise((resolve, reject) => {
		const child = execFile(
			bin,
			args,
			{
				cwd: account ? scratchDir() : cwd,
				env,
				signal,
				timeout: COMMAND_TIMEOUT_MS,
				windowsHide: true,
				maxBuffer: 1024 * 1024,
				encoding: "utf8",
			},
			(err, stdout, stderr) => {
				if (err) {
					reject(new Error((stderr || stdout || "").trim() || err.message));
					return;
				}
				const text = stdout.trim();
				const start = text.indexOf("{");
				const end = text.lastIndexOf("}");
				if (start < 0 || end < start) {
					reject(new Error(text || "Empty output from agy usage"));
					return;
				}
				try {
					resolve(JSON.parse(text.slice(start, end + 1)));
				} catch (parseErr) {
					reject(parseErr);
				}
			},
		);
		child.stdin?.end();
	});
}

export function quotaPoolOf(modelId: string): QuotaPool {
	return /^gemini/i.test(modelId) ? "gemini" : "other";
}

/**
 * Convert agy's remaining fraction to a used percentage. 0 and 100 are exact: a quota
 * that was barely touched is 1% used, and one that is almost gone is 99% used.
 */
export function usedPercent(remainingFraction: number): number {
	if (remainingFraction >= 1) return 0;
	if (remainingFraction <= 0) return 100;
	return Math.min(99, Math.max(1, Math.round((1 - remainingFraction) * 100)));
}

interface QuotaBucket {
	pool: QuotaPool;
	weekly: boolean;
	remaining: number;
	resetAt: number;
}

function quotaBuckets(payload: any): QuotaBucket[] {
	const groups = payload?.command?.data?.groups;
	if (!Array.isArray(groups)) return [];
	const buckets: QuotaBucket[] = [];
	for (const group of groups) {
		if (!Array.isArray(group?.buckets)) continue;
		for (const bucket of group.buckets) {
			if (!bucket || typeof bucket !== "object") continue;
			// Go's omitempty leaves out 0.0
			const remaining = bucket.remaining_fraction ?? 0;
			if (typeof remaining !== "number") continue;
			buckets.push({
				pool: /gemini/i.test(String(group.name ?? "")) ? "gemini" : "other",
				weekly: String(bucket.window ?? "").toLowerCase() === "weekly",
				remaining,
				resetAt: Date.parse(String(bucket.reset_time ?? "")),
			});
		}
	}
	return buckets;
}

/** Quotas that `agy usage --json` reports as used up, and when they reset. */
export function exhaustedQuotas(payload: any, now = Date.now()): { pool: QuotaPool; until: number }[] {
	return quotaBuckets(payload)
		.filter(({ remaining }) => remaining <= 0)
		.map(({ pool, resetAt }) => ({ pool, until: resetAt > now ? resetAt : now + DEFAULT_COOLDOWN_MS }));
}

/** How much of each weekly quota is used, or of the fullest other one if there is no weekly quota. */
export function quotaUsage(payload: any): QuotaUsage {
	const buckets = quotaBuckets(payload);
	const usage: QuotaUsage = {};
	for (const pool of QUOTA_POOLS) {
		const all = buckets.filter((bucket) => bucket.pool === pool);
		const weekly = all.filter((bucket) => bucket.weekly);
		const relevant = weekly.length > 0 ? weekly : all;
		if (relevant.length > 0) usage[pool] = Math.max(...relevant.map(({ remaining }) => usedPercent(remaining)));
	}
	return usage;
}

const QUOTA_ERROR =
	/RESOURCE_EXHAUSTED|\bquota\b|rate.?limit|usage limit|too many requests|exhausted your|\b429\b/i;
/** Never move to another account because this one was refused for policy reasons. */
const POLICY_ERROR = /terms of service|suspended|account.{0,40}disabled|violat/i;

const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };

/** Parse delays such as "reset after 3h12m5s" or "resets in 2d 4h". */
export function parseResetDelay(message: string): number | undefined {
	const match = /reset\w*\s+(?:in|after)\s+((?:\d+(?:\.\d+)?\s*[dhms]\s*)+)/i.exec(message);
	if (!match) return undefined;
	let delay = 0;
	for (const [, amount, unit] of match[1]!.matchAll(/(\d+(?:\.\d+)?)\s*([dhms])/gi)) {
		delay += Number(amount) * UNIT_MS[unit!.toLowerCase()]!;
	}
	return delay > 0 ? delay : undefined;
}

export class AccountPool {
	private selected: string | undefined;
	private readonly signal: AbortSignal | undefined;
	private readonly blockedUntil = new Map<string, number>();
	private readonly usage = new Map<string, QuotaUsage>();
	private readonly usageCheckedAt = new Map<string, number>();
	private readonly usageChecks = new Map<string, Promise<any>>();
	private readonly models = new Map<string, Set<string>>();

	/** The signal stops usage checks that are still running. */
	constructor(signal?: AbortSignal) {
		this.signal = signal;
	}

	/** Read from disk every time, so accounts added while Pi is running show up. */
	list(): AgyAccount[] {
		return accountsEnabled() ? readAccounts() : [];
	}

	/** Remember the account of this conversation, which choose() keeps as long as it is usable. */
	setCurrent(name: string): void {
		this.selected = name;
	}

	/** The account of this conversation, if it offers the model and has quota left. */
	current(modelId: string): AgyAccount | undefined {
		const pool = quotaPoolOf(modelId);
		return this.list().find(
			({ name }) => name === this.selected && this.offers(name, modelId) && !this.isBlocked(name, pool),
		);
	}

	isBlocked(name: string, pool: QuotaPool): boolean {
		return (this.blockedUntil.get(`${name}/${pool}`) ?? 0) > Date.now();
	}

	setModels(name: string, modelIds: Iterable<string>): void {
		this.models.set(name, new Set(modelIds));
	}

	/** Whether an account offers a model; assumed until its models are known. */
	offers(name: string, modelId: string): boolean {
		return this.models.get(name)?.has(modelId) ?? true;
	}

	/** The least used account with quota left that has not been tried yet. */
	pick(modelId: string, tried: ReadonlySet<string> = new Set()): AgyAccount | undefined {
		const pool = quotaPoolOf(modelId);
		return this.candidates(modelId).find(({ name }) => !tried.has(name) && !this.isBlocked(name, pool));
	}

	/**
	 * The account for the next prompt: the one of this conversation if possible, because changing it
	 * loses the cached context, or else the least used one. If all of them are exhausted, one is
	 * returned anyway so that agy reports the real error.
	 */
	choose(modelId: string): AgyAccount | undefined {
		return this.current(modelId) ?? this.pick(modelId) ?? this.candidates(modelId)[0];
	}

	/**
	 * Record a failed request. Returns true if the account is out of quota, which is
	 * checked with `agy usage` because error messages vary.
	 */
	async noteFailure(account: AgyAccount, modelId: string, message: string, signal?: AbortSignal): Promise<boolean> {
		if (signal?.aborted || POLICY_ERROR.test(message)) return false;
		try {
			await waitForSetup(signal, () => this.refreshUsage(account));
		} catch {
			// Go by the message alone.
		}
		const pool = quotaPoolOf(modelId);
		if (this.isBlocked(account.name, pool)) return true;
		if (!QUOTA_ERROR.test(message)) return false;
		this.block(account.name, pool, Date.now() + (parseResetDelay(message) ?? DEFAULT_COOLDOWN_MS));
		return true;
	}

	/** Have the usage of an account checked again, because it was just used. */
	expireUsage(name: string): void {
		this.usageCheckedAt.delete(name);
	}

	/** Update all usage that was not checked recently. Never rejects. */
	async refreshStale(): Promise<void> {
		const stale = this.list().filter(
			({ name }) => Date.now() - (this.usageCheckedAt.get(name) ?? 0) > USAGE_STALE_MS,
		);
		await Promise.allSettled(stale.map((account) => this.refreshUsage(account)));
	}

	/** Fetch an account's usage, or wait for a check that is already running. */
	refreshUsage(account: AgyAccount): Promise<any> {
		const { name } = account;
		let check = this.usageChecks.get(name);
		if (!check) {
			check = this.checkUsage(account).finally(() => {
				this.usageChecks.delete(name);
				this.usageCheckedAt.set(name, Date.now());
			});
			this.usageChecks.set(name, check);
		}
		return check;
	}

	describe(): string {
		const accounts = this.list();
		if (accounts.length === 0) {
			return `No agy accounts in use (looked in ${accountsDir()}); running agy on the host.`;
		}
		return accounts
			.map(({ name }) => {
				const quotas: string[] = [];
				for (const pool of QUOTA_POOLS) {
					const used = this.usage.get(name)?.[pool];
					if (this.isBlocked(name, pool)) {
						const until = new Date(this.blockedUntil.get(`${name}/${pool}`) ?? 0);
						quotas.push(`${POOL_LABELS[pool]} exhausted until ${until.toLocaleString()}`);
					} else if (used !== undefined) {
						quotas.push(`${POOL_LABELS[pool]} ${used}% used`);
					}
				}
				return `${name === this.selected ? "*" : " "} ${name}: ${quotas.join(", ") || "usage unknown"}`;
			})
			.join("\n");
	}

	private async checkUsage(account: AgyAccount): Promise<any> {
		try {
			const payload = await fetchAgyUsage(account, scratchDir(), this.signal);
			this.usage.set(account.name, quotaUsage(payload));
			for (const { pool, until } of exhaustedQuotas(payload)) this.block(account.name, pool, until);
			return payload;
		} catch (err) {
			this.usage.delete(account.name);
			throw err;
		}
	}

	private block(name: string, pool: QuotaPool, until: number): void {
		const key = `${name}/${pool}`;
		this.blockedUntil.set(key, Math.max(this.blockedUntil.get(key) ?? 0, until));
	}

	/** Accounts that offer the model, or all of them if none is known to; least used first. */
	private candidates(modelId: string): AgyAccount[] {
		const accounts = this.list();
		const offering = accounts.filter(({ name }) => this.offers(name, modelId));
		const pool = quotaPoolOf(modelId);
		const used = (name: string) => this.usage.get(name)?.[pool] ?? UNKNOWN_USAGE;
		// Staying in the same account on a tie keeps its agy session.
		const inUse = (name: string) => Number(name === this.selected);
		return (offering.length > 0 ? offering : accounts).sort(
			(a, b) => used(a.name) - used(b.name) || inUse(b.name) - inUse(a.name),
		);
	}
}

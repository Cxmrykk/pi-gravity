/**
 * Accounts created with `agy-accounts.sh`: where they are, how to run `agy` in one,
 * and which of them have quota left. Without accounts, `agy` runs directly on the host.
 */
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAgyBinary } from "./acp-client.ts";

const COMMAND_TIMEOUT_MS = 15_000;
/** Used when an account is out of quota, but it is not known until when. */
const DEFAULT_COOLDOWN_MS = 10 * 60_000;
const USAGE_STALE_MS = 2 * 60_000;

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

const POOL_LABELS: Record<QuotaPool, string> = { gemini: "Gemini", other: "Claude/GPT" };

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

function readDefaultAccount(): string | undefined {
	try {
		return fs.readFileSync(path.join(accountsDir(), "default"), "utf8").trim() || undefined;
	} catch {
		return undefined;
	}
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

/** Quotas that `agy usage --json` reports as used up, and when they reset. */
export function exhaustedQuotas(payload: any, now = Date.now()): { pool: QuotaPool; until: number }[] {
	const groups = payload?.command?.data?.groups;
	if (!Array.isArray(groups)) return [];
	const exhausted: { pool: QuotaPool; until: number }[] = [];
	for (const group of groups) {
		if (!Array.isArray(group?.buckets)) continue;
		for (const bucket of group.buckets) {
			if (!bucket || typeof bucket !== "object") continue;
			// Go's omitempty leaves out 0.0
			const fraction = bucket.remaining_fraction ?? 0;
			if (typeof fraction !== "number" || !(fraction <= 0)) continue;
			const resetAt = Date.parse(String(bucket.reset_time ?? ""));
			exhausted.push({
				pool: /gemini/i.test(String(group.name ?? "")) ? "gemini" : "other",
				until: resetAt > now ? resetAt : now + DEFAULT_COOLDOWN_MS,
			});
		}
	}
	return exhausted;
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
	private readonly blockedUntil = new Map<string, number>();
	private readonly usageCheckedAt = new Map<string, number>();
	private readonly models = new Map<string, Set<string>>();

	/** Read from disk every time, so accounts added while Pi is running show up. */
	list(): AgyAccount[] {
		return accountsEnabled() ? readAccounts() : [];
	}

	/** The account in use, or undefined when `agy` runs directly on the host. */
	current(): AgyAccount | undefined {
		return this.ordered()[0];
	}

	setCurrent(name: string): void {
		this.selected = name;
	}

	/** Forget that an account ran out of quota. */
	unblock(name: string): void {
		for (const pool of Object.keys(POOL_LABELS)) this.blockedUntil.delete(`${name}/${pool}`);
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

	/** The next account with quota left that has not been tried yet. */
	pick(modelId: string, tried: ReadonlySet<string> = new Set()): AgyAccount | undefined {
		const pool = quotaPoolOf(modelId);
		return this.candidates(modelId).find(({ name }) => !tried.has(name) && !this.isBlocked(name, pool));
	}

	/** Like pick(), but falls back to an exhausted account so that agy reports the real error. */
	choose(modelId: string): AgyAccount | undefined {
		return this.pick(modelId) ?? this.candidates(modelId)[0];
	}

	/**
	 * Record a failed request. Returns true if the account is out of quota, which is
	 * checked with `agy usage` because error messages vary.
	 */
	async noteFailure(account: AgyAccount, modelId: string, message: string, signal?: AbortSignal): Promise<boolean> {
		if (signal?.aborted || POLICY_ERROR.test(message)) return false;
		try {
			await this.refreshUsage(account, signal);
		} catch {
			// Go by the message alone.
		}
		const pool = quotaPoolOf(modelId);
		if (this.isBlocked(account.name, pool)) return true;
		if (!QUOTA_ERROR.test(message)) return false;
		this.block(account.name, pool, Date.now() + (parseResetDelay(message) ?? DEFAULT_COOLDOWN_MS));
		return true;
	}

	usageIsStale(name: string): boolean {
		return Date.now() - (this.usageCheckedAt.get(name) ?? 0) > USAGE_STALE_MS;
	}

	/** Fetch an account's usage and note which quotas are used up. */
	async refreshUsage(account: AgyAccount, signal?: AbortSignal): Promise<any> {
		this.usageCheckedAt.set(account.name, Date.now());
		const payload = await fetchAgyUsage(account, scratchDir(), signal);
		for (const { pool, until } of exhaustedQuotas(payload)) this.block(account.name, pool, until);
		return payload;
	}

	describe(): string {
		const accounts = this.list();
		if (accounts.length === 0) {
			return `No agy accounts in use (looked in ${accountsDir()}); running agy on the host.`;
		}
		const current = this.current()?.name;
		return accounts
			.map(({ name }) => {
				const exhausted = (Object.keys(POOL_LABELS) as QuotaPool[])
					.filter((pool) => this.isBlocked(name, pool))
					.map((pool) => {
						const until = new Date(this.blockedUntil.get(`${name}/${pool}`) ?? 0);
						return `${POOL_LABELS[pool]} exhausted until ${until.toLocaleString()}`;
					});
				return `${name === current ? "*" : " "} ${name}: ${exhausted.join(", ") || "available"}`;
			})
			.join("\n");
	}

	private block(name: string, pool: QuotaPool, until: number): void {
		const key = `${name}/${pool}`;
		this.blockedUntil.set(key, Math.max(this.blockedUntil.get(key) ?? 0, until));
	}

	/** All accounts in rotation order, starting with the one in use. */
	private ordered(): AgyAccount[] {
		const accounts = this.list();
		for (const name of [this.selected, process.env.PI_GRAVITY_ACCOUNT, readDefaultAccount()]) {
			const index = accounts.findIndex((account) => account.name === name);
			if (index >= 0) return [...accounts.slice(index), ...accounts.slice(0, index)];
		}
		return accounts;
	}

	/** Accounts that offer the model, or all of them if none is known to. */
	private candidates(modelId: string): AgyAccount[] {
		const accounts = this.ordered();
		const offering = accounts.filter(({ name }) => this.offers(name, modelId));
		return offering.length > 0 ? offering : accounts;
	}
}

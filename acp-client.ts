/**
 * Minimal ACP (Agent Client Protocol) client over stdio JSON-RPC (NDJSON).
 */
import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

type Pending = {
	resolve: (v: any) => void;
	reject: (e: Error) => void;
	method: string;
	/** Only set for prompts, together with the end of the reply so far. */
	sessionId?: string;
	replyTail: string;
};

export type NotificationHandler = (method: string, params: any) => void;
export type RequestHandler = (method: string, params: any) => Promise<any>;

const SIGKILL_DELAY_MS = 2_000;
const REPLY_TAIL_CHARS = 1_000;

/** Has to end the reply and say when the quota resets, so that replies about quotas do not match. */
const QUOTA_NOTICE = /(?:^|\n|⚠\uFE0F?)[ \t]*((?:\w+ )?quota reached\b[^]{0,300}?\bresets? in [\d.dhms ]+)\s*$/i;

/**
 * Find the notice that agy adds to a reply when quota runs out, such as "⚠ Individual quota
 * reached. Please upgrade your subscription to increase your limits. Resets in 137h30m13s."
 */
export function findQuotaNotice(reply: string): string | undefined {
	return QUOTA_NOTICE.exec(reply)?.[1]?.trim();
}

export const PACKAGE_VERSION: string = (() => {
	const parsed = JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8"));
	if (typeof parsed?.version !== "string" || !parsed.version.trim()) {
		throw new Error("pi-gravity package.json is missing a valid version");
	}
	return parsed.version.trim();
})();

export function resolveAgyBinary(): string {
	if (process.env.AGY_BIN) return process.env.AGY_BIN;
	const candidates =
		process.platform === "win32"
			? [path.join(os.homedir(), "AppData", "Local", "agy", "bin", "agy.exe")]
			: [path.join(os.homedir(), ".local", "bin", "agy"), "/usr/local/bin/agy"];
	for (const c of candidates) if (fs.existsSync(c)) return c;
	return process.platform === "win32" ? "agy.exe" : "agy";
}

// Setup can wait on either ACP or a Pi callback. Do not start the operation after cancellation.
export async function waitForSetup<T>(signal: AbortSignal | undefined, run: () => T | Promise<T>): Promise<T> {
	if (!signal) return run();
	if (signal.aborted) throw new Error("Request was aborted");
	let onAbort!: () => void;
	try {
		return await new Promise<T>((resolve, reject) => {
			onAbort = () => reject(new Error("Request was aborted"));
			signal.addEventListener("abort", onAbort, { once: true });
			Promise.resolve(run()).then(resolve, reject);
		});
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

export class AcpClient {
	private readonly bin: string;
	private readonly args: string[];
	private readonly cwd: string;
	private readonly env: NodeJS.ProcessEnv;
	private proc: ChildProcess | undefined;
	private buffer = "";
	private nextId = 1;
	private pending = new Map<number, Pending>();
	private stderrTail = "";
	private closed = false;
	initializeResult: any;

	onNotification: NotificationHandler = () => {};
	onRequest: RequestHandler = async (method) => {
		throw Object.assign(new Error(`Method not supported: ${method}`), { code: -32601 });
	};
	onExit: (info: { code: number | null; signal: NodeJS.Signals | null; stderr: string }) => void = () => {};

	constructor(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) {
		this.bin = bin;
		this.args = args;
		this.cwd = cwd;
		this.env = env;
	}

	get isAlive(): boolean {
		return !!this.proc && !this.closed;
	}

	async start(signal?: AbortSignal): Promise<void> {
		const proc = spawn(this.bin, this.args, {
			cwd: this.cwd,
			env: this.env,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
			shell: false,
		});
		this.proc = proc;
		proc.stdout!.setEncoding("utf8");
		proc.stdout!.on("data", (chunk: string) => this.onData(chunk));
		proc.stderr!.setEncoding("utf8");
		proc.stderr!.on("data", (chunk: string) => {
			this.stderrTail = (this.stderrTail + chunk).slice(-4000);
		});
		proc.stdin!.on("error", (err) => {
			this.kill(new Error(`agy acp stdin write failed: ${err.message}`));
		});

		proc.on("error", (err) => {
			this.closed = true;
			this.failAll(new Error(`agy acp failed to start: ${err.message}`));
		});
		proc.on("close", (code, signal) => {
			this.closed = true;
			this.failAll(
				new Error(`agy acp exited (code=${code}, signal=${signal})${this.stderrTail ? `: ${this.stderrTail.trim()}` : ""}`),
			);
			this.onExit({ code, signal, stderr: this.stderrTail });
		});

		this.initializeResult = await this.request("initialize", {
			protocolVersion: 1,
			// agy executes its own local tools rather than delegating FS/terminal calls to the client.
			clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
			clientInfo: { name: "pi-gravity", version: PACKAGE_VERSION },
		}, signal);
	}

	request<T = any>(method: string, params: any, signal?: AbortSignal): Promise<T> {
		if (!this.proc || this.closed) return Promise.reject(new Error("agy acp is not running"));
		const id = this.nextId++;
		const sessionId = method === "session/prompt" ? params?.sessionId : undefined;
		const send = () => new Promise<T>((resolve, reject) => {
			this.pending.set(id, { resolve, reject, method, sessionId, replyTail: "" });
			this.write({ jsonrpc: "2.0", id, method, params });
		});
		if (!signal) return send();
		return waitForSetup(signal, send).finally(() => this.pending.delete(id));
	}

	notify(method: string, params: any): void {
		this.write({ jsonrpc: "2.0", method, params });
	}

	kill(reason = new Error("agy acp client closed")): void {
		const proc = this.proc;
		if (!proc || this.closed) return;
		this.closed = true;
		this.failAll(reason);
		proc.stdin?.end();
		proc.kill();
		const timer = setTimeout(() => proc.kill("SIGKILL"), SIGKILL_DELAY_MS);
		timer.unref();
		proc.once("close", () => clearTimeout(timer));
	}

	private failAll(err: Error): void {
		for (const p of this.pending.values()) p.reject(err);
		this.pending.clear();
	}

	private write(msg: unknown): void {
		if (this.closed) return;
		this.proc?.stdin?.write(`${JSON.stringify(msg)}\n`);
	}

	private onData(chunk: string): void {
		if (this.closed) return;
		this.buffer += chunk;
		let idx: number;
		while ((idx = this.buffer.indexOf("\n")) >= 0) {
			const line = this.buffer.slice(0, idx).trim();
			this.buffer = this.buffer.slice(idx + 1);
			if (!line) continue;
			let msg: any;
			try {
				msg = JSON.parse(line);
			} catch {
				return this.kill(new Error("agy acp stdout: invalid JSON"));
			}
			if (msg === null || typeof msg !== "object" || Array.isArray(msg)) {
				return this.kill(new Error("agy acp stdout: expected a JSON object"));
			}
			this.dispatch(msg);
		}
	}

	/** Remember how the reply to a running prompt ends, to recognize a quota notice. */
	private trackReply(params: any): void {
		const update = params?.update;
		if (update?.sessionUpdate !== "agent_message_chunk" || update.content?.type !== "text") return;
		for (const p of this.pending.values()) {
			if (p.sessionId === undefined || p.sessionId !== params.sessionId) continue;
			p.replyTail = (p.replyTail + String(update.content.text ?? "")).slice(-REPLY_TAIL_CHARS);
		}
	}

	private dispatch(msg: any): void {
		if (msg.id !== undefined && msg.method === undefined) {
			const p = this.pending.get(msg.id);
			if (!p) return;
			this.pending.delete(msg.id);
			if (msg.error) {
				const err = new Error(`${p.method}: ${msg.error.message ?? "error"} (${msg.error.code})`);
				(err as any).code = msg.error.code;
				p.reject(err);
				return;
			}
			// agy can also report exhausted quota as the end of a reply that looks successful.
			const notice = findQuotaNotice(p.replyTail);
			if (notice) p.reject(new Error(notice));
			else p.resolve(msg.result);
			return;
		}
		if (msg.id !== undefined && msg.method) {
			this.onRequest(msg.method, msg.params).then(
				(result) => this.write({ jsonrpc: "2.0", id: msg.id, result: result ?? null }),
				(err: any) =>
					this.write({
						jsonrpc: "2.0",
						id: msg.id,
						error: { code: typeof err?.code === "number" ? err.code : -32603, message: String(err?.message ?? err) },
					}),
			);
			return;
		}
		if (msg.method) {
			if (msg.method === "session/update") this.trackReply(msg.params);
			this.onNotification(msg.method, msg.params);
		}
	}
}

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { AccountPool, exhaustedQuotas, parseResetDelay, quotaUsage, usedPercent } from "../accounts.ts";
import { findQuotaNotice } from "../acp-client.ts";
import extension, { formatAgyUsage } from "../index.ts";

const RESET = "2099-01-01T00:00:00Z";

// Stands in for `agy acp`: alpha runs out of quota halfway through its reply, beta echoes its prompt.
// Alpha reports that as an error, or for NOTICE_REQUEST as part of a reply that ends normally.
const MOCK_AGY = `
import { writeFileSync } from "node:fs";
const name = process.argv[2];
const quotaFile = process.argv[3];
let buf = "";
let sessions = 0;
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
process.stdin.on("data", (d) => {
	buf += d.toString("utf8");
	const lines = buf.split("\\n");
	buf = lines.pop() || "";
	for (const line of lines) {
		if (!line.trim()) continue;
		const m = JSON.parse(line);
		const update = (u) => send({ method: "session/update", params: { sessionId: m.params.sessionId, update: u } });
		const say = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
		if (m.method === "session/new") {
			const options = [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }];
			if (name === "beta") options.push({ value: "only-in-beta", name: "Only in beta" });
			send({ id: m.id, result: { sessionId: "s" + ++sessions, configOptions: [{ id: "model", options }] } });
		} else if (m.method === "session/prompt" && name === "alpha") {
			say("PARTIAL_REPLY");
			update({
				sessionUpdate: "tool_call", toolCallId: "t1", name: "edit_file", kind: "edit",
				status: "completed", rawInput: { Path: "edited.txt" },
			});
			writeFileSync(quotaFile, "0");
			if (JSON.stringify(m.params.prompt).includes("NOTICE_REQUEST")) {
				say("⚠ Individual quota reached. Please upgrade your subscription ");
				say("to increase your limits. Resets in 137h30m13s.");
				send({ id: m.id, result: { stopReason: "end_turn" } });
			} else {
				send({ id: m.id, error: { code: -32000, message: "RESOURCE_EXHAUSTED" } });
			}
		} else if (m.method === "session/prompt") {
			say("beta:" + m.params.sessionId + ":" + m.params.prompt.map((p) => p.text).join("|"));
			send({ id: m.id, result: { stopReason: "end_turn" } });
		} else if (m.id !== undefined) {
			send({ id: m.id, result: {} });
		}
	}
});
`;

function textOf(message: any): string[] {
	return message.content.filter((b: any) => b.type === "text").map((b: any) => b.text);
}

test("parses quota information", () => {
	assert.equal(parseResetDelay("Your quota will reset after 1h2m3s."), 3_723_000);
	assert.equal(parseResetDelay("quota exceeded"), undefined);
	const groups = [
		{ name: "Gemini Models", buckets: [{ window: "weekly", reset_time: RESET }] },
		{ name: "Claude and GPT models", buckets: [{ window: "5h", remaining_fraction: 0.4 }] },
	];
	const payload = { command: { data: { groups } } };
	assert.deepEqual(exhaustedQuotas(payload), [{ pool: "gemini", until: Date.parse(RESET) }]);
	assert.deepEqual(quotaUsage(payload), { gemini: 100, other: 60 });
});

test("recognizes the quota notice at the end of a reply", () => {
	const notice =
		"Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 137h30m13s.";
	assert.equal(findQuotaNotice(`All tests passed.\n\n⚠ ${notice}\n`), notice);
	assert.equal(findQuotaNotice(`All tests passed.⚠️ ${notice}`), notice);
	assert.equal(parseResetDelay(notice), 495_013_000);
	assert.equal(findQuotaNotice(`⚠ ${notice}\n\nThis is the message that I now handle.`), undefined);
	assert.equal(findQuotaNotice("The error is shown when the quota reached its limit."), undefined);
});

test("reports how much quota is used", () => {
	assert.deepEqual([1, 0.999, 0.4, 0.001, 0].map(usedPercent), [0, 1, 60, 99, 100]);
	const buckets = [{ window: "5h", remaining_fraction: 1 }, { window: "weekly" }];
	const report = formatAgyUsage({ command: { data: { groups: [{ name: "Gemini Models", buckets }] } } });
	assert.match(report, /5-hour {2}░{20} {3}0% used/);
	assert.match(report, /Weekly {2}█{20} 100% used/);
});

test("starts in the least used account and only leaves it when quota runs out", async () => {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-gravity-test-")));
	const saved = { ...process.env };
	const handlers = new Map<string, (event: unknown, ctx: any) => Promise<void>>();
	const entries: any[] = [];
	let piSessionId = "pi-session";
	let provider: any;
	try {
		const data = path.join(dir, "data");
		const project = path.join(dir, "project");
		fs.mkdirSync(project);
		for (const name of ["alpha", "beta"]) {
			fs.mkdirSync(path.join(data, "accounts", name, "home"), { recursive: true });
		}
		const setQuotaLeft = (name: string, fraction: number) =>
			fs.writeFileSync(path.join(data, "accounts", name, "quota"), String(fraction));
		// The script's default account must not matter
		fs.writeFileSync(path.join(data, "default"), "alpha\n");
		const mock = path.join(dir, "mock-agy.mjs");
		fs.writeFileSync(mock, MOCK_AGY);
		// Called like the real script: run -a NAME ARG...
		const script = path.join(dir, "agy-accounts.sh");
		fs.writeFileSync(
			script,
			`name=$3
quota='${data}'/accounts/$name/quota
case "$4" in
	(usage)
		left=$(cat "$quota")
		echo '{"status":"SUCCESS","command":{"data":{"groups":[{"name":"Gemini Models","buckets":[{"window":"weekly","remaining_fraction":'$left',"reset_time":"${RESET}"}]}]}}}'
		;;
	(acp) exec '${process.execPath}' '${mock}' "$name" "$quota" ;;
esac
`,
		);
		process.env.AGY_ACCOUNTS_DIR = data;
		process.env.PI_GRAVITY_ACCOUNTS_SCRIPT = script;
		delete process.env.PI_GRAVITY_ACCOUNTS;

		setQuotaLeft("alpha", 0.7);
		setQuotaLeft("beta", 0.8);
		const pool = new AccountPool();
		await pool.refreshStale();
		assert.equal(pool.choose("gemini-4-neon")?.name, "beta", "starts in the least used account");
		pool.setCurrent("alpha");
		assert.equal(
			pool.choose("gemini-4-neon")?.name,
			"alpha",
			"stays in the current account, even if another one is less used",
		);
		pool.setModels("alpha", ["gemini-4-neon"]);
		pool.setModels("beta", ["gemini-4-neon", "gemini-only-in-beta"]);
		assert.equal(
			pool.choose("gemini-only-in-beta")?.name,
			"beta",
			"leaves the current account if it does not offer the model",
		);
		assert.equal(
			await pool.noteFailure({ name: "alpha" }, "gemini-4-neon", "Suspended: Terms of Service violation"),
			false,
			"a policy refusal does not lead to another account",
		);
		setQuotaLeft("alpha", 0);
		pool.expireUsage("alpha");
		await pool.refreshStale();
		assert.equal(pool.choose("gemini-4-neon")?.name, "beta", "leaves the current account if it is exhausted");

		setQuotaLeft("alpha", 1);
		setQuotaLeft("beta", 0.5);
		const ctx = {
			cwd: project,
			hasUI: false,
			sessionManager: { getBranch: () => entries, getEntries: () => entries, getSessionId: () => piSessionId },
		};
		// Like Pi, use a new instance of the extension whenever a session is opened
		const openSession = async () => {
			await handlers.get("session_shutdown")?.({}, {});
			extension({
				on: (event: string, handler: any) => handlers.set(event, handler),
				registerCommand: () => {},
				registerEntryRenderer: () => {},
				registerProvider: (_name: string, config: any) => {
					provider = config;
				},
				appendEntry: (customType: string, value: unknown) =>
					entries.push({ id: String(entries.length), type: "custom", customType, data: value }),
				appendUsage: () => {},
			} as any);
			await handlers.get("session_start")!({}, ctx);
		};
		await openSession();

		const models = await provider.refreshModels({
			allowNetwork: true,
			signal: new AbortController().signal,
			publish: async () => {},
		});
		assert.deepEqual(
			models.map((m: any) => m.id),
			["gemini-4-neon", "only-in-beta"],
			"offers the models of all accounts",
		);

		const request = { role: "user", content: "FIRST_REQUEST", timestamp: 1 };
		const stream = provider.streamSimple(models[0], { messages: [request] });
		let starts = 0;
		for await (const event of stream) if (event.type === "start") starts++;
		const first = await stream.result();
		assert.equal(first.stopReason, "stop", first.errorMessage);
		assert.equal(starts, 1);
		const [partial, rest] = textOf(first);
		assert.equal(partial, "PARTIAL_REPLY", "keeps what the first account wrote");
		assert.match(rest!, /^beta:s1:/);
		for (const expected of ["FIRST_REQUEST", "PARTIAL_REPLY", "edited.txt"]) {
			assert.ok(rest!.includes(expected), `beta is told about ${expected}`);
		}
		const sync = entries.filter((e) => e.customType === "pi-gravity-sync").at(-1);
		assert.equal(sync.data.account, "beta");

		const secondRequest = { role: "user", content: "SECOND_REQUEST", timestamp: 2 };
		const second = await provider
			.streamSimple(models[0], { messages: [request, first, secondRequest] })
			.result();
		assert.deepEqual(textOf(second), ["beta:s1:SECOND_REQUEST"], "stays in the same session");

		// Alpha is now the least used account, and the new instance does not know that it was exhausted
		setQuotaLeft("alpha", 1);
		await openSession();
		const third = await provider
			.streamSimple(models[0], {
				messages: [
					request,
					first,
					secondRequest,
					second,
					{ role: "user", content: "THIRD_REQUEST", timestamp: 3 },
				],
			})
			.result();
		assert.match(textOf(third)[0]!, /^beta:[^]*THIRD_REQUEST/, "a resumed conversation stays in its account");

		// A new conversation starts in alpha, which reports its quota as part of the reply this time
		piSessionId = "other-pi-session";
		await openSession();
		const fourth = await provider
			.streamSimple(models[0], { messages: [{ role: "user", content: "NOTICE_REQUEST", timestamp: 4 }] })
			.result();
		assert.equal(fourth.stopReason, "stop", fourth.errorMessage);
		assert.equal(textOf(fourth)[0], "PARTIAL_REPLY", "starts in alpha");
		assert.match(textOf(fourth).at(-1)!, /^beta:[^]*NOTICE_REQUEST/, "a quota notice leads to the next account");
	} finally {
		await handlers.get("session_shutdown")?.({}, {});
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

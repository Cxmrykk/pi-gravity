/**
 * Pi extension that confines the upstream sync agent to the repository's files.
 *
 * The agent reads untrusted upstream commits and its report is public, so it must not
 * be able to open files such as Pi's configuration or /proc/self/environ, which
 * contain the API key. Anything that is not clearly allowed is blocked.
 */
import { lstatSync, realpathSync } from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const FILE_TOOLS = new Set(["read", "edit", "write"]);
const SEARCH_TOOLS = new Set(["grep", "find", "ls"]);

function exists(target: string): boolean {
	try {
		lstatSync(target);
		return true;
	} catch {
		return false;
	}
}

/** Follow symlinks, also in the path of a file that is about to be created. */
function resolveLinks(target: string): string {
	// Throws for dangling symlinks, which would create their target
	if (exists(target)) return realpathSync(target);
	return path.join(resolveLinks(path.dirname(target)), path.basename(target));
}

function isAllowed(root: string, toolName: string, input: Record<string, unknown>): boolean {
	const isSearch = SEARCH_TOOLS.has(toolName);
	if (!isSearch && !FILE_TOOLS.has(toolName)) return false;

	const target = input.path || (isSearch ? "." : undefined);
	// Pi gives some prefixes a special meaning, such as "~" and "@"
	if (typeof target !== "string" || !/^[\w./]/.test(target) || target.includes(":")) return false;

	let relative: string;
	try {
		relative = path.relative(root, resolveLinks(path.resolve(root, target)));
	} catch {
		return false;
	}
	const [first] = relative.split(path.sep);
	return first !== ".." && first !== ".git" && !path.isAbsolute(relative);
}

export default function (pi: ExtensionAPI) {
	const root = realpathSync(process.cwd());

	pi.on("tool_call", async (event) => {
		if (isAllowed(root, event.toolName, event.input as Record<string, unknown>)) return undefined;
		return { block: true, reason: "Only files in the repository, except .git, can be accessed." };
	});
}

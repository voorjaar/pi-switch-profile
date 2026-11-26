/**
 * Point tsc at the pi release this machine actually runs.
 *
 * `npm run check` has to work on every box that has pi installed, so the type sources cannot be
 * absolute paths from one developer's home directory. The release install is where the running
 * `pi` binary lives, so checking against it checks against the API the extension really loads.
 *
 * Writes `tsconfig.generated.json` (gitignored); `npm run check` compiles with it.
 */
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

function agentDir() {
	// pi's own override for the agent directory, then the default.
	return process.env.PI_CODING_AGENT_DIR ?? process.env.PI_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

/** Newest release install that ships the extension API types. */
function installedPiTypes() {
	const releases = join(agentDir(), "install", "releases");
	if (!existsSync(releases)) return undefined;
	const candidates = readdirSync(releases, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => join(releases, entry.name, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.d.ts"))
		.filter((path) => existsSync(path));
	if (candidates.length === 0) return undefined;
	return candidates.sort((a, b) => compareVersions(versionOf(a), versionOf(b))).at(-1);
}

function versionOf(path) {
	const match = path.match(/releases\/([^/]+)\//);
	return match?.[1] ?? "0.0.0";
}

function compareVersions(a, b) {
	const pa = a.split(".").map(Number);
	const pb = b.split(".").map(Number);
	for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
		const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

const piTypes = installedPiTypes();
if (piTypes === undefined) {
	console.error(
		[
			"scripts/sync-tsconfig.mjs: no pi release install found.",
			`Looked under ${join(agentDir(), "install", "releases")} for @earendil-works/pi-coding-agent.`,
			"Install pi (or set PI_CODING_AGENT_DIR, or add @earendil-works/pi-coding-agent as a dev dependency) before npm run check.",
		].join("\n"),
	);
	process.exit(1);
}

const releaseNodeModules = join(piTypes, "..", "..", "..");
const generated = {
	extends: "./tsconfig.json",
	compilerOptions: {
		typeRoots: [join(releaseNodeModules, "@types"), join(repoRoot, "node_modules", "@types")],
		paths: {
			"@earendil-works/pi-coding-agent": [piTypes],
		},
	},
};

writeFileSync(join(repoRoot, "tsconfig.generated.json"), `${JSON.stringify(generated, null, 2)}\n`, "utf8");
console.log(`tsconfig.generated.json: type-checking against pi ${versionOf(piTypes)}`);

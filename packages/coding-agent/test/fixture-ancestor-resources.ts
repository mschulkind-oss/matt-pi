// Instruction and skill paths outside the temporary fixtures are ambient, not test data.
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

export function getAmbientFixtureResources(): Set<string> {
	const paths = new Set<string>();
	let directory = dirname(resolve(tmpdir()));
	for (;;) {
		for (const name of ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]) {
			paths.add(join(directory, name));
		}
		paths.add(join(directory, ".agents", "skills"));
		const parent = dirname(directory);
		if (parent === directory) return paths;
		directory = parent;
	}
}

// Reads a TOML file (the yolo user-config layers) as plain data. Node has no
// TOML parser and this repo has no node_modules, so the parse is Python's
// standard-library tomllib, called once per file.
import { execFileSync } from "node:child_process";

const script = "import tomllib,json,sys;print(json.dumps(tomllib.load(open(sys.argv[1],'rb'))))";

export function loadToml(path) {
  return JSON.parse(execFileSync("python3", ["-I", "-c", script, path], { encoding: "utf8" }));
}

// Spells one TOML string value: JSON string escaping is a valid TOML basic string.
export const tomlString = (value) => JSON.stringify(value);

// Spells a flat list of strings as a TOML array.
export const tomlStrings = (values) => `[${values.map(tomlString).join(", ")}]`;

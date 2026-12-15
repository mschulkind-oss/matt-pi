/**
 * The environment every git READ in this extension spawns with.
 *
 * `GIT_OPTIONAL_LOCKS=0` is the promise such a read makes: it observes the repository and
 * writes nothing to it. Without it `git status` and `git diff` refresh the index as a side
 * effect, which takes `.git/index.lock` in the checkout being read — the one a lander, another
 * lane, or the owner is staging into at that moment. The failure that produces names a lock
 * nobody deliberately took: `fatal: Unable to create '.../index.lock': File exists`.
 *
 * Required locks are untouched. This suppresses OPTIONAL ones only, so a command that must
 * write its index (`git add`, `git commit`) still writes it.
 */
export function gitReadEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return { ...process.env, ...(extra ?? {}), GIT_OPTIONAL_LOCKS: "0" };
}

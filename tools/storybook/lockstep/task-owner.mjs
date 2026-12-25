// Background task owner for the lockstep harness. Pure: no Pi import, so the node tests can load it.
//
// Ctrl+B yields a running foreground bash command to the registered owner. This owner records the
// yielded child and answers with a fixed task id, so scenarios can wait for it deterministically.

export const LOCKSTEP_TASK_ID = "lockstep-task";

/**
 * Register the owner with Pi's foreground bash hook.
 *
 * @param {(adopter: Function) => void} setAdopter Pi's setForegroundBashAdopter
 * @returns {Set<object>} the children the owner has adopted so far
 */
export function registerTaskOwner(setAdopter) {
	const children = new Set();
	setAdopter(({ child }) => {
		children.add(child);
		return { taskId: LOCKSTEP_TASK_ID };
	});
	return children;
}

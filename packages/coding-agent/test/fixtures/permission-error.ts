/** Portable syscall error fixture; all successful operations still use the real filesystem. */
export function permissionError(path: string, syscall: string): NodeJS.ErrnoException {
	return Object.assign(new Error(`EACCES: permission denied, ${syscall} '${path}'`), {
		code: "EACCES",
		errno: -13,
		path,
		syscall,
	});
}

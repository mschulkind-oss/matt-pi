/** Only an explicit PI_INTERCOM_ASK_TIMEOUT_MS bounds a supervisor reply; an ended run still retires its request. */
export function askTimeoutMs(): number | undefined {
	const parsed = Number(process.env.PI_INTERCOM_ASK_TIMEOUT_MS);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

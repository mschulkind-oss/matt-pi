import { LocalPerformanceRecorder } from "../../src/core/api-performance-recorder.ts";

const recorder = new LocalPerformanceRecorder(process.argv[2], { maxFileBytes: 1, retainedFiles: 1 });
process.on("message", (command: "write" | "close") => {
	if (command === "write") {
		recorder.noteUnsupported("bedrock-converse-stream", {
			record: () => {},
			sessionId: `synthetic-${process.pid}`,
			purpose: "assistant",
		});
		void recorder.flush().then(() => process.send?.("written"));
	} else {
		recorder.close();
		process.exit(0);
	}
});
process.send?.("ready");

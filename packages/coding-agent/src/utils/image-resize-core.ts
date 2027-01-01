import { applyExifOrientation } from "./exif-orientation.ts";
import { loadPhoton } from "./photon.ts";

export interface ImageResizeOptions {
	maxWidth?: number; // Default: 1568 (frontier vision tile edge)
	maxHeight?: number; // Default: 1568
	maxBytes?: number; // Default: 384KB of base64 payload (hard inline ceiling)
	jpegQuality?: number; // Default: 80
}

export interface ResizedImage {
	data: string; // base64
	mimeType: string;
	originalWidth: number;
	originalHeight: number;
	width: number;
	height: number;
	wasResized: boolean;
}

/**
 * Tag on image resize worker replies. Node can post its own messages on the worker channel
 * (for example `{ "watch:require": [...] }` under `node --watch`), so replies must be identifiable.
 */
export const IMAGE_RESIZE_WORKER_RESPONSE_TYPE = "pi:image-resize-response";

export type ResizeImageWorkerResponse =
	| { type: typeof IMAGE_RESIZE_WORKER_RESPONSE_TYPE; result: ResizedImage | null }
	| { type: typeof IMAGE_RESIZE_WORKER_RESPONSE_TYPE; error: string };

// Frontier vision tile edge: the longest side is downscaled to at most this many pixels.
const DEFAULT_MAX_DIMENSION = 1568;
// Hard inline ceiling: 384KB of base64 payload (~288KB binary). An image that still
// exceeds it after resizing and re-compression is refused, never inlined.
const DEFAULT_MAX_BYTES = 384 * 1024;
// An image inside the dimension bounds whose base64 already exceeds this is re-encoded
// (PNG -> WebP/JPEG), so a screenshot does not ship raw PNG size into history.
const INLINE_UNCOMPRESSED_MAX_BYTES = 150 * 1024;

const DEFAULT_OPTIONS: Required<ImageResizeOptions> = {
	maxWidth: DEFAULT_MAX_DIMENSION,
	maxHeight: DEFAULT_MAX_DIMENSION,
	maxBytes: DEFAULT_MAX_BYTES,
	jpegQuality: 80,
};

/**
 * Resolve the caller's profile against the ceiling, per field taking the smaller value.
 *
 * The ceiling is a safety limit for what may enter session history, not a default a caller may
 * override: `read` passes `ctx.model.inputLimits.images.resize`, so a model catalogue entry that
 * still carries a pre-ceiling profile (deepseek-v4.1-flash: 2000x2000, 4.5MB of base64) would
 * otherwise widen the limit just by naming a model, and every request of that conversation was
 * refused with HTTP 413 for exceeding the provider's 30MB image budget. A profile may narrow the
 * ceiling; it may not widen it. `jpegQuality` is a quality knob rather than a bound, so it passes
 * through untouched.
 */
function clampToInlineCeiling(options?: ImageResizeOptions): Required<ImageResizeOptions> {
	const resolved = { ...DEFAULT_OPTIONS, ...options };
	return {
		...resolved,
		maxWidth: Math.min(resolved.maxWidth, DEFAULT_MAX_DIMENSION),
		maxHeight: Math.min(resolved.maxHeight, DEFAULT_MAX_DIMENSION),
		maxBytes: Math.min(resolved.maxBytes, DEFAULT_MAX_BYTES),
	};
}

interface EncodedCandidate {
	data: string;
	encodedSize: number;
	mimeType: string;
}

/**
 * Surrender the current event-loop turn so a burst of synchronous Photon encodes cannot hold
 * the interactive UI thread: each `await` lets pending input dispatch interleave between
 * candidate encodings. This must be a macrotask yield (`setImmediate`), not a bare resolved
 * promise: microtask-only yields still run the whole candidate sweep inside one turn.
 */
function yieldToEventLoop(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

function encodeCandidate(buffer: Uint8Array, mimeType: string): EncodedCandidate {
	const data = Buffer.from(buffer).toString("base64");
	return {
		data,
		encodedSize: Buffer.byteLength(data, "utf-8"),
		mimeType,
	};
}

/**
 * Resize an image to fit within the specified max dimensions and encoded file size.
 * Returns null if the image cannot be resized below maxBytes.
 *
 * Uses Photon (Rust/WASM) for image processing. If Photon is not available,
 * returns null.
 *
 * Strategy for staying under maxBytes:
 * 1. If the image is inside the dimension bounds and already small, inline it unchanged
 * 2. Otherwise resize to maxWidth/maxHeight, then try PNG, WebP and JPEG encodings in that
 *    order and return the first candidate under maxBytes. The order is deliberate: PNG keeps
 *    text legible whenever it fits and only falls through to WebP/JPEG when it cannot; picking
 *    the smallest candidate instead would send every text screenshot to JPEG. An event-loop
 *    yield sits between candidate encodings so the sweep cannot hold the interactive UI
 *    thread; the order, the first-fit selection, and the returned bytes are unchanged
 * 3. If still too large, try lower JPEG quality and progressively smaller dimensions
 * 4. If it still cannot fit, return null so the caller can refuse it with a named action
 */
export async function resizeImageInProcess(
	inputBytes: Uint8Array,
	mimeType: string,
	options?: ImageResizeOptions,
): Promise<ResizedImage | null> {
	const opts = clampToInlineCeiling(options);
	const inputBase64Size = Math.ceil(inputBytes.byteLength / 3) * 4;

	const photon = await loadPhoton();
	if (!photon) {
		return null;
	}

	let image: ReturnType<typeof photon.PhotonImage.new_from_byteslice> | undefined;
	try {
		const rawImage = photon.PhotonImage.new_from_byteslice(inputBytes);
		image = applyExifOrientation(photon, rawImage, inputBytes);
		if (image !== rawImage) rawImage.free();

		const originalWidth = image.get_width();
		const originalHeight = image.get_height();
		const format = mimeType.split("/")[1] ?? "png";

		// Check if already within all limits (dimensions AND a size small enough to inline
		// without re-encoding). Anything larger is compressed below.
		if (
			originalWidth <= opts.maxWidth &&
			originalHeight <= opts.maxHeight &&
			inputBase64Size <= Math.min(opts.maxBytes, INLINE_UNCOMPRESSED_MAX_BYTES)
		) {
			return {
				data: Buffer.from(inputBytes).toString("base64"),
				mimeType: mimeType || `image/${format}`,
				originalWidth,
				originalHeight,
				width: originalWidth,
				height: originalHeight,
				wasResized: false,
			};
		}

		// Calculate initial dimensions respecting max limits
		let targetWidth = originalWidth;
		let targetHeight = originalHeight;

		if (targetWidth > opts.maxWidth) {
			targetHeight = Math.round((targetHeight * opts.maxWidth) / targetWidth);
			targetWidth = opts.maxWidth;
		}
		if (targetHeight > opts.maxHeight) {
			targetWidth = Math.round((targetWidth * opts.maxHeight) / targetHeight);
			targetHeight = opts.maxHeight;
		}

		function fits(candidate: EncodedCandidate, width: number, height: number): ResizedImage | null {
			if (candidate.encodedSize >= opts.maxBytes) {
				return null;
			}
			return {
				data: candidate.data,
				mimeType: candidate.mimeType,
				originalWidth,
				originalHeight,
				width,
				height,
				wasResized: true,
			};
		}

		const qualitySteps = Array.from(new Set([opts.jpegQuality, 85, 70, 55, 40]));
		let currentWidth = targetWidth;
		let currentHeight = targetHeight;

		while (true) {
			// Candidates are encoded lazily in first-fit order (PNG, WebP, then JPEG at each
			// quality step) and checked one at a time, so an early fit burns no further
			// encodes. A yield follows every miss, so input dispatch interleaves with the
			// sweep instead of waiting behind it.
			const resized = photon!.resize(image!, currentWidth, currentHeight, photon!.SamplingFilter.Lanczos3);
			try {
				const png = encodeCandidate(resized.get_bytes(), "image/png");
				const pngFit = fits(png, currentWidth, currentHeight);
				// Keep the upstream smaller-encoding rule for a JPEG photo. For a screenshot,
				// preserve the fork's lossless-first behavior and avoid unnecessary encodes.
				const photo = mimeType === "image/jpeg";
				if (pngFit && !photo) return pngFit;
				await yieldToEventLoop();
				if (photo) {
					const jpeg = encodeCandidate(resized.get_bytes_jpeg(opts.jpegQuality), "image/jpeg");
					const jpegFit = fits(jpeg, currentWidth, currentHeight);
					if (jpegFit && (!pngFit || jpeg.encodedSize < png.encodedSize)) return jpegFit;
					if (pngFit) return pngFit;
					await yieldToEventLoop();
				}

				try {
					const webpFit = fits(
						encodeCandidate(resized.get_bytes_webp(), "image/webp"),
						currentWidth,
						currentHeight,
					);
					if (webpFit) {
						return webpFit;
					}
				} catch {
					// Some photon builds have no WebP encoder; PNG and JPEG still cover the size.
				}
				await yieldToEventLoop();

				for (const quality of photo ? qualitySteps.slice(1) : qualitySteps) {
					const jpegFit = fits(
						encodeCandidate(resized.get_bytes_jpeg(quality), "image/jpeg"),
						currentWidth,
						currentHeight,
					);
					if (jpegFit) {
						return jpegFit;
					}
					await yieldToEventLoop();
				}
			} finally {
				resized.free();
			}

			if (currentWidth === 1 && currentHeight === 1) {
				break;
			}

			const nextWidth = currentWidth === 1 ? 1 : Math.max(1, Math.floor(currentWidth * 0.75));
			const nextHeight = currentHeight === 1 ? 1 : Math.max(1, Math.floor(currentHeight * 0.75));
			if (nextWidth === currentWidth && nextHeight === currentHeight) {
				break;
			}

			currentWidth = nextWidth;
			currentHeight = nextHeight;
		}

		return null;
	} catch {
		return null;
	} finally {
		if (image) {
			image.free();
		}
	}
}

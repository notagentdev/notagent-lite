import { parentPort, workerData } from "node:worker_threads";
import photon from "@silvia-odwyer/photon-node";
import type { ImageRequest, InlineImage } from "./image.ts";

function makeInline({ bytes, mimeType, resize, validate, options }: ImageRequest): InlineImage | null {
	const inputType = mimeType.split(";")[0]?.trim().toLowerCase() ?? mimeType;
	const canonicalType = inputType === "image/jpg" ? "image/jpeg" : inputType;
	const convert = !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(canonicalType);
	const hints: string[] = [];
	let outputType = convert ? "image/png" : canonicalType;
	if (!resize && !convert && !validate)
		return { data: Buffer.from(bytes).toString("base64"), mimeType: outputType, hints };
	const image = photon.PhotonImage.new_from_byteslice(bytes);
	try {
		const width = image.get_width();
		const height = image.get_height();
		const maxBytes = options?.maxBytes ?? 4.5 * 1024 * 1024;
		const scale = Math.min(1, (options?.maxWidth ?? 2000) / width, (options?.maxHeight ?? 2000) / height);
		let result = convert ? image.get_bytes() : bytes;
		if (resize && (scale < 1 || Math.ceil(result.length / 3) * 4 >= maxBytes)) {
			let w = Math.max(1, Math.round(width * scale));
			let h = Math.max(1, Math.round(height * scale));
			const qualities = [...new Set([options?.jpegQuality ?? 80, 85, 70, 55, 40])];
			while (true) {
				const smaller = photon.resize(image, w, h, photon.SamplingFilter.Lanczos3);
				try {
					const png = smaller.get_bytes();
					const preferred = smaller.get_bytes_jpeg(qualities[0] ?? 80);
					const candidates = [
						{ bytes: png, mime: "image/png" },
						{ bytes: preferred, mime: "image/jpeg" },
					].sort((a, b) => a.bytes.length - b.bytes.length);
					let candidate = candidates.find((value) => Math.ceil(value.bytes.length / 3) * 4 < maxBytes);
					for (const quality of qualities.slice(1)) {
						if (candidate) break;
						const jpeg = smaller.get_bytes_jpeg(quality);
						if (Math.ceil(jpeg.length / 3) * 4 < maxBytes) candidate = { bytes: jpeg, mime: "image/jpeg" };
					}
					if (candidate) {
						result = candidate.bytes;
						outputType = candidate.mime;
						hints.push(
							`[Image: original ${width}x${height}, displayed at ${w}x${h}. Multiply coordinates by ${(width / w).toFixed(2)} to map to original image.]`,
						);
						break;
					}
				} finally {
					smaller.free();
				}
				if (w === 1 && h === 1) return null;
				w = Math.max(1, Math.floor(w * 0.75));
				h = Math.max(1, Math.floor(h * 0.75));
			}
		}
		if (convert && outputType !== inputType) hints.unshift(`[Image converted from ${inputType} to ${outputType}.]`);
		return { data: Buffer.from(result).toString("base64"), mimeType: outputType, hints };
	} finally {
		image.free();
	}
}

if (parentPort) {
	// Photon reports malformed encodings by throwing from its WASM decoder.
	const request: ImageRequest = workerData;
	let result: InlineImage | null;
	try {
		result = makeInline(request);
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		result = null;
	}
	parentPort.postMessage(result);
}

import { Buffer } from "node:buffer";
import { Service } from "@deepseek-ai/cordis";
import { HarnessError } from "@deepseek-ai/dsh-error";
//#region lib/types/error.js
/** Attachment failure class. @module @deepseek-ai/dsh-attachment/error */
const IMAGE_ADMISSION_ERROR_CODES = [
	"TOO_MANY_IMAGES",
	"IMAGES_TOO_LARGE",
	"UNSUPPORTED_IMAGE_TYPE",
	"INVALID_IMAGE_BASE64",
	"INVALID_IMAGE",
	"IMAGE_TYPE_MISMATCH",
	"IMAGE_TOO_LARGE",
	"IMAGE_TOO_MANY_PIXELS",
	"IMAGE_DIMENSION_TOO_LARGE"
];
const ATTACHMENT_ERROR_CODES = [
	...IMAGE_ADMISSION_ERROR_CODES,
	"INVALID_FILE_BASE64",
	"INVALID_ATTACHMENT_REF",
	"ATTACHMENT_CORRUPT",
	"ATTACHMENT_WRITE_FAILED",
	"ATTACHMENT_NOT_FOUND",
	"ATTACHMENT_READ_FAILED",
	"ATTACHMENT_PROJECTION_UNSUPPORTED",
	"IMAGE_REQUEST_TOO_LARGE",
	"ATTACHMENT_FILES_UNSUPPORTED"
];
/** Runtime membership for structurally compatible errors crossing package boundaries. */
const IMAGE_ADMISSION_ERROR_CODE_SET = new Set(IMAGE_ADMISSION_ERROR_CODES);
const ATTACHMENT_ERROR_CODE_SET = new Set(ATTACHMENT_ERROR_CODES);
/**
* Stable failures suitable for host RPC error mapping. Extends {@link HarnessError}, so a tool
* result that fails with it records `name` `AttachmentError` and its `code`. Consumers that may
* receive an error from a duplicate package installation identify it with {@link isAttachmentError},
* which matches the code instead of the prototype chain.
*/
var AttachmentError = class extends HarnessError {
	/** Stable machine-routing failure code. */
	code;
	/**
	* @param message - human-readable failure description without raw bytes or host paths.
	* @param code - stable machine-routing code.
	* @param options - optional chained cause.
	*/
	constructor(message, code, options) {
		super(message, code, options);
		this.name = "AttachmentError";
		this.code = code;
	}
};
/**
* Identify attachment failures by their stable code across duplicate package installations.
* @param error - failure raised while validating, persisting, or reading an attachment.
* @returns whether the failure carries a recognized attachment error code.
*/
function isAttachmentError(error) {
	return error instanceof Error && "code" in error && typeof error.code === "string" && ATTACHMENT_ERROR_CODE_SET.has(error.code);
}
/**
* Distinguish caller-correctable image admission failures from storage faults.
* @param error - failure raised while validating or persisting an image batch.
* @returns whether the caller can correct the proposed image content or batch.
*/
function isImageAdmissionError(error) {
	return error instanceof Error && "code" in error && typeof error.code === "string" && IMAGE_ADMISSION_ERROR_CODE_SET.has(error.code);
}
//#endregion
//#region lib/types/admission.js
/** Wire-form admission of base64-encoded image uploads. @module @deepseek-ai/dsh-attachment/admission */
/** Decode one upload payload while rejecting non-canonical base64 forms. */
function decodeCanonicalBase64(data, empty, code) {
	const decoded = Buffer.from(data, "base64");
	if (data.length === 0 && empty === "reject" || decoded.toString("base64") !== data) throw new AttachmentError(code === "INVALID_IMAGE_BASE64" ? "Image upload is not canonical base64." : "File upload is not canonical base64.", code);
	return new Uint8Array(decoded);
}
function decodeBase64(data) {
	return decodeCanonicalBase64(data, "reject", "INVALID_IMAGE_BASE64");
}
/** Store input for one decoded upload. */
function saveInput(image) {
	return {
		data: decodeBase64(image.data),
		mediaType: image.mediaType,
		...image.name === void 0 ? {} : { name: image.name }
	};
}
/**
* Admit one wire image batch: enforce canonical base64 on every member, then
* delegate batch admission — count and aggregate-byte limits, media-type and
* per-image validation, ordered commit — to {@link AttachmentStore.saveImages}.
* The shared entry for every RPC endpoint accepting browser uploads.
* @param attachments - the deployment attachment store owning batch policy.
* @param images - base64-encoded uploads in caller order.
* @returns durable references in the same order as `images`.
* @throws AttachmentError on a non-canonical payload or a refused batch.
*/
async function admitEncodedImages(attachments, images) {
	return attachments.saveImages(images.map(saveInput));
}
/**
* Admit one wire file upload: enforce canonical base64 (an empty file is a
* valid zero-byte payload), then delegate verbatim commit to
* {@link AttachmentStore.saveFile}. The shared entry for every RPC endpoint
* accepting browser file uploads.
* @param attachments - the deployment attachment store.
* @param file - base64-encoded upload and optional display name.
* @returns the durable content-addressed file reference.
* @throws AttachmentError on a non-canonical payload or a storage failure.
*/
async function admitEncodedFile(attachments, file) {
	return attachments.saveFile({
		data: decodeCanonicalBase64(file.data, "accept", "INVALID_FILE_BASE64"),
		...file.name === void 0 ? {} : { name: file.name }
	});
}
//#endregion
//#region lib/types/brand.js
/** Attachment identifier brand. @module @deepseek-ai/dsh-attachment/brand */
/**
* Brand a validated storage identifier.
* @param value - backend-produced opaque identifier.
* @returns the branded identifier.
*/
function AttachmentId(value) {
	return value;
}
/**
* Brand a validated request-image transformation identifier.
* @param value - attachment-provider-produced opaque identifier.
* @returns the branded identifier.
*/
function ImageVariantId(value) {
	return value;
}
//#endregion
//#region lib/types/request-projection.js
/**
* Pure request-projection geometry shared by model routes and provider-side
* request pricing. @module @deepseek-ai/dsh-attachment/request-projection
*/
/**
* Compute aspect-preserving integer dimensions within total-pixel, width, and height limits.
* @param width - positive source width.
* @param height - positive source height.
* @param maxPixels - positive width-times-height cap.
* @param maxWidth - optional maximum width in pixels.
* @param maxHeight - optional maximum height in pixels.
* @returns inward-rounded dimensions; small images are not enlarged.
*/
function requestImageDimensions(width, height, maxPixels, maxWidth = Infinity, maxHeight = Infinity) {
	const scale = Math.min(1, Math.sqrt(maxPixels / (width * height)), maxWidth / width, maxHeight / height);
	if (scale === 1) return {
		width,
		height
	};
	if (width >= height) {
		let projectedWidth = Math.max(1, Math.floor(width * scale));
		let projectedHeight = Math.max(1, Math.round(projectedWidth * height / width));
		while (projectedWidth * projectedHeight > maxPixels && projectedWidth > 1) {
			projectedWidth -= 1;
			projectedHeight = Math.max(1, Math.round(projectedWidth * height / width));
		}
		return {
			width: projectedWidth,
			height: projectedHeight
		};
	}
	let projectedHeight = Math.max(1, Math.floor(height * scale));
	let projectedWidth = Math.max(1, Math.round(projectedHeight * width / height));
	while (projectedWidth * projectedHeight > maxPixels && projectedHeight > 1) {
		projectedHeight -= 1;
		projectedWidth = Math.max(1, Math.round(projectedHeight * width / height));
	}
	return {
		width: projectedWidth,
		height: projectedHeight
	};
}
/**
* Compute aspect-preserving integer dimensions with an exact long edge; the
* short edge rounds to the nearest pixel, as an encoder resize by the
* long edge alone.
* @param width - positive source width.
* @param height - positive source height.
* @param longEdge - positive target for the longer source edge.
* @returns the target dimensions; a long edge at or above the source returns the source unchanged.
*/
function longEdgeDimensions(width, height, longEdge) {
	if (longEdge >= Math.max(width, height)) return {
		width,
		height
	};
	return width >= height ? {
		width: longEdge,
		height: Math.max(1, Math.round(longEdge * height / width))
	} : {
		width: Math.max(1, Math.round(longEdge * width / height)),
		height: longEdge
	};
}
//#endregion
//#region lib/types/index.js
/** Durable attachment storage seam (`ctx.attachments`). @module @deepseek-ai/dsh-attachment */
/** Whether one admission part still carries encoded image bytes. */
function isEncodedImage(part) {
	return part.type === "image" && !("attachment" in part);
}
/** Whether one admission part references an image an earlier upload stored. */
function isStoredImage(part) {
	return part.type === "image" && "attachment" in part;
}
/** Refuse one message whose images exceed the configured count or aggregate byte limit. */
function assertMessageImages(limits, count, bytes) {
	if (count > limits.maxImagesPerMessage) throw new AttachmentError("Image batch exceeds the configured image-count limit.", "TOO_MANY_IMAGES");
	if (bytes > limits.maxMessageImageBytes) throw new AttachmentError("Image batch exceeds the configured aggregate image-byte limit.", "IMAGES_TOO_LARGE");
}
/** Immutable binary attachment service. Implementations validate bytes before publishing a reference. */
var AttachmentStore = class extends Service {
	constructor(ctx) {
		super(ctx, "attachments");
	}
	/**
	* Validate one ordered image batch before committing any member.
	* Validation failures start no writes; storage failures return no partial
	* references, although already published content-addressed objects may stay
	* unreachable until a future retention policy collects them.
	* @param inputs - encoded images in their owning message order.
	* @returns durable references in the exact input order.
	*/
	validateImageBatch(inputs) {
		const limits = this.imageLimits;
		assertMessageImages(limits, inputs.length, inputs.reduce((sum, input) => sum + input.data.byteLength, 0));
		for (const input of inputs) if (!limits.mediaTypes.includes(input.mediaType)) throw new AttachmentError(`Image type ${input.mediaType} is not accepted by this deployment.`, "UNSUPPORTED_IMAGE_TYPE");
	}
	/**
	* Validate and durably commit one ordered image batch.
	* @param inputs - encoded images in owning-message order.
	* @returns durable normalized attachment references in the same order after every member succeeds.
	*/
	async saveImages(inputs) {
		this.validateImageBatch(inputs);
		for (const input of inputs) await this.validateImage(input);
		const refs = [];
		for (const input of inputs) refs.push(await this.saveImage(input));
		return refs;
	}
	/**
	* Admit one Host prompt and replace each encoded image with its durable reference.
	* Text, durable file references, and already stored images pass through unchanged.
	* Every image part counts toward `maxImagesPerMessage` and `maxMessageImageBytes`;
	* a stored image counts the bytes of the upload that stored it. Refused content
	* starts no writes. A prompt without encoded images performs no storage operation.
	* @param content - prompt parts in message order after upload receipt resolution.
	* @returns admitted prompt parts in the same order as `content`.
	* @throws AttachmentError when the image batch is refused.
	*/
	async admitPromptContent(content) {
		const encoded = content.filter(isEncodedImage);
		const stored = content.filter(isStoredImage);
		if (stored.length > 0) assertMessageImages(this.imageLimits, encoded.length + stored.length, encoded.reduce((sum, part) => sum + Buffer.byteLength(part.data, "base64"), 0) + stored.reduce((sum, part) => sum + part.encodedBytes, 0));
		const refs = encoded.length === 0 ? [] : await admitEncodedImages(this, encoded);
		let next = 0;
		return content.map((part) => {
			if (part.type === "text") return {
				type: "text",
				text: part.text
			};
			if (part.type === "file") return {
				type: "file",
				attachment: part.attachment
			};
			if ("attachment" in part) return {
				type: "image",
				attachment: part.attachment
			};
			return {
				type: "image",
				attachment: refs[next++]
			};
		});
	}
	/**
	* Decode and durably commit one canonical base64 file upload.
	* @param input - canonical base64 bytes and optional display name.
	* @returns the durable content-addressed file reference.
	* @throws AttachmentError when the encoding or storage operation is refused.
	*/
	admitEncodedFile(input) {
		return admitEncodedFile(this, input);
	}
	/**
	* Identify a failure emitted by this attachment capability by its stable code.
	* @param error - value caught from an attachment operation.
	* @returns whether the value is an attachment failure.
	*/
	isAttachmentError(error) {
		return isAttachmentError(error);
	}
	/**
	* Locate the provider-owned normalized object in the harness host filesystem.
	* @param ref - durable normalized attachment reference.
	* @returns an absolute host path, or undefined when this backend is not host-file-backed.
	* @throws an AttachmentError when the durable reference is invalid.
	*/
	imageHostPath(ref) {}
	/**
	* Durably commit one file byte-for-byte before its owning session event is
	* appended. Files carry no admission limits: any byte content and length is
	* accepted, and the stored object is the exact submitted bytes. Backends
	* without verbatim file storage keep this default rejection.
	* @param input - exact bytes and optional display name.
	* @returns the durable content-addressed file reference.
	*/
	saveFile(input) {
		return Promise.reject(new AttachmentError("The mounted attachment provider cannot store verbatim files.", "ATTACHMENT_FILES_UNSUPPORTED"));
	}
	/**
	* Durably commit one file byte-for-byte from bounded chunks. Providers must
	* apply backpressure and must not collect the complete file in memory.
	* Backends without streamed verbatim storage keep this default rejection.
	* @param input - ordered exact bytes, optional cancellation, and display name.
	* @returns the durable content-addressed file reference.
	*/
	saveFileStream(input) {
		return Promise.reject(new AttachmentError("The mounted attachment provider cannot stream verbatim files.", "ATTACHMENT_FILES_UNSUPPORTED"));
	}
	/**
	* Read and verify one verbatim stored file as bounded chunks. Providers must
	* not collect the complete file in memory. Backends without verbatim file
	* reads keep this default rejection.
	* @param ref - durable file reference from the session log.
	* @param signal - optional cancellation for backend reads and verification work.
	* @returns exact file bytes in order; integrity failures reject the iteration.
	*/
	async *readFileStream(ref, signal) {
		signal?.throwIfAborted();
		await Promise.reject(new AttachmentError("The mounted attachment provider cannot read verbatim files.", "ATTACHMENT_FILES_UNSUPPORTED"));
	}
	/**
	* Locate the verbatim stored file object in the harness host filesystem.
	* @param ref - durable file reference.
	* @returns an absolute host path, or undefined when this backend is not host-file-backed.
	* @throws an AttachmentError when the durable reference is invalid.
	*/
	fileHostPath(ref) {}
	/**
	* Generate or read one deterministic model-request version from the stored normalized image.
	* @param ref - durable provider-independent normalized attachment reference.
	* @param target - route-chosen maximum dimensions, hard byte limit, and preferred byte target.
	* @param signal - optional cancellation.
	* @returns request bytes within the hard limit, actual encoded dimensions, and a cache/upload identity covering every transform input.
	*/
	readImageRequest(ref, target, signal) {
		signal?.throwIfAborted();
		return Promise.reject(new AttachmentError("The mounted attachment provider cannot derive model-request images.", "ATTACHMENT_PROJECTION_UNSUPPORTED"));
	}
};
//#endregion
export { AttachmentError, AttachmentId, AttachmentStore, AttachmentStore as default, ImageVariantId, admitEncodedFile, admitEncodedImages, isAttachmentError, isImageAdmissionError, longEdgeDimensions, requestImageDimensions };

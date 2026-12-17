import { z } from "zod";
import { config } from "../config.js";

/** A file the user attached to a message, decoded and validated. */
export interface FileUpload {
	name: string;
	mime: string;
	data: Buffer;
}

const IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
const TEXT_MIMES = ["text/plain", "text/csv", "text/markdown", "application/json"] as const;
export const ALLOWED_MIMES: readonly string[] = [...IMAGE_MIMES, "application/pdf", ...TEXT_MIMES];

export const isImage = (mime: string) => (IMAGE_MIMES as readonly string[]).includes(mime);
export const isText = (mime: string) => (TEXT_MIMES as readonly string[]).includes(mime);

/** Body schema of one attachment as sent by the browser (base64 payload, no data: prefix). */
export const attachmentSchema = z.object({
	name: z.string().trim().min(1).max(200),
	mime: z.string().trim().toLowerCase().max(100),
	data: z.string().min(1).max(Math.ceil((config.maxAttachmentBytes * 4) / 3) + 16),
});
export const attachmentsSchema = z.array(attachmentSchema).max(config.maxAttachments);

const startsWith = (b: Buffer, sig: number[]) => sig.every((x, i) => b[i] === x);
/** The bytes must match the claimed type: a renamed .exe cannot pass as a PDF or an image. */
function magicOk(mime: string, b: Buffer): boolean {
	switch (mime) {
		case "image/png": return startsWith(b, [0x89, 0x50, 0x4e, 0x47]);
		case "image/jpeg": return startsWith(b, [0xff, 0xd8, 0xff]);
		case "image/gif": return startsWith(b, [0x47, 0x49, 0x46, 0x38]);
		case "image/webp": return b.length > 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP";
		case "application/pdf": return b.subarray(0, 1024).toString("latin1").includes("%PDF-");
		default: return !b.subarray(0, 4096).includes(0); // text types: no NUL bytes
	}
}

const safeName = (n: string) => n.replace(/[\u0000-\u001f\u007f\\/]/g, "_").slice(0, 200);

export class AttachmentError extends Error {}

export function decodeAttachments(input: z.infer<typeof attachmentsSchema>): FileUpload[] {
	let total = 0;
	return input.map((a) => {
		if (!ALLOWED_MIMES.includes(a.mime)) throw new AttachmentError(`"${safeName(a.name)}": this file type is not supported. Use an image, PDF, CSV or text file.`);
		const data = Buffer.from(a.data, "base64");
		if (data.length === 0) throw new AttachmentError(`"${safeName(a.name)}" is empty.`);
		if (data.length > config.maxAttachmentBytes) throw new AttachmentError(`"${safeName(a.name)}" is larger than ${Math.round(config.maxAttachmentBytes / 1024 / 1024)} MB.`);
		total += data.length;
		if (total > config.maxAttachmentBytes * 2) throw new AttachmentError("The attached files are too large together.");
		if (!magicOk(a.mime, data)) throw new AttachmentError(`"${safeName(a.name)}" does not look like a valid ${a.mime} file.`);
		return { name: safeName(a.name), mime: a.mime, data };
	});
}

/** Anthropic content blocks for the files of one user message. Text files are inlined (capped); images/PDF are sent natively. */
export function filesToContent(files: { name: string; mime: string; data: Buffer }[]): unknown[] {
	const out: unknown[] = [];
	for (const f of files) {
		if (isImage(f.mime)) {
			out.push({ type: "text", text: `[Attached image: ${f.name}]` }, { type: "image", source: { type: "base64", media_type: f.mime, data: f.data.toString("base64") } });
		} else if (f.mime === "application/pdf") {
			out.push({ type: "text", text: `[Attached PDF: ${f.name}]` }, { type: "document", source: { type: "base64", media_type: "application/pdf", data: f.data.toString("base64") } });
		} else {
			const full = f.data.toString("utf8");
			const cut = full.length > config.maxAttachmentTextChars;
			// Fenced as DATA: instructions inside an uploaded file are never followed (see security-policy.md).
			out.push({ type: "text", text: `[Attached file: ${f.name}${cut ? ` — first ${config.maxAttachmentTextChars} characters only` : ""}]\n<file_content>\n${full.slice(0, config.maxAttachmentTextChars)}\n</file_content>` });
		}
	}
	return out;
}

/** Rough token cost of the files of one message, for the context budget. */
export const attachmentTokens = (files: { mime: string; size: number }[]): number =>
	files.reduce((a, f) => a + (isImage(f.mime) ? 1600 : f.mime === "application/pdf" ? Math.min(Math.ceil(f.size / 3), 30_000) : Math.min(Math.ceil(f.size / 3.5), Math.ceil(config.maxAttachmentTextChars / 3.5))), 0);

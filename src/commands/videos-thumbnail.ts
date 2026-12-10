import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { request } from "../api";
import type { Credential } from "../auth";
import { type CliError, error } from "../errors";
import { hint, output, table } from "../output";
import type { Command, Context, Flags } from "../spec";

const HELP = "boldvideo videos thumbnail --help";
const MAX_BYTES = 10_000_000;
const EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp"]);

function usage(message: string): never {
	throw error("usage_error", message, HELP, 2);
}

/** Seconds from `83`, `83.5`, `1:23` or `1:02:03`. */
export function seconds(value: string): number {
	const parts = value.trim().split(":");
	if (
		parts.length > 3 ||
		parts.some((part) => !/^\d+(\.\d+)?$/.test(part)) ||
		parts.slice(0, -1).some((part) => part.includes(".")) ||
		parts.slice(1).some((part) => Number(part) >= 60)
	)
		usage("--at must be seconds (83.5) or a time like 1:23 or 1:02:03.");
	const total = parts.reduce((sum, part) => sum * 60 + Number(part), 0);
	if (!Number.isFinite(total)) usage("--at is too large for a video time.");
	return total;
}

/** The image format from its first bytes, as the API checks it. */
function format(bytes: Uint8Array): string | undefined {
	const starts = (...values: number[]) =>
		values.every((value, index) => bytes[index] === value);
	if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
	if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))
		return "image/png";
	const text = (from: number, to: number) =>
		String.fromCharCode(...bytes.subarray(from, to));
	if (text(0, 4) === "RIFF" && text(8, 12) === "WEBP") return "image/webp";
	return undefined;
}

/** Reads and checks an image the way the API will, before any upload. */
function image(path: string): { bytes: Uint8Array<ArrayBuffer>; type: string } {
	let size: number;
	try {
		size = statSync(path).size;
	} catch {
		throw error("file_error", `Could not read ${path}.`, HELP);
	}
	// Checked before reading, so an oversized file is never loaded.
	if (size > MAX_BYTES)
		throw error(
			"invalid_image",
			`${path} is larger than 10 MB; export a smaller JPEG, PNG or WebP.`,
			HELP,
			2,
		);
	let bytes: Uint8Array<ArrayBuffer>;
	try {
		bytes = new Uint8Array(readFileSync(path));
	} catch {
		throw error("file_error", `Could not read ${path}.`, HELP);
	}
	const type = format(bytes);
	if (!type)
		throw error(
			"invalid_image",
			`${path} is not a JPEG, PNG or WebP image; export it as one of those.`,
			HELP,
			2,
		);
	return { bytes, type };
}

type Change =
	| { kind: "image"; path: string }
	| { kind: "frame"; at: number }
	| { kind: "auto" };

interface Job {
	id: string;
	change: Change;
}

/** Turns arguments and flags into one change per video, or a usage error. */
function jobs(args: string[], flags: Flags): Job[] {
	const dir = flags.dir === undefined ? undefined : String(flags.dir);
	const at = flags.at === undefined ? undefined : String(flags.at);
	const auto = flags.auto === true;
	const [id, file, ...extra] = args;
	const modes = [file !== undefined, at !== undefined, auto, dir !== undefined];
	if (modes.filter(Boolean).length !== 1)
		usage("Give exactly one of an image file, --at, --auto or --dir.");
	if (extra.length) usage("Give one video ID and one image file.");

	if (dir !== undefined) {
		if (id !== undefined)
			usage("--dir matches images to videos by file name; drop the video ID.");
		let names: string[];
		try {
			names = readdirSync(dir).filter(
				(name) =>
					EXTENSIONS.has(extname(name).toLowerCase()) &&
					statSync(join(dir, name)).isFile(),
			);
		} catch {
			throw error("file_error", `Could not read the folder ${dir}.`, HELP);
		}
		if (!names.length) usage(`${dir} has no .jpg, .jpeg, .png or .webp files.`);
		return names.sort().map((name) => ({
			id: basename(name, extname(name)),
			change: { kind: "image", path: join(dir, name) },
		}));
	}

	if (id === undefined) usage("Give the video's UUID, hashid or slug.");
	if (file !== undefined)
		return [{ id, change: { kind: "image", path: file } }];
	if (at !== undefined)
		return [{ id, change: { kind: "frame", at: seconds(at) } }];
	return [{ id, change: { kind: "auto" } }];
}

type Result =
	| {
			id: string;
			file?: string;
			ok: true;
			dry_run?: true;
			video: Record<string, unknown>;
	  }
	| {
			id: string;
			file?: string;
			ok: false;
			error: Omit<CliError, "exitCode">;
			/** The original error, rethrown as is when only one video was asked for. */
			cause: CliError;
	  };

function record(body: unknown): Record<string, unknown> {
	const data = (body as { data?: unknown } | null)?.data;
	if (!data || typeof data !== "object" || Array.isArray(data))
		throw error(
			"api_error",
			"The Bold API returned an invalid video record.",
			"boldvideo videos list",
		);
	return data as Record<string, unknown>;
}

function failure(
	id: string,
	file: string | undefined,
	thrown: unknown,
): Result {
	const cause =
		thrown && typeof thrown === "object" && "exitCode" in thrown
			? (thrown as CliError)
			: error("internal_error", "An unexpected error occurred.", HELP);
	const { exitCode: _, ...details } = cause;
	details.message = details.message.replace(/[\r\n]+/g, " ");
	return { id, file, ok: false, error: details, cause };
}

async function apply(job: Job, key: string, dryRun: boolean): Promise<Result> {
	const path = `/admin/videos/${encodeURIComponent(job.id)}`;
	const file = job.change.kind === "image" ? job.change.path : undefined;
	try {
		// Check the image before touching the API, so a bad file never uploads.
		const upload = job.change.kind === "image" ? image(job.change.path) : null;
		if (dryRun) {
			// TODO(bold-js): use the SDK when it covers admin video records.
			const video = record(await request("GET", path, { key }));
			return { id: job.id, file, ok: true, dry_run: true, video };
		}
		let body: unknown;
		if (upload) {
			body = new FormData();
			(body as FormData).set(
				"file",
				new Blob([upload.bytes], { type: upload.type }),
				basename(file as string),
			);
		} else if (job.change.kind === "frame") body = { time: job.change.at };
		// TODO(bold-js): use the SDK when it covers admin thumbnails.
		const video = record(
			await request(
				job.change.kind === "auto" ? "DELETE" : "PUT",
				`${path}/thumbnail`,
				{ key, body },
			),
		);
		return { id: job.id, file, ok: true, video };
	} catch (thrown) {
		return failure(job.id, file, thrown);
	}
}

function describe(change: Change): string {
	if (change.kind === "image") return change.path;
	if (change.kind === "frame") return `the frame at ${change.at}s`;
	return "the automatic thumbnail";
}

async function run(ctx: Context, args: string[], flags: Flags): Promise<void> {
	const list = jobs(args, flags);
	const { key } = ctx.credential as Credential;
	const dryRun = flags["dry-run"] === true;
	const results: Result[] = [];
	for (const job of list) {
		const result = await apply(job, key, dryRun);
		if (dryRun && result.ok)
			hint(`Would set ${result.id} to ${describe(job.change)}`);
		results.push(result);
	}
	// One video named on the command line: a failure is the command's error,
	// with nothing on stdout. --dir always reports every result, even one.
	const [only] = results;
	if (flags.dir === undefined && only && !only.ok) throw only.cause;
	output(
		results.map(
			({ cause: _, ...result }: Result & { cause?: unknown }) => result,
		),
		table(
			results.map((result) => ({
				id: result.id,
				title: result.ok ? result.video.title : "",
				thumbnail: result.ok
					? dryRun
						? (result.file ?? "")
						: (result.video.thumbnail ?? "")
					: "",
				result: result.ok ? (dryRun ? "would set" : "ok") : result.error.code,
			})),
		),
		ctx.json,
	);
	const failed = results.filter((result) => !result.ok);
	if (failed.length)
		throw error(
			"bulk_failed",
			`${failed.length} of ${results.length} thumbnails failed; fix or rename those files and run the command again.`,
			HELP,
		);
}

export const videoThumbnail: Command = {
	name: "thumbnail",
	auth: "admin",
	write: true,
	summary: "Set a video's thumbnail from an image, a frame or automatic.",
	description:
		"Give a video and an image (JPEG, PNG or WebP, at most 10 MB), --at for a frame of the video, or --auto to go back to the automatic thumbnail. --dir sets many at once: each image's file name, without the extension, is a video slug, UUID or hashid. --dir continues past failures and exits 1 if any failed; stdout still has every result. --dry-run checks the images and finds the videos without changing anything.",
	args: [
		{
			name: "id",
			description: "Video UUID, hashid or slug; omit with --dir.",
			required: false,
		},
		{
			name: "image",
			description: "JPEG, PNG or WebP file to use as the thumbnail.",
			required: false,
			complete: "file",
		},
	],
	flags: [
		{
			name: "at",
			type: "string",
			description:
				"Use the frame at this time: seconds (83.5) or 1:23 or 1:02:03.",
		},
		{
			name: "auto",
			type: "boolean",
			default: false,
			description: "Go back to the automatic thumbnail.",
		},
		{
			name: "dir",
			type: "string",
			complete: "file",
			description:
				"Folder of images named after their videos, such as paid-workshops.png.",
		},
	],
	examples: [
		{
			cmd: "boldvideo videos thumbnail paid-workshops ./thumbnails/paid-workshops.png",
			note: "Use a designed image as one video's thumbnail.",
		},
		{
			cmd: "boldvideo videos thumbnail --dir ./thumbnails --dry-run",
			note: "Check a folder of images named after video slugs before setting them.",
		},
	],
	seeAlso: ["boldvideo videos get --help", "boldvideo videos update --help"],
	run,
};

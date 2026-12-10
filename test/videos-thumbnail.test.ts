import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { seconds } from "../src/commands/videos-thumbnail";
import me from "./fixtures/me.json";
import video from "./fixtures/video-write.json";
import { run as execute, type RunOptions } from "./run";

const temporary = mkdtempSync(join(tmpdir(), "boldvideo-thumbnail-"));
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
const WEBP = new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 ");

interface Call {
	method: string;
	path: string;
	json?: unknown;
	file?: { name: string; type: string; bytes: number[] };
}
const calls: Call[] = [];

const server = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	async fetch(request) {
		const path = new URL(request.url).pathname.replace("/api/v1", "");
		const call: Call = { method: request.method, path };
		const type = request.headers.get("content-type") ?? "";
		if (type.startsWith("multipart/form-data")) {
			const file = (await request.formData()).get("file") as File;
			call.file = {
				name: file.name,
				type: file.type,
				bytes: [...new Uint8Array(await file.arrayBuffer())],
			};
		} else if (type.startsWith("application/json"))
			call.json = await request.json();
		calls.push(call);
		if (path === "/me")
			return Response.json({
				data: {
					...me.data,
					key: {
						...me.data.key,
						kind:
							request.headers.get("authorization") ===
							"Bearer bold_test_tenant_2363"
								? "tenant"
								: "admin",
					},
				},
			});
		const id = decodeURIComponent(path.split("/")[3] as string);
		if (id === "missing-talk")
			return Response.json(
				{ error: "video_not_found" },
				{ status: 404, headers: { "x-request-id": "req_thumb_404" } },
			);
		const custom = request.method === "PUT";
		return Response.json({
			data: {
				...video,
				slug: id,
				title: `Talk ${id}`,
				thumbnail: custom
					? `https://uploads.eu1.boldvideo.io/uploads/bt_test/thumbnails/${id}.png`
					: `https://image.mux.com/${id}/thumbnail.png`,
				custom_thumbnail: custom,
			},
		});
	},
});

beforeEach(() => {
	calls.length = 0;
});
afterAll(() => {
	server.stop(true);
	rmSync(temporary, { recursive: true, force: true });
});

function run(args: string[], options: RunOptions = {}) {
	return execute(
		["node", resolve("dist/boldvideo.js"), "videos", "thumbnail", ...args],
		{
			...options,
			env: {
				BOLDVIDEO_API_KEY: "bold_test_admin_2363",
				BOLDVIDEO_API_URL: `http://127.0.0.1:${server.port}/api/v1`,
				XDG_CONFIG_HOME: temporary,
				APPDATA: temporary,
				...options.env,
			},
		},
	);
}

function file(name: string, bytes: Uint8Array | string): string {
	const path = join(temporary, name);
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, bytes);
	return path;
}

const thumbnailCalls = () => calls.filter((call) => call.path !== "/me");

test("uploads an image as multipart with its real type and returns the video", async () => {
	const path = file("paid-workshops.png", PNG);
	const result = await run(["paid-workshops", path]);
	expect(result.stderr).toBe("");
	expect(result.status).toBe(0);
	expect(thumbnailCalls()).toEqual([
		{
			method: "PUT",
			path: "/admin/videos/paid-workshops/thumbnail",
			file: { name: "paid-workshops.png", type: "image/png", bytes: [...PNG] },
		},
	]);
	const [entry] = JSON.parse(result.stdout);
	expect(entry).toMatchObject({
		id: "paid-workshops",
		file: path,
		ok: true,
		video: { custom_thumbnail: true },
	});
	expect(entry).not.toHaveProperty("cause");
});

test("--at sends the frame time in seconds, from seconds or h:mm:ss", async () => {
	for (const [at, time] of [
		["83.5", 83.5],
		["1:23", 83],
		["1:02:03", 3723],
		["0", 0],
	] as const) {
		calls.length = 0;
		const result = await run(["paid-workshops", "--at", at]);
		expect(result.status).toBe(0);
		expect(thumbnailCalls()).toEqual([
			{
				method: "PUT",
				path: "/admin/videos/paid-workshops/thumbnail",
				json: { time },
			},
		]);
	}
	for (const bad of [
		"1:60",
		"-3",
		"1.5:20",
		"soon",
		"1:2:3:4",
		"",
		"9".repeat(400), // Infinity as a number
	])
		expect(() => seconds(bad)).toThrow();
});

test("--auto goes back to the automatic thumbnail", async () => {
	const result = await run(["paid-workshops", "--auto"]);
	expect(result.status).toBe(0);
	expect(thumbnailCalls()).toEqual([
		{ method: "DELETE", path: "/admin/videos/paid-workshops/thumbnail" },
	]);
	expect(JSON.parse(result.stdout)[0].video.custom_thumbnail).toBe(false);
});

test("--dir matches images to videos by name, reports a missing video and a bad file, and continues", async () => {
	const dir = join(temporary, "thumbnails");
	file("thumbnails/nerves-2-0.jpg", JPEG);
	file("thumbnails/texting-lora.webp", WEBP);
	file("thumbnails/missing-talk.png", PNG);
	file("thumbnails/broken.png", "not an image");
	file("thumbnails/notes.txt", "ignored");
	file("thumbnails/.DS_Store", "ignored");

	const result = await run(["--dir", dir]);
	expect(result.status).toBe(1);
	expect(JSON.parse(result.stderr)).toMatchObject({ code: "bulk_failed" });
	const results = JSON.parse(result.stdout);
	expect(
		results.map(
			(entry: { id: string; ok: boolean; error?: { code: string } }) => [
				entry.id,
				entry.ok ? "ok" : entry.error?.code,
			],
		),
	).toEqual([
		["broken", "invalid_image"],
		["missing-talk", "not_found"],
		["nerves-2-0", "ok"],
		["texting-lora", "ok"],
	]);
	expect(results[1].error.request_id).toBe("req_thumb_404");
	// The broken file never reached the API.
	expect(thumbnailCalls().map((call) => [call.path, call.file?.type])).toEqual([
		["/admin/videos/missing-talk/thumbnail", "image/png"],
		["/admin/videos/nerves-2-0/thumbnail", "image/jpeg"],
		["/admin/videos/texting-lora/thumbnail", "image/webp"],
	]);
});

test("--dry-run checks images and finds videos without writing", async () => {
	const dir = join(temporary, "dry");
	file("dry/paid-workshops.png", PNG);
	file("dry/missing-talk.jpg", JPEG);
	const result = await run(["--dir", dir, "--dry-run"]);
	expect(result.status).toBe(1);
	expect(thumbnailCalls().map((call) => call.method)).toEqual(["GET", "GET"]);
	const results = JSON.parse(result.stdout);
	expect(results[1]).toMatchObject({
		id: "paid-workshops",
		ok: true,
		dry_run: true,
	});
	expect(results[0]).toMatchObject({ id: "missing-talk", ok: false });
});

test("a single failure is the command's error, with nothing on stdout", async () => {
	const big = file("big.jpg", new Uint8Array(10_000_001).fill(0xff, 0, 3));
	const svg = file("vector.png", '<svg xmlns="http://www.w3.org/2000/svg"/>');
	for (const [args, code, status] of [
		[["paid-workshops", big], "invalid_image", 2],
		[["paid-workshops", svg], "invalid_image", 2],
		[["paid-workshops", join(temporary, "nope.png")], "file_error", 1],
		[["missing-talk", "--auto"], "not_found", 4],
	] as const) {
		const result = await run([...args]);
		expect(result.status).toBe(status);
		expect(result.stdout).toBe("");
		expect(JSON.parse(result.stderr).code).toBe(code);
	}
	expect(thumbnailCalls().map((call) => call.method)).toEqual(["DELETE"]);
});

test("exactly one source is required, and --dir takes no video ID", async () => {
	const path = file("one.png", PNG);
	for (const args of [
		["paid-workshops"],
		["paid-workshops", path, "--auto"],
		["paid-workshops", "--at", "3", "--auto"],
		["paid-workshops", "--dir", temporary],
		["--auto"],
		["paid-workshops", path, "extra"],
	]) {
		const result = await run(args);
		expect(result.status).toBe(2);
		expect(JSON.parse(result.stderr).code).toBe("usage_error");
	}
	expect(thumbnailCalls()).toEqual([]);
});

test("a tenant key is refused before anything is read or sent", async () => {
	const result = await run(["paid-workshops", "--auto"], {
		env: { BOLDVIDEO_API_KEY: "bold_test_tenant_2363" },
	});
	expect(result.status).toBe(3);
	expect(thumbnailCalls()).toEqual([]);
});

test("--dir reports a single failing file as a result, not as the command's error", async () => {
	const dir = join(temporary, "lonely");
	file("lonely/missing-talk.png", PNG);
	const result = await run(["--dir", dir]);
	expect(result.status).toBe(1);
	expect(JSON.parse(result.stderr).code).toBe("bulk_failed");
	expect(JSON.parse(result.stdout)).toEqual([
		expect.objectContaining({ id: "missing-talk", ok: false }),
	]);
});

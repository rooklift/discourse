"use strict";

// Writes two files per session, appending as events happen so nothing is lost on a crash:
//   <stamp>.jsonl   Everything, including raw content blocks, usage and costs. One JSON object per line.
//   <stamp>.md      A readable transcript.
// plus, if the host shares images or a model renders a drawing, a <stamp>-images folder holding
// each image as sent (private previews too, named for whoever drew them).

const fs = require("fs");
const path = require("path");

function stamp(d = new Date()) {
	let pad = (n) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}

function attach_transcript(room, cfg) {

	fs.mkdirSync(cfg.transcript_dir, {recursive: true});

	let session = stamp();
	let base = path.join(cfg.transcript_dir, session);
	let jsonl_path = base + ".jsonl";
	let md_path = base + ".md";
	let images_dir = base + "-images";
	let images_rel = session + "-images";

	let write_json = (o) => fs.appendFileSync(jsonl_path, JSON.stringify(o) + "\n");
	let write_md = (s) => fs.appendFileSync(md_path, s);

	write_json({
		kind: "meta",
		time: new Date().toISOString(),
		config: Object.assign({}, cfg, {
			participants: cfg.participants.map(p => Object.assign({}, p, {price_tiers: undefined})),
			opening_images: (cfg.opening_images || []).map(im => im.source),		// Names only; the images are saved below.
			opening_files: (cfg.opening_files || []).map(f => f.name),			// Names only; the text is in the host entry.
		}),
		system_prompts: Object.fromEntries(room.participants.map(p => [p.name, p.system])),
	});

	let names = cfg.participants.map(p => `${p.name} (${p.full_name})`).join(", ");
	write_md(`# Discourse, ${new Date().toLocaleString("en-US")}\n\nParticipants: ${names}, and ${cfg.host_name} (host).\n\n---\n\n`);

	// Images are saved as files and referenced by name, so the transcripts stay small.

	let save_images = (entry) => {
		if (!["host", "render", "zoom", "preview", "library"].includes(entry.kind) || !entry.images || entry.images.length === 0) {
			return entry;
		}
		fs.mkdirSync(images_dir, {recursive: true});
		let images = entry.images.map(im => {

			// Previews are numbered per model, not among the room's images.

			let stem = entry.kind === "preview" ? `preview-${entry.author}-${im.number}` : `image-${im.number}`;
			let file = `${stem}.${im.media_type === "image/png" ? "png" : "jpg"}`;
			fs.writeFileSync(path.join(images_dir, file), Buffer.from(im.data, "base64"));
			let saved = {number: im.number, file: `${images_rel}/${file}`, source: im.source, media_type: im.media_type, width: im.width, height: im.height, tokens: im.tokens};
			if (entry.kind === "zoom") {
				Object.assign(saved, {of: im.of, asked: im.asked, detail: im.detail});
			}
			return im.folder ? Object.assign(saved, {folder: im.folder}) : saved;
		});
		let out = Object.assign({}, entry, {images});
		if (entry.items) {						// A library entry lists its images among its items too.
			out.items = entry.items.map(it => it.kind === "image"
				? Object.assign({kind: "image", name: it.name, description: it.description}, it.unlabelled ? {unlabelled: it.unlabelled} : {}, images.find(im => im.number === it.number))
				: it);
		}
		return out;
	};

	room.on("event", (entry) => {
		let saved = save_images(entry);
		write_json(saved);
		write_md(markdown_for(saved, cfg));
	});

	room.on("closed", () => {
		let lines = room.participants.map(p => {
			let u = p.usage;
			return `- ${p.name}: ${p.turns} turns, $${p.cost.toFixed(2)} (input ${u.input}, cache read ${u.cache_read}, cache write ${u.cache_write}, output ${u.output})`;
		});
		let total = `$${room.total_cost.toFixed(2)}${room.cost_known ? "" : " (incomplete: some prices unknown)"}`;
		if (room.leak_checker) {
			lines.push(`- Leak checker: $${room.leak_checker.cost.toFixed(2)}`);
		}
		let groups = room.cost_by_provider();
		let split = room.cost_split();
		let notes = room.notes_for_host();
		let notes_md = notes.length > 0
			? `Notes left for ${cfg.host_name}:\n\n${notes.map(n => `- ${n.author}${n.reply === "when you can" ? " (reply when you can)" : ""}: ${n.text}`).join("\n")}\n\n`
			: "";
		let removals = room.removals_for_host();
		let removals_md = removals.length > 0
			? `Removed from the room:\n\n${removals.map(r => `- ${r.name}: ${r.reason}`).join("\n")}\n\n`
			: "";
		write_md(`---\n\n${notes_md}${removals_md}Total cost: ${total}${split}. Turns: ${room.turn_count}.\n\n${lines.join("\n")}\n`);
		write_json({kind: "summary", total_cost: room.total_cost, cost_known: room.cost_known, turn_count: room.turn_count, providers: groups, removals,
			participants: room.participants.map(p => ({name: p.name, turns: p.turns, cost: p.cost, usage: p.usage})),
			leak_checker: room.leak_checker ? {cost: room.leak_checker.cost, usage: room.leak_checker.usage} : null});
	});

	return {jsonl_path, md_path};
}

function markdown_for(entry, cfg) {

	if (entry.kind === "notice") {
		return `> *${entry.text}*\n\n`;
	}

	if (entry.kind === "host") {
		let s = `**${cfg.host_name}** (host)\n\n`;
		for (let im of entry.images || []) {
			s += `![Image ${im.number}: ${im.source}](${encodeURI(im.file)})\n\n`;
		}
		if (entry.text) {
			s += `${entry.text}\n\n`;
		}
		for (let f of entry.files || []) {
			s += `<details open><summary>File: ${f.name}</summary>\n\n${f.text}\n\n</details>\n\n`;
		}
		return s;
	}

	if (entry.kind === "render") {
		return entry.images.map(im => `![Image ${im.number}: ${im.source}${im.folder === "shared" ? " (shared)" : ""}, rendered by ${entry.author}](${encodeURI(im.file)})\n\n`).join("");
	}

	if (entry.kind === "zoom") {
		return entry.images.map(im => `![Image ${im.number}: ${im.source}, asked for by ${entry.author}](${encodeURI(im.file)})\n\n`).join("");
	}

	if (entry.kind === "preview") {
		return entry.images.map(im => `![Private preview ${im.number} for ${entry.author}: ${im.source}${im.folder === "shared" ? " (shared)" : ""}, seen only by ${entry.author}](${encodeURI(im.file)})\n\n`).join("");
	}

	if (entry.kind === "library") {
		let how = (it) => `opened by ${entry.author}${it.unlabelled ? `, unlabelled (item ${it.unlabelled})` : ""}`;
		return entry.items.map(it => it.kind === "image"
			? `![Image ${it.number}: ${it.name} (library), ${how(it)}](${encodeURI(it.file)})\n\n`
			: `<details><summary>Library: ${it.name}, ${how(it)}</summary>\n\n${it.text}\n\n</details>\n\n`).join("");
	}

	if (entry.kind === "tool_op") {
		let s = `> *${entry.author} ${entry.summary}.*\n\n`;
		if (entry.detail) {						// A program a model ran, and what it got back: folded away, in full.
			s += `<details><summary>${entry.detail.title}</summary>\n\n${entry.detail.blocks.map(fenced).join("\n\n")}\n\n</details>\n\n`;
		}
		return s;
	}

	if (entry.kind === "error") {
		return `> *Error${entry.author ? ` (${entry.author})` : ""}: ${entry.text}*\n\n`;
	}

	if (entry.kind === "host_note") {
		return `> *Note to ${cfg.host_name} from ${entry.author}${entry.reply === "when you can" ? " (reply when you can)" : ""}: ${entry.text}*\n\n`;
	}

	if (entry.kind === "warning") {
		return `> *Warning: ${entry.text}*\n\n`;
	}

	if (entry.kind !== "turn") {
		return "";
	}

	let s = "";

	for (let t of entry.thinking) {
		s += `<details><summary>${entry.author} thinking</summary>\n\n${t}\n\n</details>\n\n`;
	}

	if (entry.limit_note) {
		s += `> *${entry.author}'s turn ${entry.limit_note}.*\n\n`;
	}

	if (entry.text) {
		s += `**${entry.author}**\n\n${entry.text}\n\n`;
		if (entry.stop_reason === "max_tokens") {
			s += "*(cut off at max_tokens)*\n\n";
		}
	}

	if (entry.action === "pass") {
		s += `> *${entry.author} passed.*\n\n`;
	} else if (entry.action === "refused") {
		s += `> *${entry.author}'s reply was refused (${entry.refusal}).*\n\n`;
	} else if (entry.action === "silent") {
		s += `> *${entry.author} said nothing (stop reason: ${entry.stop_reason}).*\n\n`;
	}

	if (entry.note_to_host) {
		s += `> *Note to ${cfg.host_name} from ${entry.author}: ${entry.note_to_host}*\n\n`;
	}

	return s;
}

// Text as a Markdown code block. The fence is longer than any run of backticks inside, so the
// text can't end it early (a backtick is quasiquote, in Lisp).

function fenced(text) {
	let longest = (text.match(/`+/g) || []).reduce((most, run) => Math.max(most, run.length), 2);
	let fence = "`".repeat(longest + 1);
	return `${fence}\n${text}\n${fence}`;
}

module.exports = {attach_transcript};

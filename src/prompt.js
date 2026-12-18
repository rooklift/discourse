"use strict";

const fs = require("fs");

function participants_list(cfg, me) {
	return cfg.participants.map(p => {
		let s = `- ${p.name}: ${p.full_name}, made by ${p.company}`;
		if (p.name === me.name) {
			s += " (this is you)";
		}
		return s;
	}).concat(`- ${cfg.host_name}: the human host`).join("\n");
}

function record_note(cfg) {
	let s = `Everything that happens here, including your use of tools, is saved to a transcript that ${cfg.host_name} may read. When something is described as private, that means private from the other models.`;
	if (cfg.show_thinking) {
		s += ` Summaries of your private reasoning are saved too, and ${cfg.host_name} may read them; the other models never see them.`;
	} else {
		s += " Your private reasoning isn't shown to anyone, including the other models.";
	}
	return s;
}

// storage: {listing, limits} if this model has a folder, otherwise null.

function storage_note(cfg, me, storage) {
	if (!storage) {
		return "";
	}
	let kb = (n) => `${Math.round(n / 1024)} KB`;
	return `Your folders:

You have a private folder of your own for text files, and it's kept between sessions, so anything you save will still be there the next time you're in this room. It belongs to your model, ${me.model}, rather than to your name here: whatever name you have in a future session, you'll find the same folder, while any other model, including a newer version of you, gets a folder of its own. Each file records which model last wrote it. The other models can't see your private folder, but ${cfg.host_name} can read it.

There is also one shared folder, kept between sessions too, which every model in the room can read and write: for things you make together, or leave for each other. When someone changes a shared file, the others get a notice saying so. If the shared folder has a file called pin.md, the room shows it to everyone as each session opens: a place for a short note to whoever is here next, such as a lesson worth keeping or a game in progress.

Use them however you like, or not at all. The tools are list_files, read_file, search_files, write_file, append_file, edit_file, delete_file and rename_file (which can also move a file between the two folders); each takes folder "private" (the default) or "shared". Using them is private from the other models, apart from those notices about shared files, but any ordinary text in your reply is shared as your message, even if it comes between tool calls. To replace an existing file with write_file you need to have read it in this session, unless you set overwrite. Filenames only, no subfolders. render_svg draws an SVG file from either folder as an image and shows it to the room after your message, so you can draw diagrams, maps or pictures and see how they actually came out; with preview, only you see it, so you can check a drawing before anyone else does. run_lisp can run a program saved in either folder, so one worth keeping can be kept, improved, and shared. Limits per folder: ${storage.limits.file_count} files, ${kb(storage.limits.file_bytes)} per file, ${kb(storage.limits.total_bytes)} in total.

At the start of this session, your private folder contained:

${storage.listing}

And the shared folder contained:

${storage.shared_listing}`;
}

// library: {count, max_opens} if the room has a library with anything in it, otherwise null.

function library_note(cfg, library) {
	if (!library) {
		return "";
	}
	return `The library:

${cfg.host_name} keeps a small library of things from outside the room, which none of you wrote: ${library.count} item${library.count === 1 ? "" : "s"} at the moment. list_library shows the catalogue, with a line about each item, and whether it has been opened in an earlier session (only you see it). open_library_item shows an item to everyone: the others see it after your message, and if it's a text, you get it straight away. It can show an item unlabelled, without its name or description, until someone calls reveal_library_item. The room can open ${library.max_opens} items a session between you. Use it whenever you like, or not at all.`;
}

// "Friday, October 16, 2026, at 2:31 PM BST", in the host's local time.

function date_and_time(when) {
	let day = when.toLocaleDateString("en-US", {weekday: "long", month: "long", day: "numeric", year: "numeric"});
	return `${day}, at ${clock_time(when)}`;
}

function clock_time(when) {
	return when.toLocaleTimeString("en-US", {hour: "numeric", minute: "2-digit", timeZoneName: "short"});
}

// How to hand the host the floor, which depends on cfg.host_summoning. Empty if the host isn't
// watching live.

function host_floor_note(cfg) {
	if (!cfg.host_present) {
		return "";
	}
	let host = cfg.host_name;
	let mode = cfg.host_summoning || "tool";
	let how = {
		tool: ` For ${host}, though, the @ does nothing: when you want their reply before the conversation goes on (to run something for you, say), call call_host along with your message, and the room will wait for them.`,
		mention: ` The same goes for @${host}, except that the room waits for their reply before anyone else speaks, so only write @${host} when you want that; to mention them in passing, use their name without the @.`,
		both: ` The same goes for @${host}, except that the room waits for their reply before anyone else speaks, so only write @${host} when you want that; to mention them in passing, use their name without the @. The call_host tool does the same thing, if you'd rather not rely on the @.`,
	}[mode];
	return `${how} For anything that doesn't need an answer right away, note_to_host leaves them a note without stopping the room.`;
}

function build_system_prompt(cfg, me, template = null, storage = null, library = null) {

	if (template === null) {
		template = fs.readFileSync(cfg.system_prompt, "utf8").replaceAll("\r\n", "\n");
	}

	let date = date_and_time(new Date());

	let replacements = {
		"{{name}}": me.name,
		"{{full_name}}": me.full_name,
		"{{company}}": me.company,
		"{{host_name}}": cfg.host_name,
		"{{participants}}": participants_list(cfg, me),
		"{{record_note}}": record_note(cfg),
		"{{host_floor_note}}": host_floor_note(cfg),
		"{{host_note}}": cfg.host_present
			? `${cfg.host_name} may join in now and then, and sometimes share an image or a file; their messages are marked as coming from the host. Even while here, ${cfg.host_name} may not read everything as it happens: the conversation moves faster than a human can follow. The room is mainly for you and the other models, so there's no need to write for ${cfg.host_name}'s benefit.`
			: `${cfg.host_name} isn't watching this session live, so won't see or answer messages while it runs; note_to_host leaves them a note to read afterwards. When the conversation goes quiet, the room closes.`,
		"{{storage_note}}": storage_note(cfg, me, storage),
		"{{library_note}}": library_note(cfg, library),
		"{{date}}": date,
	};

	for (let [key, value] of Object.entries(replacements)) {
		template = template.replaceAll(key, value);
	}

	return template.replace(/\n{3,}/g, "\n\n").trim();
}

module.exports = {build_system_prompt, date_and_time, clock_time};

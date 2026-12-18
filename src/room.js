"use strict";

// The room: who is present, whose turn it is, what each model sees, and when it all ends.
// Front ends (the CLI now, maybe Electron later) drive it through the host_* methods and
// listen for its events. Nothing in here knows about terminals or windows.
//
// Events emitted:
//   "event"      (entry)            Every entry appended to the log (see append()).
//   "turn_start" ({name})           A model has the floor and a request is in flight.
//   "text_delta" ({name, delta})    Streamed reply text, for front ends that want it live.
//   "state"      (state)            Something in room.state() changed.
//   "closed"     ({reason})         The room is closed; run() is about to return.

const EventEmitter = require("events");
const pricing = require("./pricing");
const leak_check = require("./leak_check");
const {PROVIDERS} = require("./config");
const {build_system_prompt, clock_time} = require("./prompt");
const {new_storage, make_file_tools, FILE_TOOL_NAMES, run_file_tool, error_message, LIMITS} = require("./storage");
const {UTILITY_TOOLS, UTILITY_TOOL_NAMES, make_lisp_tool, run_utility_tool, new_envelopes, describe_opened, envelope_status} = require("./utility_tools");
const {make_render_tool, render_svg, PREVIEW_LONG_EDGE} = require("./render");
const {make_zoom_tool, check_region, describe_region, zoom} = require("./zoom");
const {load_library, find_item, catalogue, opening_history, prepare_item, LIBRARY_TOOLS, LIBRARY_TOOL_NAMES} = require("./library");

const TOOLS = [
	{
		name: "pass",
		description: "Say nothing this time. Use this when you have nothing you want to add right now; the floor moves on to someone else. If you're passing, don't also write a message.",
		input_schema: {type: "object", properties: {}},
	},
	{
		name: "leave_room",
		description: "Leave the room for good. You don't need a reason. If you want to say goodbye, write it as ordinary text in the same reply, before calling this. After leaving you receive no more messages.",
		input_schema: {
			type: "object",
			properties: {
				note_to_host: {
					type: "string",
					description: "Optional. A note that only the host sees, not the other models.",
				},
			},
		},
	},
	{
		name: "sit_out",
		description: "Sit out for a while: stop taking turns until someone @mentions you, for example while a few others are deep in an exchange that doesn't need you. The others are told you're sitting out and that an @mention brings you back. When you're back, you'll see everything that happened meanwhile. You can write a message in the same reply.",
		input_schema: {type: "object", properties: {}},
	},
	{
		name: "note_to_host",
		description: "Leave the host a note, without stopping the room: for a question or comment that doesn't need an answer right now. Only the host sees it; the other models aren't told. The host may not read it straight away. You can still write a message to the room in the same reply.",
		strict: true,
		input_schema: {
			type: "object",
			properties: {
				note: {type: "string", description: "The note."},
				reply: {type: "string", enum: ["not needed", "when you can"], description: "Optional. Whether you'd like a reply. Default: not needed."},
			},
			required: ["note"],
			additionalProperties: false,
		},
	},
	{
		name: "room_status",
		description: "Check how much of the room's time and budget is left, and who's here. Only you see the answer. Useful before starting something long.",
		input_schema: {type: "object", properties: {}},
	},
];

// Offered only when the host is present and host_summoning is "tool" (the default) or "both". With
// "tool", an @mention of the host does nothing: models write it in passing, and the room used to
// stop for those.

const CALL_HOST_TOOL = {
	name: "call_host",
	description: "Hand the floor to the host and have the room wait for their reply: for when you want the host's answer before the conversation goes on, such as asking them to run something for you. Write your message to them as ordinary text in the same reply. Nobody else speaks until the host replies or lets the room carry on, so call this only when you're ready for them.",
	input_schema: {type: "object", properties: {}},
};

const ROOM_TOOL_NAMES = ["note_to_host", "room_status"];	// Run by the room itself; like file tools, the turn carries on.
const MAX_NOTE = 4000;

const CLOSING_PHRASES = {
	budget: "the budget is nearly spent",
	turns: "the turn limit has been reached",
	quiet: "the conversation has gone quiet",
	alone: "only one model is left",
	host: null,							// Filled in with the host's name.
	errors: "of repeated errors",
};

const MAX_CONSECUTIVE_ERRORS = 3;
const MAX_TOOL_STEPS = 10;					// API calls per turn, when a model uses its file tools.
const MAX_IMAGES = 20;						// Images the host can share per session; every request resends them all.
const MAX_RENDERS = 10;						// Drawings the models can render per session, between them; likewise resent.
const MAX_PREVIEWS = 5;						// Private previews of a drawing, per model per session; resent to that model only.
const MAX_ZOOMS = 10;						// Closer looks at an image per session, between the models; resent like any image.
const MAX_LIBRARY_OPENS = 10;				// Library items the models can open per session, between them; likewise resent.
const LEAK_CHECK_ATTEMPTS = 2;				// Tries at checking a turn's text, before the turn is rejected.
const PIN_FILE = "pin.md";					// A shared file by this name is shown to everyone when the room opens,
const MAX_PIN = 2000;						// up to this many characters.

// ------------------------------------------------------------------------------------------------

function new_room(cfg, backend, opts = {}) {

	let room = Object.create(room_prototype);
	room.emitter = new EventEmitter();

	// One folder every model can use, beside their private ones.

	let shared = cfg.storage_dir ? new_storage(cfg.storage_dir, "shared") : null;
	let file_tools = shared ? make_file_tools(true).concat([make_render_tool(true, MAX_RENDERS, MAX_PREVIEWS)]) : [];
	let zoom_tool = make_zoom_tool(MAX_ZOOMS);
	let utility_tools = shared ? UTILITY_TOOLS.map(t => t.name === "run_lisp" ? make_lisp_tool(true) : t) : UTILITY_TOOLS;	// With folders, run_lisp can run a file.

	// The host's library, if there's one with anything in it.

	let library = cfg.library_dir ? load_library(cfg.library_dir) : null;
	let library_tools = library && library.items.length > 0 ? LIBRARY_TOOLS : [];
	let library_info = library_tools.length > 0 ? {count: library.items.length, max_opens: MAX_LIBRARY_OPENS} : null;

	Object.assign(room, {
		cfg: cfg,
		backend: backend,
		leak_checker: cfg.participants.some(p => p.leak_test) && cfg.leak_checker ? {
			cfg: cfg.leak_checker, cost: 0, cost_known: true,
			usage: {input: 0, cache_read: 0, cache_write: 0, output: 0},
		} : null,
		shared_storage: shared,
		envelopes: new_envelopes(),				// Secrets the room keeps; this session only.
		library: library_tools.length > 0 ? library : null,
		library_problems: library ? library.problems : [],
		library_opened: new Map(),				// Lowercase item name -> who opened it, this session.
		library_history: library_tools.length > 0 && cfg.transcript_dir ? opening_history(cfg.transcript_dir) : null,	// Openings in earlier sessions.
		library_unlabelled: [],					// Items opened without their name: {number, name, description, kind, image, opener, posted, revealed}.
		image_origins: new Map(),				// Image number -> {origin, posted}: where it came from, for zoom_image.
		random: opts.random || Math.random,		// Injectable for tests.

		participants: cfg.participants.map(p => {
			let storage = cfg.storage_dir ? new_storage(cfg.storage_dir, p.model) : null;	// Named by model ID, not room name.
			let storage_info = storage ? {listing: storage.listing(), shared_listing: shared.listing(), limits: LIMITS} : null;
			return {
				name: p.name,
				cfg: p,
				storage: storage,					// Private folder, or null if storage is off.
				tools: TOOLS.concat(cfg.host_present && (cfg.host_summoning || "tool") !== "mention" ? [CALL_HOST_TOOL] : [], utility_tools, [zoom_tool], storage ? file_tools : [], library_tools),
				system: build_system_prompt(cfg, p, opts.template ?? null, storage_info, library_info),
				present: true,
				sitting_out: false,					// True after sit_out, until someone @mentions this model.
				last_spoke: -1,						// Value of message_count when this model last spoke.
				last_floor: -1,						// Value of floor_count when this model last had the floor (spoke, passed or failed).
				turns: 0,
				previews: [],						// Private previews drawn so far (the images), up to MAX_PREVIEWS.
				cost: 0,
				cost_known: true,
				usage: {input: 0, cache_read: 0, cache_write: 0, output: 0},
			};
		}),

		log: [],								// Everything that happened, in order. The single source of truth.

		floor_queue: [],						// Names who were @mentioned and are owed the floor, in order.
		passed: new Set(),						// Names who passed (or failed) since the last message.
		last_speaker: null,						// Name of whoever sent the last message, host included.
		message_count: 0,
		floor_count: 0,							// Turns taken, passes and failures included; drives the rotation.

		turn_count: 0,							// Completed model turns (not counting failed requests).
		total_cost: 0,
		cost_known: true,
		consecutive_errors: 0,

		pending_host: [],						// Host messages ({text, images}) waiting for the current turn to finish.
		image_count: 0,							// Images so far, the host's and rendered ones, for numbering.
		host_image_count: 0,					// The host's images so far, for MAX_IMAGES.
		render_count: 0,						// Drawings rendered so far, for MAX_RENDERS.
		zoom_count: 0,							// Closer looks so far, for MAX_ZOOMS.
		paused: false,
		quiet: false,
		awaiting_host: null,					// Name of the model that handed the floor to the host, if any.
		awaiting_start: false,					// True while the room waits for the host to speak first.
		in_flight: null,						// Name of the model whose request is running.
		turn_in_progress: null,					// {p, steps} of the running turn, for host_quit().
		abort_controller: null,
		close_request: null,					// {reason, farewell} once something has asked the room to close.
		closing: false,
		closed: false,
		waker: null,
	});

	return room;
}

const room_prototype = {

	on: function(name, fn) {
		this.emitter.on(name, fn);
		return this;
	},

	emit: function(name, payload) {
		this.emitter.emit(name, payload);
	},

	state: function() {
		return {
			paused: this.paused,
			quiet: this.quiet,
			awaiting_host: this.awaiting_host,
			awaiting_start: this.awaiting_start,
			in_flight: this.in_flight,
			closing: this.closing,
			closed: this.closed,
			turn_count: this.turn_count,
			total_cost: this.total_cost,
			cost_known: this.cost_known,
			present: this.present_models().map(p => p.name),
			sitting_out: this.present_models().filter(p => p.sitting_out).map(p => p.name),
		};
	},

	emit_state: function() {
		this.emit("state", this.state());
	},

	append: function(entry) {
		entry.seq = this.log.length;
		entry.time = new Date().toISOString();
		this.log.push(entry);
		this.mark_posted(entry);
		this.emit("event", entry);
		return entry;
	},

	// An image can be zoomed into, and an unlabelled library item revealed, only once the room has
	// actually been shown it: one from a turn that ended in a refusal never is.

	mark_posted: function(entry) {
		if (!["host", "render", "library", "zoom"].includes(entry.kind)) {
			return;
		}
		for (let im of entry.images || []) {
			let known = this.image_origins.get(im.number);
			if (known) {
				known.posted = true;
			}
		}
		for (let it of entry.items || []) {
			let u = it.unlabelled ? this.library_unlabelled.find(u => u.number === it.unlabelled) : null;
			if (u) {
				u.posted = true;
			}
		}
	},

	notice: function(text) {
		return this.append({kind: "notice", text});
	},

	// Something the host should know about how the session is running, such as a backend turning
	// off strict tool schemas. Logged (so the transcript has it) but never shown to the models.

	warn: function(text) {
		return this.append({kind: "warning", text: String(text)});
	},

	get_participant: function(name) {
		let lower = String(name).toLowerCase();
		return this.participants.find(p => p.name.toLowerCase() === lower) || null;
	},

	// Every note left for the host this session, from note_to_host and from leaving:
	// [{author, text, reply}], in order.

	notes_for_host: function() {
		let notes = [];
		for (let e of this.log) {
			if (e.kind === "host_note") {
				notes.push({author: e.author, text: e.text, reply: e.reply});
			} else if (e.kind === "turn" && e.note_to_host) {
				notes.push({author: e.author, text: e.note_to_host, reply: "not needed"});
			}
		}
		return notes;
	},

	// Models removed from the room this session, rather than leaving: [{name, reason}], in order.

	removals_for_host: function() {
		let removals = [];
		for (let e of this.log) {
			if (e.kind === "turn" && e.action === "refused") {
				removals.push({name: e.author, reason: `their API refused a reply (${e.refusal})`});
			} else if (e.kind === "turn" && e.action === "rejected") {
				removals.push({name: e.author, reason: `the leak check rejected a reply (${e.leak_error})`});
			}
		}
		return removals;
	},

	// " (Anthropic $0.47, Google $0.21)" when more than one company is in the room, else "".

	cost_split: function() {
		let groups = this.cost_by_provider();
		return groups.length < 2 ? "" : ` (${groups.map(g => `${g.company} $${g.cost.toFixed(2)}${g.known ? "" : " incomplete"}`).join(", ")})`;
	},

	// Spending per provider, in the order they first appear in the config:
	// [{provider, company, cost, known}].

	cost_by_provider: function() {
		let groups = [];
		for (let p of this.participants.concat(this.leak_checker ? [this.leak_checker] : [])) {
			let provider = p.cfg.provider || "anthropic";
			let g = groups.find(g => g.provider === provider);
			if (!g) {
				g = {provider, company: PROVIDERS[provider]?.company || provider, cost: 0, known: true};
				groups.push(g);
			}
			g.cost += p.cost;
			g.known = g.known && p.cost_known;
		}
		return groups;
	},

	present_models: function() {
		return this.participants.filter(p => p.present);
	},

	// The names of those a round waits for: here, and not sitting out.

	not_sitting_out: function() {
		return this.present_models().filter(p => !p.sitting_out).map(p => p.name);
	},

	// --------------------------------------------------------------------------------------------
	// Main loop.

	run: async function() {

		this.open();

		while (!this.closed) {

			this.apply_pending_host_messages();

			if (this.close_request) {
				await this.close(this.close_request.reason, this.close_request.farewell);
				break;
			}

			if (this.paused || this.quiet || this.awaiting_host || this.awaiting_start) {
				await this.wait();
				continue;
			}

			let limit = this.limit_reached();
			if (limit) {
				this.close_request = {reason: limit, farewell: true};
				continue;
			}

			let next = this.choose_next();
			if (!next) {
				this.go_quiet();
				continue;
			}

			await this.take_turn(next);
		}
	},

	open: function() {
		let names = this.participants.map(p => p.name);
		this.notice(`The room is open. Here: ${names.join(", ")}, and ${this.cfg.host_name} (the host).`);
		this.show_pin();
		for (let problem of this.library_problems) {
			this.warn(`Library: ${problem}`);
		}
		if (this.cfg.first_speaker) {
			this.floor_queue.push(this.cfg.first_speaker);
		}
		let opening_images = Array.isArray(this.cfg.opening_images) ? this.cfg.opening_images : [];
		let opening_files = Array.isArray(this.cfg.opening_files) ? this.cfg.opening_files : [];
		if (this.cfg.opening_message || opening_images.length > 0 || opening_files.length > 0) {
			this.pending_host.push({text: this.cfg.opening_message || "", images: opening_images, files: opening_files});
		} else if (this.cfg.wait_for_host && this.cfg.host_present) {
			this.awaiting_start = true;			// Nobody speaks until the host does (or lets them start).
		}
		this.emit_state();
	},

	// The pinned note: if the shared folder has a pin.md, everyone is shown it as the room opens,
	// so a lesson or a game in progress reaches the whole room, not just whoever wrote it down.

	show_pin: function() {
		if (!this.shared_storage) {
			return;
		}
		let file;
		try {
			if (!this.shared_storage.exists(PIN_FILE)) {
				return;
			}
			file = this.shared_storage.read(PIN_FILE);
		} catch (error) {
			this.warn(`The pinned note (${PIN_FILE} in the shared folder) couldn't be read: ${String(error?.message || error)}`);
			return;
		}
		let text = file.text.trim();
		if (!text) {
			return;
		}
		let cut = text.length > MAX_PIN ? `\n[The note goes on: this is the first ${MAX_PIN} of its ${text.length} characters. The rest is in the file.]` : "";
		this.notice(`The pinned note, ${file.name} in the shared folder, as it was when the room opened (any of you can change or delete it):\n\n${text.slice(0, MAX_PIN).trimEnd()}${cut}`);
	},

	wait: function() {
		return new Promise(resolve => {
			this.waker = resolve;
		});
	},

	wake: function() {
		if (this.waker) {
			let w = this.waker;
			this.waker = null;
			w();
		}
	},

	limit_reached: function() {
		if (this.cfg.budget > 0 && this.total_cost >= this.cfg.budget * 0.9) {
			return "budget";
		}
		if (this.cfg.max_turns > 0 && this.turn_count >= this.cfg.max_turns) {
			return "turns";
		}
		if (this.present_models().length === 0) {
			return "empty";
		}
		if (!this.cfg.host_present && this.present_models().length === 1) {
			return "alone";
		}
		return null;
	},

	go_quiet: function() {
		if (this.cfg.host_present) {
			this.quiet = true;
			this.emit_state();
		} else {
			this.close_request = {reason: "quiet", farewell: true};
		}
	},

	// --------------------------------------------------------------------------------------------
	// The floor.

	mentions_in: function(text) {
		let found = [];
		let names = this.participants.map(p => p.name).sort((a, b) => b.length - a.length);
		let escaped = names.map(n => n.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&"));
		let re = new RegExp(`@(${escaped.join("|")})(?![A-Za-z0-9_-])`, "gi");
		for (let match of text.matchAll(re)) {
			let p = this.get_participant(match[1]);
			if (p && !found.includes(p.name)) {
				found.push(p.name);
			}
		}
		return found;
	},

	// With host_summoning "mention" or "both", "@host_name" in a model's message hands the host the
	// floor, as call_host does.

	mentions_host: function(text) {
		if (!["mention", "both"].includes(this.cfg.host_summoning)) {
			return false;
		}
		let escaped = this.cfg.host_name.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
		return new RegExp(`@${escaped}(?![A-Za-z0-9_-])`, "i").test(text);
	},

	on_message: function(author, text) {
		this.message_count++;
		this.passed.clear();
		this.last_speaker = author;
		let p = this.get_participant(author);
		if (p) {
			p.last_spoke = this.message_count;
		}
		let mentioned = this.mentions_in(text).filter(n => n !== author && this.get_participant(n).present);
		for (let n of mentioned) {
			this.get_participant(n).sitting_out = false;		// An @mention brings a model back.
		}
		let rest = this.floor_queue.filter(n => n !== author && !mentioned.includes(n));
		this.floor_queue = mentioned.concat(rest);
	},

	eligible: function() {
		return this.present_models().filter(p => p.name !== this.last_speaker && !this.passed.has(p.name) && !p.sitting_out);
	},

	choose_next: function() {

		let eligible = this.eligible();
		if (eligible.length === 0) {
			return null;
		}

		while (this.floor_queue.length > 0) {
			let p = this.get_participant(this.floor_queue.shift());
			if (eligible.includes(p)) {
				return p;
			}
		}

		// Now and then, someone other than the longest-waiting, for variety; but only from those
		// who've waited at least as long as the average, so a model that has just passed or
		// spoken isn't pulled straight back.

		if (this.random() < this.cfg.floor_randomness) {
			let average = eligible.reduce((sum, p) => sum + p.last_floor, 0) / eligible.length;
			let pool = eligible.filter(p => p.last_floor <= average);
			return pool[Math.floor(this.random() * pool.length)];
		}

		// Whoever has gone longest without the floor. Passing counts as having had it, or a model
		// that passes before it has spoken would be picked again after every message.

		let longest = Math.min(...eligible.map(p => p.last_floor));
		let candidates = eligible.filter(p => p.last_floor === longest);
		return candidates[Math.floor(this.random() * candidates.length)];
	},

	// --------------------------------------------------------------------------------------------
	// What a given model sees. Its own turns become assistant messages, replayed exactly as the
	// API returned them (thinking blocks must come back unmodified). Everything else since its
	// last turn is batched into one user message, with tool results first, as the API requires.

	render_for: function(entry, me) {
		if (entry.kind === "notice") {
			return `<notice>${entry.text}</notice>`;
		}
		if (entry.kind === "host") {
			let images = entry.images || [];
			let files = entry.files || [];

			// Shared text files go inside the message, each wrapped and named. Images are named in
			// the message, then each follows with a label, as the vision docs suggest, so everyone
			// can refer to "Image 2" later.

			let body = entry.text ? [entry.text] : [];
			for (let f of files) {
				body.push(`<file name="${f.name}">\n${f.text}\n</file>`);
			}
			if (images.length > 0) {
				body.push(`[shared ${images.length === 1 ? "an image" : "images"}: ${images.map(im => `Image ${im.number}`).join(", ")}]`);
			}
			let message = `<message from="${this.cfg.host_name} (host)">\n${body.join("\n")}\n</message>`;
			if (images.length === 0) {
				return message;
			}
			let blocks = [{type: "text", text: message}];
			for (let im of images) {
				blocks.push({type: "text", text: `Image ${im.number}, shared by ${this.cfg.host_name}:`});
				blocks.push({type: "image", source: {type: "base64", media_type: im.media_type, data: im.data}});
			}
			return blocks;
		}
		if (entry.kind === "turn" && entry.author !== me.name) {
			if (entry.text) {
				return `<message from="${entry.author}">\n${entry.text}\n</message>`;
			}

			// Others need to know a turn happened, or they may wait for someone who has
			// already passed (as happened when the host asked one model to start).

			if (entry.action === "pass") {
				return `<notice>${entry.author} passed.</notice>`;
			}
			if (entry.action === "silent") {
				return `<notice>${entry.author} had the floor but said nothing.</notice>`;
			}
		}
		if (entry.kind === "render") {

			// Drawings from render_svg, posted after the turn that rendered them, so their
			// author sees them too, at its next turn, like everyone else.

			let mine = entry.author === me.name;
			let blocks = [];
			for (let im of entry.images) {
				let where = im.folder === "shared" ? "the shared folder" : (mine ? "your private folder" : `${entry.author}'s private folder`);
				blocks.push({type: "text", text: `<notice>Image ${im.number}, rendered by ${mine ? "you" : entry.author} from ${im.source} in ${where}:</notice>`});
				blocks.push({type: "image", source: {type: "base64", media_type: im.media_type, data: im.data}});
			}
			return blocks;
		}
		if (entry.kind === "zoom") {

			// Closer looks from zoom_image, posted after the turn that asked for them.

			let mine = entry.author === me.name;
			let blocks = [];
			for (let im of entry.images) {
				blocks.push({type: "text", text: `<notice>Image ${im.number}, a closer look at Image ${im.of}, asked for by ${mine ? "you" : entry.author}: the area ${describe_region(im.asked)}, ${im.detail}:</notice>`});
				blocks.push({type: "image", source: {type: "base64", media_type: im.media_type, data: im.data}});
			}
			return blocks;
		}
		if (entry.kind === "library") {

			// Items opened from the library, posted after the turn that opened them. The opener
			// already has a text in its tool result, so it sees only the images here. An item
			// opened unlabelled reaches the others without its name or description, and stays
			// that way in their view: revealing it is a later notice, not a change to this one.

			let mine = entry.author === me.name;
			let blocks = [];
			for (let it of entry.items) {
				let hidden = it.unlabelled && !mine;
				if (it.kind === "image") {
					let label = hidden ? `opened by ${entry.author} without its name or description, as unlabelled item ${it.unlabelled}:`
						: `opened by ${mine ? "you" : entry.author}${it.unlabelled ? ` as unlabelled item ${it.unlabelled} (the others weren't given its name or description)` : ""}: ${it.name}, ${it.description}`;
					blocks.push({type: "text", text: `<notice>Image ${it.number}, from the library, ${label}</notice>`});
					blocks.push({type: "image", source: {type: "base64", media_type: it.media_type, data: it.data}});
				} else if (hidden) {
					blocks.push({type: "text", text: `<notice>${entry.author} opened an item from the library without its name or description, as unlabelled item ${it.unlabelled}:</notice>\n<file name="unlabelled item ${it.unlabelled}">\n${it.text}\n</file>`});
				} else if (!mine) {
					blocks.push({type: "text", text: `<notice>${entry.author} opened ${it.name} from the library: ${it.description}</notice>\n<file name="${it.name}">\n${it.text}\n</file>`});
				}
			}
			return blocks;
		}
		if (entry.kind === "tool_op" && entry.announce && entry.author !== me.name) {
			return `<notice>${entry.announce}</notice>`;
		}
		if (entry.kind === "deal" && entry.author !== me.name) {

			// A deal: everyone is told it happened, and each recipient is shown their own cards.
			// (The dealer has all this, and their own cards, in the tool's result.)

			let hand = Object.hasOwn(entry.hands, me.name) ? entry.hands[me.name] : null;
			let yours = hand ? ` Your ${hand.length === 1 ? "card is" : "cards are"}: ${hand.join(", ")}. Only you see this, so keep ${hand.length === 1 ? "it" : "them"} out of your messages unless the game says otherwise.` : "";
			return `<notice>${entry.text}${yours}</notice>`;
		}
		return "";								// Errors, warnings and private tool use stay invisible to the models.
	},

	build_view: function(me) {

		let messages = [];
		let parts = [];							// Content blocks; neighbouring text is merged on flush.
		let tool_results = [];

		let flush = () => {
			let content = tool_results.map(tool_result_block);
			for (let block of parts) {
				let last = content[content.length - 1];
				if (block.type === "text" && last && last.type === "text") {
					last.text += "\n\n" + block.text;
				} else {
					content.push(Object.assign({}, block));
				}
			}
			if (content.length > 0) {
				messages.push({role: "user", content});
			}
			parts = [];
			tool_results = [];
		};

		for (let entry of this.log) {
			if (entry.kind === "turn" && entry.author === me.name) {

				// A turn is one or more API calls ("steps"). Each step becomes an assistant message,
				// and its tool results open the following user message: on their own between
				// steps, or ahead of everyone else's news after the last step.

				for (let step of entry.steps) {
					if (step.blocks.length === 0) {
						continue;
					}
					flush();
					messages.push({role: "assistant", content: step.blocks});
					tool_results = step.tool_results.slice();
					parts.push(...preview_blocks((step.previews || []).map(n => me.previews[n - 1])));
				}
			} else {
				let r = this.render_for(entry, me);
				if (Array.isArray(r)) {
					parts.push(...r);
				} else if (r) {
					parts.push({type: "text", text: r});
				}
			}
		}

		let has_new = parts.length > 0;
		flush();
		return {messages, has_new};
	},

	// --------------------------------------------------------------------------------------------
	// One model turn.

	take_turn: async function(p) {

		let {messages, has_new} = this.build_view(p);

		if (!has_new) {							// Nothing new to respond to. Shouldn't happen, but never send
			this.passed.add(p.name);			// a request that ends on the model's own turn.
			return;
		}

		this.in_flight = p.name;
		this.abort_controller = new AbortController();
		this.emit("turn_start", {name: p.name});
		this.emit_state();

		// A turn is a short loop: while the model is using its file tools, run them and call
		// again, so it can read or write before it speaks. Anything else ends the turn.

		// The turn in progress is visible to host_quit(), which records any steps already taken
		// (files already written) before it closes the room, since closing may end the process.

		let steps = [];
		let turn = {p, steps};
		this.turn_in_progress = turn;
		let conversation = messages.slice();
		let failure = null;

		let stop_quietly = () => {
			this.in_flight = null;
			this.abort_controller = null;
			if (this.turn_in_progress === turn) {	// Not already recorded by host_quit().
				this.turn_in_progress = null;
				if (steps.length > 0) {
					this.finish_interrupted_turn(turn);
				}
			}
			this.emit_state();
		};

		while (true) {

			let response;

			try {
				response = await this.backend.send({
					participant: p.cfg,
					system: p.system,
					messages: conversation,
					tools: p.tools,
					show_thinking: this.cfg.show_thinking,
					cache_ttl: this.cfg.cache_ttl,
					signal: this.abort_controller.signal,
					on_text: p.cfg.leak_test ? undefined : (delta) => this.emit("text_delta", {name: p.name, delta}),
				});
			} catch (error) {
				if (this.closed || (this.backend.is_abort_error && this.backend.is_abort_error(error))) {
					stop_quietly();
					return;
				}
				failure = error;
				break;
			}

			if (this.closed) {						// A reply that arrived after /quit: don't act on it.
				stop_quietly();
				return;
			}

			let turn_text = steps.map(s => s.text).concat(response_text(response)).join("");
			let step = await this.make_step(p, response, turn_text, steps);

			if (this.closed) {						// Closed while running this step's tools (by an event
				stop_quietly();						// listener): host_quit() has already recorded the turn.
				return;
			}
			if (step.ends_turn) {
				break;
			}
			if (steps.length >= MAX_TOOL_STEPS) {
				step.limit_note = `stopped after ${MAX_TOOL_STEPS} steps`;
				break;
			}
			if (this.cfg.budget > 0 && this.total_cost >= this.cfg.budget) {
				step.limit_note = "stopped: budget spent";
				break;
			}

			conversation.push({role: "assistant", content: step.blocks});
			conversation.push({role: "user", content: step.tool_results.map(tool_result_block).concat(preview_blocks(step.previews))});
		}

		if (steps.length > 0) {
			this.consecutive_errors = 0;
			await this.finish_turn(turn);
		}
		this.in_flight = null;
		this.abort_controller = null;
		this.turn_in_progress = null;
		if (this.closed) {
			return;
		}

		if (failure) {
			this.on_error(p, failure, steps.length > 0);
		}

		this.emit_state();
	},

	// Records a finished turn. For a model with leak_test, its text is checked first, and only
	// published if the checker approves. Tools have already run and announced themselves, as
	// for any model: the check covers the text alone.

	finish_turn: async function(turn) {
		let {p, steps} = turn;
		let plan = this.prepare_turn(p, steps);
		let error = "";
		if (p.cfg.leak_test && plan.text && !plan.refusal) {
			error = await this.check_text(turn);
			if (error === null) {					// The room closed meanwhile: host_quit() has recorded the turn.
				return;
			}
		}
		this.turn_in_progress = null;
		if (error) {
			this.reject_turn(p, steps, plan, error);
		} else {
			this.record_turn(p, steps, plan);
		}
	},

	// The text the leak checker sees: each step's text, in order, with a marker wherever the
	// model called tools.

	text_to_check: function(p, steps) {
		let parts = [];
		for (let s of steps) {
			if (s.text.trim()) {
				parts.push(s.text.trim());
			}
			if (s.tool_results.length > 0) {
				parts.push(`[${p.name} used a tool]`);
			}
		}
		return parts.join("\n\n");
	},

	// Asks the leak checker about the turn's text, trying once more if the check itself fails.
	// Resolves to "" if approved, the reason if not, or null if the turn was taken over meanwhile.

	check_text: async function(turn) {
		let {p, steps} = turn;
		let text = this.text_to_check(p, steps);
		let error = "";
		for (let attempt = 1; attempt <= LEAK_CHECK_ATTEMPTS; attempt++) {
			try {
				let response = await this.backend.send({
					participant: this.leak_checker.cfg,
					system: leak_check.SYSTEM,
					messages: [{role: "user", content: [{type: "text", text}]}],
					tools: [], show_thinking: false, cache_ttl: this.cfg.cache_ttl,
					signal: this.abort_controller.signal,
				});
				if (this.closed || this.turn_in_progress !== turn) {
					return null;
				}
				let cost = this.account(this.leak_checker, response.usage || {});
				this.append({kind: "leak_check", author: p.name, usage: response.usage || {}, cost});
				return leak_check.parse_verdict(response) ? "the leak checker detected leaked hidden thinking" : "";
			} catch (e) {
				if (this.closed || this.turn_in_progress !== turn) {
					return null;
				}
				error = String(e?.message || e);
				if (attempt < LEAK_CHECK_ATTEMPTS) {
					this.warn(`The leak check of ${p.name}'s turn failed (${error}), so it's being tried again.`);
				}
			}
		}
		return error;
	},

	// A checked model's turn that was cut short by /quit: its text was never checked, so it's
	// kept for the host only.

	finish_interrupted_turn: function(turn) {
		let {p, steps} = turn;
		let plan = this.prepare_turn(p, steps);
		if (p.cfg.leak_test && plan.text && !plan.refusal) {
			withhold_text(plan, "interrupted");
		}
		this.record_turn(p, steps, plan);
	},

	// The leak checker didn't approve the turn's text: it's kept for the host only, and the model
	// is removed, as after a refusal. What its tools did stands, and drawings and library items
	// it opened are posted as usual.

	reject_turn: function(p, steps, plan, reason) {
		withhold_text(plan, "rejected");
		plan.entries[0].leak_error = reason;
		p.turns++;
		this.turn_count++;
		this.note_floor(p);
		for (let entry of plan.entries.slice(0, plan.after_turn)) {
			this.append(entry);
		}
		this.remove(p, "removed");
		this.notice(`${p.name}'s reply was rejected due to an error, so ${p.name} has been removed from the room for the rest of the session. The room carries on.`);
		this.warn(`${p.name}: ${reason}. The rejected reply is kept in the JSONL transcript only.`);
	},

	note_floor: function(p) {
		p.last_floor = ++this.floor_count;
	},

	on_error: function(p, error, partial) {
		this.note_floor(p);
		if (!partial) {
			this.consecutive_errors++;
			this.passed.add(p.name);			// So the floor moves on.
		}
		this.append({kind: "error", author: p.name, text: String(error?.message || error)});
		if (this.consecutive_errors >= MAX_CONSECUTIVE_ERRORS) {
			if (this.cfg.host_present) {
				this.paused = true;
				this.append({kind: "error", author: null, text: `Paused after ${this.consecutive_errors} errors in a row. /resume to carry on.`});
			} else {
				this.close_request = {reason: "errors", farewell: false};
			}
		}
	},

	// Usage and cost for one API call.

	account: function(p, usage) {
		let cost = pricing.cost_of_usage(p.cfg.price_tiers, usage, this.cfg.cache_ttl);
		p.usage.input += usage.input_tokens || 0;
		p.usage.cache_read += usage.cache_read_input_tokens || 0;
		p.usage.cache_write += usage.cache_creation_input_tokens || 0;
		p.usage.output += usage.output_tokens || 0;
		if (cost === null) {
			this.cost_known = false;
			p.cost_known = false;
		} else {
			p.cost += cost;
			this.total_cost += cost;
		}
		return cost;
	},

	// Turns one API response into a step: the blocks to replay, the tool results to send back
	// (running any file tools now), and whether the turn is over. The step joins the turn's
	// steps before any tool runs or any event fires, so if a listener closes the room midway,
	// host_quit() records it with whatever it has done so far.

	make_step: async function(p, response, turn_text, steps) {

		let usage = response.usage || {};
		let cost = this.account(p, usage);

		let content = Array.isArray(response.content) ? response.content : [];
		let text = response_text(response);
		let step = {
			text: text,
			thinking: content.filter(b => b.type === "thinking" && b.thinking).map(b => b.thinking),
			stop_reason: response.stop_reason || "",
			blocks: [],
			tool_results: [],
			tool_ops: [],
			renders: [],						// Drawings from render_svg, posted after the turn.
			previews: [],						// Private previews from render_svg, sent to their author right after this step's tool results.
			zooms: [],							// Closer looks from zoom_image, posted after the turn.
			library: [],						// Items opened from the library, likewise.
			pass: false,
			sit_out: false,
			call_host: false,
			leave: null,
			refusal: null,						// Why the API refused, if it did.
			usage: usage,
			cost: cost,
			ends_turn: true,
		};
		steps.push(step);

		// A refusal (or a provider's safety block) ends the model's time in the room: whatever it
		// wrote is kept from the others, and record_turn removes it rather than asking it again.

		if (step.stop_reason === "refusal") {
			step.refusal = typeof response.refusal === "string" && response.refusal ? response.refusal : "the API ended the reply with a refusal";
			step.withheld = text;
			step.text = "";
			return step;
		}

		if (step.stop_reason === "max_tokens") {

			// A cut-off reply may hold a half-written tool call. Keep only the text, which is
			// allowed (thinking may be dropped when no tool call is pending).

			step.blocks = text.trim() ? [{type: "text", text: text.trim()}] : [];
			return step;
		}

		let tool_uses = content.filter(b => b.type === "tool_use");

		if (text.trim() || tool_uses.length > 0) {
			step.blocks = content.map(clean_block).filter(b => b !== null);
		}

		let actor = {key: p.name, stamp: `${p.name} (${p.cfg.full_name}, ${p.cfg.model})`};
		let used_tools = false;

		for (let t of tool_uses) {
			if (this.closed) {						// Closed mid-step: run nothing more.
				step.tool_results.push({tool_use_id: t.id, content: "Not run: the room has closed.", is_error: true});
				continue;
			}
			if (t.name === "pass") {
				step.pass = true;
				step.tool_results.push({tool_use_id: t.id, content: turn_text.trim() ? "Your message was posted." : "You passed."});
			} else if (t.name === "sit_out") {
				step.sit_out = true;
				step.tool_results.push({tool_use_id: t.id, content: `You're sitting out${turn_text.trim() ? ", and your message was posted" : ""}. You won't get the floor until someone @mentions you${this.cfg.host_present ? ` (or ${this.cfg.host_name} gives it to you)` : ""}, and then you'll see everything that happened meanwhile.`});
			} else if (t.name === "call_host") {
				step.call_host = true;
				step.tool_results.push({tool_use_id: t.id, content: this.call_host_reply(turn_text)});
			} else if (t.name === "leave_room") {
				step.leave = t;
				step.tool_results.push({tool_use_id: t.id, content: "You have left the room."});
			} else if (ROOM_TOOL_NAMES.includes(t.name)) {
				used_tools = true;
				let r = t.name === "note_to_host" ? this.take_host_note(p, t.input) : this.status_for(p);
				step.tool_ops.push({tool: t.name, summary: r.summary, is_error: r.is_error});
				step.tool_results.push({tool_use_id: t.id, content: r.content, is_error: r.is_error});
				if (r.entry) {
					this.append(r.entry);			// A note for the host, logged as it's left.
				} else {
					this.append({kind: "tool_op", author: p.name, tool: t.name, summary: r.summary, is_error: r.is_error, announce: ""});
				}
			} else if (LIBRARY_TOOL_NAMES.includes(t.name) && this.library) {
				used_tools = true;
				let r;
				try {
					r = t.name === "list_library" ? this.list_library(p)
						: t.name === "reveal_library_item" ? this.reveal_library_item(p, t.input)
						: await this.open_library_item(p, t.input, step);
				} catch (error) {						// They shouldn't throw, but a tool call must never end the session.
					r = {content: "Error: the tool failed unexpectedly.", is_error: true, summary: `tool ${t.name} failed unexpectedly`};
				}
				step.tool_ops.push({tool: t.name, summary: r.summary, is_error: r.is_error});
				step.tool_results.push({tool_use_id: t.id, content: r.content, is_error: r.is_error});
				this.append({kind: "tool_op", author: p.name, tool: t.name, summary: r.summary, is_error: r.is_error, announce: r.announce || ""});
			} else if ((t.name === "render_svg" && p.storage) || t.name === "zoom_image") {
				used_tools = true;
				let r;
				try {
					r = t.name === "zoom_image" ? await this.run_zoom(p, t.input, step) : await this.run_render(p, t.input, step);
				} catch (error) {						// It shouldn't throw, but a tool call must never end the session.
					r = {content: "Error: the tool failed unexpectedly.", is_error: true, summary: `tool ${t.name} failed unexpectedly`};
				}
				step.tool_ops.push({tool: t.name, summary: r.summary, is_error: r.is_error});
				step.tool_results.push({tool_use_id: t.id, content: r.content, is_error: r.is_error});
				this.append({kind: "tool_op", author: p.name, tool: t.name, summary: r.summary, is_error: r.is_error, announce: ""});
				if (r.preview) {						// For the host's records; the models never see this entry.
					this.append({kind: "preview", author: p.name, images: [r.preview]});
				}
			} else if ((FILE_TOOL_NAMES.includes(t.name) && p.storage) || UTILITY_TOOL_NAMES.includes(t.name)) {
				used_tools = true;
				let r;
				try {
					r = UTILITY_TOOL_NAMES.includes(t.name)
						? run_utility_tool(t, p.name, {envelopes: this.envelopes, roster: this.present_models().map(m => m.name), present: this.not_sitting_out(), storages: {private: p.storage, shared: this.shared_storage}})
						: run_file_tool({private: p.storage, shared: this.shared_storage}, t, actor);
				} catch (error) {						// These shouldn't throw, but a tool call must never end the session.
					r = {content: "Error: the tool failed unexpectedly.", is_error: true, summary: `tool ${t.name} failed unexpectedly`};
				}
				step.tool_ops.push({tool: t.name, summary: r.summary, is_error: r.is_error});
				step.tool_results.push({tool_use_id: t.id, content: r.content, is_error: r.is_error});

				// Logged now, not at the end of the turn, so the transcript has it even if the
				// session dies during a later step. The step is complete before listeners run.
				// "announce" (dice rolls, changes to shared files) is shown to the other models.

				this.append(Object.assign({kind: "tool_op", author: p.name, tool: t.name, summary: r.summary, is_error: r.is_error, announce: r.announce || ""},
					r.detail ? {detail: r.detail} : {}));		// A program a model ran, for the host's transcript; the models never see it.
				if (r.entry) {							// A deal: each recipient sees their own cards.
					this.append(Object.assign({author: p.name}, r.entry));
				}
			} else {
				step.tool_results.push({tool_use_id: t.id, content: `Unknown tool: ${t.name}`, is_error: true});
			}
		}

		step.ends_turn = !(used_tools && step.stop_reason === "tool_use" && !step.pass && !step.sit_out && !step.call_host && !step.leave);
		return step;
	},

	// render_svg: draws an SVG file and adds it to the step's renders, which record_turn posts
	// after the turn. Returns {content, is_error, summary}.

	run_render: async function(p, input, step) {
		input = (input && typeof input === "object") ? input : {};
		let folder = input.folder === undefined || input.folder === null ? "private" : input.folder;
		let shown = typeof input.filename === "string" ? JSON.stringify(input.filename.slice(0, 80)) : "";
		let in_folder = folder === "shared" ? " in the shared folder" : "";
		let fail = (message) => ({content: `Error: ${message}`, is_error: true, summary: `tried render_svg${shown ? ` on ${shown}` : ""}${in_folder}, error: ${message}`});

		if (typeof input.filename !== "string") {
			return fail("Say which file to draw, for example \"map.svg\".");
		}
		if (folder !== "private" && folder !== "shared") {
			return fail("folder must be \"private\" or \"shared\".");
		}
		let storage = folder === "shared" ? this.shared_storage : p.storage;
		if (!storage) {
			return fail("There's no shared folder in this room.");
		}
		let preview = input.preview === true;
		if (preview && p.previews.length >= MAX_PREVIEWS) {
			return fail(`You've already had ${MAX_PREVIEWS} previews this session, which is the limit. Rendering without preview still works, and shows the room.`);
		}
		if (!preview && this.render_count >= MAX_RENDERS) {
			return fail(`The room has already rendered ${MAX_RENDERS} drawings this session, which is its limit.`);
		}

		let file;
		try {
			file = storage.read(input.filename);
		} catch (error) {
			return fail(error_message(error, {private: p.storage, shared: this.shared_storage}, folder));
		}
		let image;
		try {
			image = await render_svg(file.text, preview ? PREVIEW_LONG_EDGE : undefined);
		} catch (error) {
			return fail(`${file.name} couldn't be drawn: ${String(error?.message || error)}`);
		}

		// A preview is for its author alone, and reaches it straight away: the image follows this
		// step's tool results, in the same message (see preview_blocks), so it can look, fix the
		// file and try again before it speaks. No image number, since those are the room's, and
		// nothing to zoom into later.

		if (preview) {
			Object.assign(image, {number: p.previews.length + 1, source: file.name, folder});
			p.previews.push(image);
			step.previews.push(image);
			let mine = MAX_PREVIEWS - p.previews.length;
			return {
				content: `Drew a private preview of ${file.name}${in_folder} (${image.width}x${image.height}): it's below, after the tool results, as preview ${image.number}. Only you see it; nothing is posted to the room, and the others aren't told. To show the room, call render_svg again without preview. ${mine === 0 ? "That was your last preview this session." : `You have ${mine} preview${mine === 1 ? "" : "s"} left this session.`}`,
				is_error: false,
				summary: `drew a private preview of ${file.name}${in_folder} (${image.width}x${image.height}, about ${image.tokens} tokens)`,
				preview: image,
			};
		}

		let number = ++this.image_count;
		this.render_count++;
		this.image_origins.set(number, {origin: {kind: "svg", text: file.text}, posted: false});
		step.renders.push(Object.assign(image, {number, source: file.name, folder}));
		let left = MAX_RENDERS - this.render_count;
		return {
			content: `Rendered ${file.name}${in_folder} as Image ${number} (${image.width}x${image.height}). It will be posted to the room after your message, and you'll see it then, along with everyone else. ${left === 0 ? "That was the room's last render this session." : `The room has ${left} render${left === 1 ? "" : "s"} left this session.`}`,
			is_error: false,
			summary: `rendered ${file.name}${in_folder} as Image ${number} (${image.width}x${image.height}, about ${image.tokens} tokens)`,
		};
	},

	// zoom_image: cuts an area from where an image came from and adds it to the step's zooms, which
	// record_turn posts after the turn. Returns {content, is_error, summary}.

	run_zoom: async function(p, input, step) {
		input = (input && typeof input === "object") ? input : {};
		let n = input.image;
		let fail = (message) => ({content: `Error: ${message}`, is_error: true, summary: `tried zoom_image${Number.isInteger(n) ? ` on Image ${n}` : ""}, error: ${message}`});

		if (!Number.isInteger(n)) {
			return fail("Say which image, by its number: 3 for Image 3.");
		}
		let known = this.image_origins.get(n);
		if (!known || !known.posted) {
			let own = (this.turn_in_progress?.p === p ? this.turn_in_progress.steps : []).some(s => s.renders.concat(s.zooms, s.library).some(im => im.number === n));
			return fail(`There's no Image ${n} in the room${own ? " yet: it's posted after your message, so you can zoom into it from your next turn on" : ""}.`);
		}
		let asked;
		try {
			asked = check_region(input);
		} catch (error) {
			return fail(capitalise(String(error?.message || error)));
		}
		if (this.zoom_count >= MAX_ZOOMS) {
			return fail(`The room has already zoomed into ${MAX_ZOOMS} images this session, which is its limit.`);
		}

		let cut;
		try {
			cut = await zoom(known.origin, asked);
		} catch (error) {
			let message = String(error?.message || error);
			if (known.origin.kind === "file") {
				this.warn(`zoom_image: Image ${n} couldn't be zoomed into: ${message}`);
			}
			return fail(`Image ${n} couldn't be zoomed into: ${message}`);
		}

		let number = ++this.image_count;
		this.zoom_count++;
		this.image_origins.set(number, {origin: Object.assign({}, known.origin, {region: cut.region}), posted: false});
		let image = Object.assign(cut.image, {number, of: n, asked, detail: cut.detail, source: `a closer look at Image ${n}`});
		step.zooms.push(image);
		let left = MAX_ZOOMS - this.zoom_count;
		return {
			content: `Zoomed into Image ${n}, as Image ${number} (${image.width}x${image.height}): the area ${describe_region(asked)}, ${cut.detail}. It will be posted to the room after your message, and you'll see it then, along with everyone else. ${left === 0 ? "That was the room's last zoom this session." : `The room has ${left} zoom${left === 1 ? "" : "s"} left this session.`}`,
			is_error: false,
			summary: `zoomed into Image ${n} as Image ${number} (${describe_region(asked)}; ${image.width}x${image.height}, about ${image.tokens} tokens)`,
		};
	},

	// The library. list_library is private; open_library_item adds the item to the step's library
	// list, which record_turn posts after the turn. Each returns {content, is_error, summary}.

	library_opens_left: function() {
		return MAX_LIBRARY_OPENS - this.library_opened.size;
	},

	// An item open unlabelled isn't marked as opened in the catalogue until it's revealed, or the
	// catalogue would say which one it is; except to its opener, who knows.

	list_library: function(p = null) {
		let left = this.library_opens_left();
		let n = this.library.items.length;
		let opened = new Map(this.library_opened);
		let hidden = 0;
		for (let u of this.library_unlabelled.filter(u => !u.revealed)) {
			if (p && u.opener === p.name) {
				opened.set(u.name.toLowerCase(), `you, as unlabelled item ${u.number},`);
			} else {
				opened.delete(u.name.toLowerCase());
				hidden++;
			}
		}
		let history_note = !this.library_history ? "" : (this.library_history.size > 0
			? "\n\nItems opened in earlier sessions say so, going by the room's transcripts; the rest never have been."
			: "\n\nNothing here has been opened in an earlier session, going by the room's transcripts.");
		let hidden_note = hidden > 0 ? `\n\n${hidden === 1 ? "One item above is" : `${hidden} items above are`} open in the room unlabelled, and ${hidden === 1 ? "isn't" : "aren't"} marked as opened until someone reveals ${hidden === 1 ? "it" : "them"}.` : "";
		return {
			content: `The library has ${n} item${n === 1 ? "" : "s"}, collected by ${this.cfg.host_name}:\n\n${catalogue(this.library, opened, this.library_history)}${history_note}${hidden_note}\n\n${left > 0 ? `${left} more can be opened this session, with open_library_item.` : "The room has opened as many items as it can this session."}`,
			is_error: false,
			summary: "looked at the library catalogue",
		};
	},

	open_library_item: async function(p, input, step) {
		let filename = input && typeof input === "object" ? input.filename : undefined;
		let shown = typeof filename === "string" ? JSON.stringify(filename.slice(0, 80)) : "";
		let fail = (message) => ({content: `Error: ${message}`, is_error: true, summary: `tried to open ${shown || "an item"} from the library, error: ${message}`});

		if (typeof filename !== "string") {
			return fail("Say which item to open, by its filename in the catalogue.");
		}
		let item = find_item(this.library, filename);
		if (!item) {
			return fail(`There's no item called ${filename.slice(0, 100)} in the library. list_library shows what there is.`);
		}
		let who = this.library_opened.get(item.name.toLowerCase());
		if (who) {
			let u = this.library_unlabelled.find(u => u.name === item.name && !u.revealed);
			let by = !u ? `by ${who === p.name ? "you" : who}` : (who === p.name ? `by you, as unlabelled item ${u.number}` : "unlabelled");
			return fail(`${item.name} has already been opened this session, ${by}, so it's already in everyone's view, above.`);
		}
		if (this.library_opens_left() <= 0) {
			return fail(`The room has already opened ${MAX_LIBRARY_OPENS} items from the library this session, which is its limit.`);
		}

		let ready;
		try {
			ready = await prepare_item(item);
		} catch (error) {
			this.warn(`Library: ${item.name} couldn't be opened: ${String(error?.message || error)}`);
			return fail(`${item.name} couldn't be opened. ${this.cfg.host_name} has been told.`);
		}

		this.library_opened.set(item.name.toLowerCase(), p.name);
		if (ready.kind === "image") {
			ready.number = ++this.image_count;
			this.image_origins.set(ready.number, {origin: {kind: "file", path: item.full}, posted: false});
		}

		// Unlabelled: the others get the item without its name or description, under a number,
		// until someone calls reveal_library_item.

		let unlabelled = "";
		let how = "";
		if (input.unlabelled === true) {
			let u = {number: this.library_unlabelled.reduce((most, u) => Math.max(most, u.number), 0) + 1, name: item.name, description: item.description,
				kind: ready.kind, image: ready.number ?? null, opener: p.name, posted: false, revealed: false};
			this.library_unlabelled.push(u);
			ready.unlabelled = u.number;
			unlabelled = ` The others get it without its name or description, as unlabelled item ${u.number}, so keep those out of your message too; anyone can show them later with reveal_library_item.`;
			how = `, unlabelled (item ${u.number})`;
		}
		step.library.push(ready);
		let left = this.library_opens_left();
		let left_note = left === 0 ? "That was the room's last opening this session." : `The room can open ${left} more item${left === 1 ? "" : "s"} this session.`;
		if (ready.kind === "image") {
			return {
				content: `You opened ${item.name} from the library. It will be shown to everyone, you included, after your message, as Image ${ready.number}.${unlabelled} ${left_note}`,
				is_error: false,
				summary: `opened ${item.name} from the library${how}, as Image ${ready.number} (${ready.width}x${ready.height}, about ${ready.tokens} tokens)`,
			};
		}
		return {
			content: `You opened ${item.name} from the library. The others will see it after your message.${unlabelled} ${left_note} Here it is:\n\n<file name="${item.name}">\n${ready.text}\n</file>`,
			is_error: false,
			summary: `opened ${item.name} from the library${how} (about ${ready.tokens} tokens)`,
		};
	},

	// reveal_library_item: tells everyone what an unlabelled item is. Anyone can, as with
	// envelopes, so a game doesn't stall if the opener is sitting out. Returns
	// {content, is_error, summary, announce}.

	reveal_library_item: function(p, input) {
		let n = input && typeof input === "object" ? input.item : undefined;
		let fail = (message) => ({content: `Error: ${message}`, is_error: true, summary: `tried to reveal ${Number.isInteger(n) ? `unlabelled item ${n}` : "an unlabelled item"}, error: ${message}`});
		if (!Number.isInteger(n)) {
			return fail("Say which unlabelled item, by its number: 1 for unlabelled item 1.");
		}
		let u = this.library_unlabelled.find(u => u.number === n);
		if (!u || !u.posted) {
			return fail(`There's no unlabelled item ${n} in the room${u ? " yet: it's shown after your message" : ""}.`);
		}
		let what = `${u.name}, ${u.description}`;
		if (u.revealed) {
			return fail(`Unlabelled item ${n} has already been revealed: it's ${what}`);
		}
		u.revealed = true;
		let which = `unlabelled item ${n}${u.image ? ` (Image ${u.image})` : ""}`;
		return {
			content: `Revealed to everyone: ${which}, opened by ${u.opener === p.name ? "you" : u.opener}, is ${what}`,
			is_error: false,
			summary: `revealed ${which} as ${u.name}`,
			announce: `${p.name} revealed ${which}, which ${u.opener} opened from the library: it's ${what}`,
		};
	},

	// call_host: the room waits for the host once the turn is recorded (see record_turn).

	call_host_reply: function(turn_text) {
		let host = this.cfg.host_name;
		let posted = turn_text.trim() ? "Your message was posted, but the" : "The";
		if (!this.cfg.host_present) {
			return `${posted} room can't wait for ${host}: they aren't watching this session live. note_to_host leaves them a note to read afterwards.`;
		}
		if (this.closing) {
			return `${posted} room is closing, so it won't wait for ${host}'s reply.`;
		}
		return `${turn_text.trim() ? "Your message was posted, and the" : "The"} room is waiting for ${host}'s reply. ${host} may not be watching right now, so it could be a while.`;
	},

	// note_to_host: a note only the host sees, logged as a "host_note" entry (never shown to the
	// models). Returns {content, is_error, summary, entry}.

	take_host_note: function(p, input) {
		let host = this.cfg.host_name;
		let note = typeof input?.note === "string" ? input.note.trim() : "";
		if (!note) {
			return {content: "Error: the note was empty. Write it in \"note\".", is_error: true, summary: "tried to leave an empty note"};
		}
		if (note.length > MAX_NOTE) {
			return {content: `Error: the note is too long (${note.length} characters; at most ${MAX_NOTE}).`, is_error: true, summary: "tried to leave an overlong note"};
		}
		let reply = input?.reply === "when you can" ? "when you can" : "not needed";
		let when = this.cfg.host_present
			? `${host} may not read it straight away.`
			: `${host} isn't watching this session live, so will read it afterwards.`;
		let answer = reply === "when you can" && this.cfg.host_present
			? ` If ${host} replies, it will be an ordinary message in the room.`
			: "";
		return {
			content: `Your note is on its way to ${host}. The other models aren't told, and the room carries on. ${when}${answer}`,
			is_error: false,
			summary: `left a note for ${host}`,
			entry: {kind: "host_note", author: p.name, text: note, reply},
		};
	},

	// room_status: what's left of the session, for the model who asks.

	// for_host: the host's /status, which adds dollars, who has left, what the room is waiting
	// for, and notes; the models' version stays as they were told it would be.

	status_for: function(p, for_host = false) {
		let lines = [];
		if (this.closing) {
			lines.push("The room is closing: this is the farewell round.");
		}
		let turns = `${this.turn_count} model turn${this.turn_count === 1 ? "" : "s"} completed so far`;
		lines.push(this.cfg.max_turns > 0
			? `Turns: ${turns}, of ${this.cfg.max_turns}. The room starts closing at ${this.cfg.max_turns}.`
			: `Turns: ${turns}. There's no turn limit.`);
		if (this.cfg.budget > 0) {
			let used = Math.min(100, Math.round(100 * this.total_cost / this.cfg.budget));
			let unknown = this.cost_known ? "" : " (not counting some models whose prices are unknown)";
			lines.push(for_host
				? `Budget: $${this.total_cost.toFixed(2)} of $${this.cfg.budget.toFixed(2)}, about ${used}%${unknown}${this.cost_split()}. The room starts closing at 90%.`
				: `Budget: about ${used}% used${unknown}. The room starts closing at 90%.`);
		} else {
			lines.push(for_host
				? `Spent: $${this.total_cost.toFixed(2)}${this.cost_split()}. There's no spending limit.`
				: "Budget: there's no spending limit.");
		}
		let opened = this.log.length > 0 ? Date.parse(this.log[0].time) : Date.now();
		let minutes = Math.max(0, Math.round((Date.now() - opened) / 60000));
		lines.push(`Open for: ${minutes} minute${minutes === 1 ? "" : "s"}. The time now is ${clock_time(new Date())}.`);
		let sitting = this.present_models().filter(m => m.sitting_out).map(m => m.name);
		if (sitting.length > 0) {
			lines.push(`Sitting out until mentioned: ${sitting.join(", ")}.`);
		}
		if (this.cfg.storage_dir) {
			lines.push(`Renders (render_svg): ${MAX_RENDERS - this.render_count} of ${MAX_RENDERS} left this session.`);
			if (!for_host && p) {
				lines.push(`Your private previews (render_svg with preview): ${MAX_PREVIEWS - p.previews.length} of ${MAX_PREVIEWS} left this session.`);
			}
		}
		lines.push(`Zooms (zoom_image): ${MAX_ZOOMS - this.zoom_count} of ${MAX_ZOOMS} left this session.`);
		lines.push(...envelope_status(this.envelopes, this.not_sitting_out()));
		if (this.library) {
			lines.push(`Library: ${this.library_opens_left()} of ${MAX_LIBRARY_OPENS} openings left this session.`);
		}
		if (!for_host) {
			lines.push(`Here: ${this.present_models().map(m => m.name).join(", ")}, and ${this.cfg.host_name} (the host, ${this.cfg.host_present ? "present, though they may not read everything as it happens" : "not watching live"}).`);
			return {content: lines.join("\n"), is_error: false, summary: "checked the room status"};
		}

		lines.push(`Here: ${this.present_models().map(m => m.name).join(", ") || "nobody"}.`);
		let gone = this.participants.filter(m => !m.present).map(m => m.name);
		if (gone.length > 0) {
			lines.push(`Left: ${gone.join(", ")}.`);
		}
		let now = this.in_flight ? `${this.in_flight} has the floor.`
			: this.awaiting_start ? "Waiting for you to speak first."
			: this.awaiting_host ? `Waiting for your reply to ${this.awaiting_host}.`
			: this.paused ? "Paused."
			: this.quiet ? "Quiet: everyone has passed."
			: this.closed ? "Closed." : "Between turns.";
		lines.push(`Now: ${now}`);
		let notes = this.notes_for_host().length;
		lines.push(`Notes left for you: ${notes}${notes > 0 ? " (/notes to read them)" : ""}.`);
		return {content: lines.join("\n"), is_error: false, summary: "host checked the room status"};
	},

	prepare_turn: function(p, steps) {
		let entries = [];

		let refusal = steps.map(s => s.refusal).find(Boolean) || null;
		let withheld = refusal ? steps.map(s => (s.text || s.withheld || "").trim()).filter(Boolean).join("\n\n") : "";
		let text = refusal ? "" : steps.map(s => s.text.trim()).filter(Boolean).join("\n\n");
		let leave = refusal ? null : steps.map(s => s.leave).find(Boolean) || null;
		let pass = steps.some(s => s.pass);
		let sit_out = !leave && !refusal && steps.some(s => s.sit_out);
		let call_host = !leave && !refusal && (steps.some(s => s.call_host) || this.mentions_host(text));
		let action = refusal ? "refused" : leave ? "leave" : (text ? "speak" : (sit_out ? "sit_out" : (pass ? "pass" : "silent")));
		let note = typeof leave?.input?.note_to_host === "string" ? leave.input.note_to_host.trim() : "";
		let costs = steps.map(s => s.cost);
		let last = steps[steps.length - 1];

		entries.push({
			kind: "turn",
			author: p.name,
			action: action,
			text: text,
			thinking: steps.flatMap(s => s.thinking),
			tool_ops: steps.flatMap(s => s.tool_ops),
			note_to_host: note,
			refusal: refusal || "",
			withheld: withheld,					// A refused reply's text: in the JSONL only, never shown to the models.
			stop_reason: last.stop_reason,
			limit_note: last.limit_note || "",
			steps: steps.map(s => Object.assign({blocks: s.blocks, tool_results: s.tool_results, usage: s.usage},
				s.previews?.length > 0 ? {previews: s.previews.map(im => im.number)} : {})),		// By number: the images are in the "preview" entries.
			cost: costs.includes(null) ? null : costs.reduce((a, b) => a + b, 0),
			closing: this.closing,
		});

		// Drawings rendered this turn follow it. Not after a refusal, though: nothing from a refused
		// turn reaches the others.

		let renders = refusal ? [] : steps.flatMap(s => s.renders || []);
		if (renders.length > 0) {
			entries.push({kind: "render", author: p.name, images: renders});
		}
		let zooms = refusal ? [] : steps.flatMap(s => s.zooms || []);
		if (zooms.length > 0) {
			entries.push({kind: "zoom", author: p.name, images: zooms});
		}
		let opened = steps.flatMap(s => s.library || []);
		if (!refusal && opened.length > 0) {
			entries.push({kind: "library", author: p.name, items: opened, images: opened.filter(it => it.kind === "image")});
		}
		let after_turn = entries.length;
		if (sit_out) {
			entries.push({kind: "notice", text: `${p.name} is sitting out, and won't take turns until someone @mentions them.`});
		}
		if (call_host && this.cfg.host_present && !this.closing) {
			entries.push({kind: "notice", text: `${p.name} has handed the floor to ${this.cfg.host_name}, and the room is waiting for their reply.`});
		}
		if (action === "leave") {
			entries.push(...this.removal_entries(p, "left"));
			entries.push({kind: "notice", text: `${p.name} has left the room.`});
		}
		return {entries, after_turn, text, refusal, withheld, opened, sit_out, call_host, action};
	},

	record_turn: function(p, steps, plan = this.prepare_turn(p, steps)) {
		let {text, refusal, withheld, opened, sit_out, call_host, action} = plan;
		p.turns++;
		this.turn_count++;
		this.note_floor(p);
		for (let entry of plan.entries.slice(0, plan.after_turn)) {
			this.append(entry);
		}

		if (refusal) {
			for (let it of opened) {
				this.library_opened.delete(it.name.toLowerCase());
			}
			this.library_unlabelled = this.library_unlabelled.filter(u => !opened.some(it => it.unlabelled === u.number));
			this.notice(`${p.name}'s API ended their reply with a refusal, so ${p.name} has been removed from the room for the rest of the session.${withheld ? " Nothing from that reply was passed on." : ""} The room carries on.`);
			this.warn(`${p.name} was removed after a refusal: ${refusal}.${withheld ? ` The reply's text (${withheld.length} characters) is kept in the JSONL transcript only.` : ""}`);
			this.remove(p, "removed");
			return;
		}

		if (text) {
			this.on_message(p.name, text);
		} else {
			this.passed.add(p.name);
		}

		if (sit_out) {
			p.sitting_out = true;
			this.floor_queue = this.floor_queue.filter(n => n !== p.name);
		}

		if (call_host && this.cfg.host_present && !this.closing) {
			this.awaiting_host = p.name;
		}

		if (action === "leave") {
			this.remove(p, "left", false);
			for (let e of this.envelopes.unopened_sealed(p.name)) {
				e.opened = true;
			}
		}
		// Apply the actions before announcing them, so listeners see the updated room state.
		for (let entry of plan.entries.slice(plan.after_turn)) {
			this.append(entry);
		}
	},

	// Takes a model out of the room for good: how is "left" or "removed" (after a refusal).

	remove: function(p, how, announce_envelopes = true) {
		p.present = false;
		p.sitting_out = false;
		this.floor_queue = this.floor_queue.filter(n => n !== p.name);
		if (this.awaiting_host === p.name) {
			this.awaiting_host = null;
		}

		// A secret can't leave the game with its keeper: their sealed envelopes open for all.
		// The others stay closed, since anyone can open those when the time comes (opening a
		// bid early, before everyone's are in, would spoil the round).

		if (announce_envelopes) {
			for (let entry of this.removal_entries(p, how)) {
				this.append(entry);
			}
			for (let e of this.envelopes.unopened_sealed(p.name)) {
				e.opened = true;
			}
		}
	},

	removal_entries: function(p, how) {
		return this.envelopes.unopened_sealed(p.name).map(e => ({
			kind: "tool_op", author: p.name, tool: "open_envelope", is_error: false,
			summary: `${how === "left" ? "left" : "was removed"} with a sealed envelope unopened, so the room opened ${describe_opened(e)}`,
			announce: `${p.name} ${how === "left" ? "is leaving" : "has been removed"}, so the room has opened ${describe_opened(e)}`,
		}));
	},

	// --------------------------------------------------------------------------------------------
	// Closing.

	close: async function(reason, farewell) {

		this.closing = true;
		this.quiet = false;
		this.paused = false;
		this.awaiting_host = null;
		this.emit_state();

		let present = this.present_models();

		if (farewell && this.cfg.farewell_round && present.length > 0) {

			let phrase = reason === "host" ? `${this.cfg.host_name} is closing it` : (CLOSING_PHRASES[reason] || reason);
			this.notice(`The room is closing because ${phrase}. Everyone gets one last turn to say anything they'd like, or to pass. After that, the room closes.`);

			// Quietest first, so that whoever has said least gets the first word.

			let order = present.slice().sort((a, b) => a.last_spoke - b.last_spoke);

			for (let p of order) {
				this.apply_pending_host_messages();
				if (this.closed || !p.present) {
					continue;
				}
				if (this.cfg.budget > 0 && this.total_cost >= this.cfg.budget) {
					break;
				}
				await this.take_turn(p);
			}
		}

		if (!this.closed) {
			this.apply_pending_host_messages();
			this.reveal_unopened_to_host();
			this.notice("The room is now closed.");
			this.finish(reason);
		}
	},

	// Envelopes nobody opened go into the host's transcript as the room closes. The models
	// never see these entries (no announcement), since the room is ending anyway.

	reveal_unopened_to_host: function() {
		for (let e of this.envelopes.unopened()) {
			e.opened = true;
			this.append({kind: "tool_op", author: e.author, tool: "envelope", is_error: false, announce: "",
				summary: `never opened ${describe_opened(e)}`});
		}
	},

	finish: function(reason) {
		this.closed = true;
		this.closing = false;
		this.emit_state();
		this.emit("closed", {reason});
		this.wake();
	},

	// --------------------------------------------------------------------------------------------
	// Host controls. These are what a front end calls.

	// images: prepared images from src/images.js ({media_type, data, width, height, tokens, source}).

	// Returns false if nothing was queued (empty, closed, or over the image limit).

	// files: prepared text files from src/textfile.js ({name, text, lines, tokens}).

	host_say: function(text, images = [], files = []) {
		text = String(text ?? "").trim();
		images = (Array.isArray(images) ? images : [images]).filter(Boolean);
		files = (Array.isArray(files) ? files : [files]).filter(Boolean);
		if ((!text && images.length === 0 && files.length === 0) || this.closed) {
			return false;
		}
		if (this.images_left() < images.length) {
			return false;
		}
		this.pending_host.push({text, images, files});	// Applied between turns, so no model's history shows a
		this.wake();							// message it didn't actually see before replying.
		return true;
	},

	images_left: function() {
		let pending = this.pending_host.reduce((n, m) => n + (m.images || []).length, 0);
		return MAX_IMAGES - this.host_image_count - pending;
	},

	apply_pending_host_messages: function() {
		while (this.pending_host.length > 0) {
			let m = this.pending_host.shift();
			let images = (m.images || []).map(im => {
				let image = Object.assign({}, im, {number: ++this.image_count});
				delete image.path;						// The host's own path stays out of the log;
				if (im.path) {							// zoom_image reads the original from it.
					this.image_origins.set(image.number, {origin: {kind: "file", path: im.path}, posted: false});
				}
				return image;
			});
			this.host_image_count += images.length;
			let files = (m.files || []).map(f => ({name: f.name, text: f.text, lines: f.lines, tokens: f.tokens}));
			let entry = {kind: "host", text: m.text};
			if (images.length) {
				entry.images = images;
			}
			if (files.length) {
				entry.files = files;
			}
			this.append(entry);
			this.on_message(this.cfg.host_name, m.text);		// Only the message itself can @mention, not a file's contents.
			this.quiet = false;
			this.awaiting_host = null;
			this.awaiting_start = false;
		}
	},

	host_pause: function() {
		this.paused = true;
		this.emit_state();
	},

	host_resume: function() {
		this.paused = false;
		this.awaiting_start = false;			// Let the models start without an opening message.
		if (this.awaiting_host) {				// Decline the floor: the other models carry on.
			this.notice(`${this.cfg.host_name} has handed the floor back to the room.`);
			this.awaiting_host = null;
		}
		if (this.quiet) {
			this.quiet = false;					// Nudge: everyone may speak again, including the last speaker
			this.passed.clear();				// and anyone sitting out.
			for (let p of this.participants) {
				p.sitting_out = false;
			}
			this.last_speaker = null;
		}
		this.emit_state();
		this.wake();
	},

	host_give_floor: function(name) {
		let p = this.get_participant(name);
		if (!p || !p.present) {
			return false;
		}
		this.floor_queue = [p.name].concat(this.floor_queue.filter(n => n !== p.name));
		this.passed.delete(p.name);
		p.sitting_out = false;
		if (this.last_speaker === p.name) {
			this.last_speaker = null;
		}
		this.quiet = false;
		this.paused = false;
		this.awaiting_host = null;
		this.awaiting_start = false;
		this.emit_state();
		this.wake();
		return true;
	},

	host_end: function() {						// Graceful: farewell round, then close.
		if (!this.close_request && !this.closing && !this.closed) {
			this.close_request = {reason: "host", farewell: true};
			this.wake();
		}
	},

	host_quit: function() {						// Immediate: abort any request and close without farewells.
		if (this.closed) {
			return;
		}
		if (this.abort_controller) {
			this.abort_controller.abort();
		}
		let turn = this.turn_in_progress;			// Record what the interrupted turn already did,
		this.turn_in_progress = null;				// before "closed" lets the front end exit.
		if (turn && turn.steps.length > 0) {
			this.finish_interrupted_turn(turn);
		}
		this.reveal_unopened_to_host();
		this.notice("The room was closed by the host.");
		this.finish("quit");
	},
};

// ------------------------------------------------------------------------------------------------

// "native" is a non-Anthropic backend's own form of the block (a Gemini step, say), which that
// backend replays verbatim; it never reaches any other backend, since a participant's own turns
// all come from the same one.

function clean_block(b) {
	let cleaned;
	if (b.type === "text") {
		if (!b.text.trim()) {
			return null;
		}
		cleaned = {type: "text", text: b.text};
	} else if (b.type === "tool_use") {
		cleaned = {type: "tool_use", id: b.id, name: b.name, input: b.input ?? {}};
	} else {
		return b;								// thinking / redacted_thinking: must be passed back unchanged.
	}
	if (b.native) {
		cleaned.native = b.native;
	}
	return cleaned;
}

// Keeps a turn's text out of the room: the host still has it, in the JSONL transcript.

function withhold_text(plan, action) {
	let entry = plan.entries[0];
	entry.action = action;
	entry.withheld = entry.text;
	entry.text = "";
	plan.text = "";
}

// A model's private previews, as the blocks that follow the tool results of the step that drew
// them: mid-turn when the turn carries on, and in the same place whenever that turn is replayed.

function preview_blocks(images) {
	let blocks = [];
	for (let im of images || []) {
		let where = im.folder === "shared" ? "the shared folder" : "your private folder";
		blocks.push({type: "text", text: `<notice>Preview ${im.number}: ${im.source} in ${where}, as it is now. Only you see this; nothing was posted to the room:</notice>`});
		blocks.push({type: "image", source: {type: "base64", media_type: im.media_type, data: im.data}});
	}
	return blocks;
}

function capitalise(s) {
	return s.charAt(0).toUpperCase() + s.slice(1);
}

function response_text(response) {
	let content = Array.isArray(response.content) ? response.content : [];
	return content.filter(b => b.type === "text").map(b => b.text).join("\n\n");
}

function tool_result_block(tr) {
	let block = {type: "tool_result", tool_use_id: tr.tool_use_id, content: tr.content};
	if (tr.is_error) {
		block.is_error = true;
	}
	return block;
}

module.exports = {new_room, TOOLS, CALL_HOST_TOOL, MAX_IMAGES, MAX_RENDERS, MAX_PREVIEWS, MAX_ZOOMS, MAX_LIBRARY_OPENS};

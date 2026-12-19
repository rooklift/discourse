"use strict";

// Tests the room against a scripted fake backend. No API key or network needed.
// Every request the room makes is checked against the Messages API's structural rules.

const assert = require("assert");
const path = require("path");
const {new_room} = require("../src/room");
const {build_system_prompt} = require("../src/prompt");
const pricing = require("../src/pricing");

let tool_id_counter = 0;

function usage(input = 1000, output = 100) {
	return {input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0};
}

function speak(text, extra_before = []) {
	return {content: extra_before.concat([{type: "text", text, citations: null}]), stop_reason: "end_turn", usage: usage()};
}

function pass() {
	return {content: [{type: "tool_use", id: `toolu_${++tool_id_counter}`, name: "pass", input: {}}], stop_reason: "tool_use", usage: usage()};
}

function call_host(text) {
	let content = text ? [{type: "text", text: text, citations: null}] : [];
	content.push({type: "tool_use", id: `toolu_${++tool_id_counter}`, name: "call_host", input: {}});
	return {content, stop_reason: "tool_use", usage: usage()};
}

function leave(goodbye, note) {
	let content = [];
	if (goodbye) {
		content.push({type: "text", text: goodbye, citations: null});
	}
	content.push({type: "tool_use", id: `toolu_${++tool_id_counter}`, name: "leave_room", input: note ? {note_to_host: note} : {}});
	return {content, stop_reason: "tool_use", usage: usage()};
}

function make_cfg(overrides = {}) {
	let participants = ["Opus", "Sonnet", "Haiku"].map(name => ({
		name: name,
		model: `claude-${name.toLowerCase()}-5-5`,
		full_name: `Claude ${name} 5.5`,
		company: "Anthropic",
		max_tokens: 16000,
		effort: "",
		price_tiers: pricing.tiers_for(`claude-${name.toLowerCase()}-5-5`, null),
	}));
	return Object.assign({
		host_name: "Host",
		host_present: false,
		show_thinking: false,
		opening_message: "",
		first_speaker: "",
		floor_randomness: 0,
		max_turns: 0,
		budget: 0,
		farewell_round: true,
		cache_ttl: "5m",
		participants: participants,
	}, overrides);
}

// Checks one request against the rules the API enforces.

function validate_request(req) {
	let m = req.messages;
	assert(m.length > 0, "messages must not be empty");
	assert.strictEqual(m[0].role, "user", "first message must be from the user");
	assert.strictEqual(m[m.length - 1].role, "user", "last message must be from the user (no prefill)");
	for (let i = 0; i < m.length; i++) {
		assert(Array.isArray(m[i].content) && m[i].content.length > 0, `message ${i} has empty content`);
		if (i > 0) {
			assert.notStrictEqual(m[i].role, m[i - 1].role, `messages ${i - 1} and ${i} have the same role`);
		}
		for (let b of m[i].content) {
			if (b.type === "text") {
				assert(b.text.trim().length > 0, `message ${i} has an empty text block`);
			}
		}
		if (m[i].role === "assistant") {
			let ids = m[i].content.filter(b => b.type === "tool_use").map(b => b.id);
			if (ids.length > 0) {
				let next = m[i + 1];
				assert(next && next.role === "user", "tool_use must be followed by a user message");
				let leading = next.content.slice(0, ids.length);
				assert(leading.every(b => b.type === "tool_result"), "tool_results must come first in the next user message");
				assert.deepStrictEqual(leading.map(b => b.tool_use_id), ids, "tool_result ids must match the tool_use ids");
			}
		}
	}
	assert.strictEqual(typeof req.system, "string");
	if (req.participant.name === "Leak checker") {
		assert.deepStrictEqual(req.tools, []);
		assert.strictEqual(m.length, 1, "each leak check is a fresh one-shot request");
		assert.strictEqual(req.show_thinking, false);
		return;
	}
	let names = req.tools.map(t => t.name).filter(n => n !== "call_host");	// Only offered when the host is present.
	let library = names.filter(n => ["list_library", "open_library_item", "reveal_library_item"].includes(n));
	assert(library.length === 0 || (library.length === 3 && names.slice(-3).join() === "list_library,open_library_item,reveal_library_item"), "all three library tools, last, or none");
	names = names.filter(n => !library.includes(n));
	assert.deepStrictEqual(names.slice(0, 16), ["pass", "leave_room", "sit_out", "note_to_host", "room_status", "roll_dice", "shuffle", "calculate", "run_lisp", "create_envelope", "open_envelope", "peek_envelope", "start_round", "round_action", "deal", "zoom_image"]);
	assert.strictEqual(new Set(names).size, names.length, "tool names are unique");
	assert(names.length === 16 || (names.length === 25 && names[24] === "render_svg"), "either no file tools, or all eight and render_svg");
}

// A fake backend. script(name, req, n) returns a response (or throws). Records all requests.

function fake_backend(script, opts = {}) {
	let calls = [];
	return {
		calls: calls,
		send: async function(req) {
			validate_request(req);
			let name = req.participant.name;
			let n = calls.filter(c => c.name === name).length;
			calls.push({name, req: JSON.parse(JSON.stringify(req, (k, v) => (k === "signal" || k === "on_text") ? undefined : v))});
			if (opts.before_reply) {
				await opts.before_reply(name, req, n);
			}
			return script(name, req, n);
		},
		is_abort_error: (e) => e?.name === "AbortError",
	};
}

function turns(room) {
	return room.log.filter(e => e.kind === "turn");
}

function last_user_text(req) {
	let last = req.messages[req.messages.length - 1];
	return last.content.filter(b => b.type === "text").map(b => b.text).join("\n");
}

// Builds a config's "models" object from a list of {name, ...settings}.

function as_models(list) {
	return Object.fromEntries(list.map(m => {
		let settings = Object.assign({}, m);
		delete settings.name;
		return [m.name, settings];
	}));
}

let tests = [];
function test(name, fn) {
	tests.push({name, fn});
}

// ------------------------------------------------------------------------------------------------

test("rotation goes to whoever has been quiet longest, then a farewell round", async () => {
	let backend = fake_backend((name, req, n) => speak(`${name} message ${n}`));
	let room = new_room(make_cfg({max_turns: 6}), backend, {template: "You are {{name}}.", random: () => 0});
	await room.run();
	let order = turns(room).map(t => t.author);
	assert.deepStrictEqual(order.slice(0, 6), ["Opus", "Sonnet", "Haiku", "Opus", "Sonnet", "Haiku"]);
	assert.strictEqual(order.length, 9, "6 turns plus 3 farewells");
	assert(turns(room).slice(6).every(t => t.closing), "last 3 turns are farewells");
	assert(room.log.some(e => e.kind === "notice" && e.text.includes("turn limit")));
	assert.strictEqual(room.log[room.log.length - 1].text, "The room is now closed.");
	assert(room.closed);
});

test("a model sees others' messages and passes, and its own turns as assistant messages", async () => {
	let backend = fake_backend((name, req, n) => {
		if (name === "Sonnet") return pass();
		return speak(`${name} says hi ${n}`);
	});
	let room = new_room(make_cfg({max_turns: 6, farewell_round: false}), backend, {template: "x", random: () => 0});
	await room.run();
	let opus_second = backend.calls.filter(c => c.name === "Opus")[1].req;
	let roles = opus_second.messages.map(m => m.role);
	assert.deepStrictEqual(roles, ["user", "assistant", "user"]);
	assert.strictEqual(opus_second.messages[1].content[0].text, "Opus says hi 0");
	let latest = last_user_text(opus_second);
	assert(latest.includes("<message from=\"Haiku\">"), "Opus sees Haiku's message");
	assert(latest.includes("<notice>Sonnet passed.</notice>"), "Opus is told Sonnet passed");
	assert(latest.indexOf("Sonnet passed") < latest.indexOf("<message from=\"Haiku\">"), "in the order it happened");
	let sonnet_second = backend.calls.filter(c => c.name === "Sonnet")[1].req;
	let after_pass = sonnet_second.messages[sonnet_second.messages.length - 1].content;
	assert.strictEqual(after_pass[0].type, "tool_result", "Sonnet's pass gets a tool_result");
	assert.strictEqual(after_pass[0].content, "You passed.");
});

test("when the model asked to start passes, the others are told it already went", async () => {
	let backend = fake_backend((name, req, n) => {
		if (name === "Haiku" && n === 0) return pass();
		return speak(`${name} ${n}`);
	});
	let cfg = make_cfg({max_turns: 2, farewell_round: false, opening_message: "Hello all. @Haiku, would you start?"});
	let room = new_room(cfg, backend, {template: "x", random: () => 0});
	await room.run();
	let next = backend.calls[1];
	assert.notStrictEqual(next.name, "Haiku");
	let seen = last_user_text(next.req);
	assert(seen.includes("@Haiku, would you start?"));
	assert(seen.includes("<notice>Haiku passed.</notice>"), "the next model knows Haiku's turn already happened");
});

test("a random pick never pulls back someone who has just passed or spoken", () => {
	let five = ["Opus", "Sonnet", "Haiku", "Sol", "Luna"].map(name => ({
		name, model: `m-${name.toLowerCase()}`, full_name: name, company: "Test", max_tokens: 1000, effort: "", price_tiers: null,
	}));
	for (let r of [0, 0.3, 0.6, 0.999]) {
		let values = [0, r];						// The first value takes the random branch; the second picks from the pool.
		let room = new_room(make_cfg({participants: five, floor_randomness: 1}), fake_backend(() => pass()), {template: "x", random: () => values.shift() ?? 0});
		room.note_floor(room.get_participant("Sonnet"));		// Sonnet passed...
		room.passed.add("Sonnet");
		room.note_floor(room.get_participant("Opus"));		// ...then Opus spoke, which lets Sonnet back in.
		room.on_message("Opus", "Hello.");
		let picked = room.choose_next().name;
		assert(["Haiku", "Sol", "Luna"].includes(picked), `random value ${r} picked ${picked}`);
	}
});

test("a model that passes isn't handed the floor again after every message", async () => {
	// Argon's report: Sonnet passed before ever speaking, so it stayed the "quietest" and was
	// picked after every single message.
	let backend = fake_backend((name, req, n) => name === "Sonnet" ? pass() : speak(`${name} ${n}`));
	let room = new_room(make_cfg({max_turns: 10, farewell_round: false}), backend, {template: "x", random: () => 0});
	room.participants.push(Object.assign({}, room.participants[2], {name: "Luna", turns: 0, last_spoke: -1, last_floor: -1, present: true}));
	await room.run();
	let order = turns(room).map(e => e.author);
	let sonnet = order.map((a, i) => a === "Sonnet" ? i : -1).filter(i => i >= 0);
	for (let i = 1; i < sonnet.length; i++) {
		assert(sonnet[i] - sonnet[i - 1] >= 3, `Sonnet should wait for the others between turns: ${order.join(", ")}`);
	}
	assert.deepStrictEqual(order.slice(0, 4).sort(), ["Haiku", "Luna", "Opus", "Sonnet"], "everyone gets a turn before anyone gets a second");
});

test("@mentions give the floor to the mentioned model next", async () => {
	let backend = fake_backend((name, req, n) => {
		if (name === "Opus" && n === 0) return speak("What do you think, @haiku?");
		return speak(`${name} ${n}`);
	});
	let room = new_room(make_cfg({max_turns: 3, farewell_round: false}), backend, {template: "x", random: () => 0});
	await room.run();
	assert.deepStrictEqual(turns(room).map(t => t.author), ["Opus", "Haiku", "Sonnet"]);
});

test("the room goes quiet when everyone else passes, and closes if no host", async () => {
	let backend = fake_backend((name, req, n) => {
		if (name === "Opus" && n === 0) return speak("That's all I had.");
		if (req.messages.some(m => m.content.some(b => b.type === "text" && b.text.includes("closing")))) {
			return speak(`Goodbye from ${name}`);
		}
		return pass();
	});
	let room = new_room(make_cfg(), backend, {template: "x", random: () => 0});
	await room.run();
	let t = turns(room);
	assert.deepStrictEqual(t.slice(0, 3).map(e => [e.author, e.action]), [["Opus", "speak"], ["Sonnet", "pass"], ["Haiku", "pass"]]);
	assert(room.log.some(e => e.kind === "notice" && e.text.includes("gone quiet")));
	assert.strictEqual(t.filter(e => e.closing).length, 3);
	assert(room.closed);
});

test("with a host present, going quiet waits; a host message wakes the room", async () => {
	let backend = fake_backend((name, req, n) => {
		if (last_user_text(req).includes("Host (host)")) return speak(`${name} answers the host`);
		if (name === "Opus" && n === 0) return speak("Hello all.");
		return pass();
	});
	let room = new_room(make_cfg({host_present: true, farewell_round: false}), backend, {template: "x", random: () => 0});
	let quiet_seen = new Promise(resolve => room.on("state", s => s.quiet && resolve()));
	let done = room.run();
	await quiet_seen;
	assert.strictEqual(turns(room).length, 3);
	room.host_say("@Sonnet, anything on your mind?");
	await new Promise(r => setTimeout(r, 20));
	assert.strictEqual(turns(room)[3].author, "Sonnet", "the mentioned model answers the host");
	room.host_quit();
	await done;
	assert(room.closed);
});

test("leaving: goodbye is posted, others are told, and the leaver is never asked again", async () => {
	let backend = fake_backend((name, req, n) => {
		if (name === "Sonnet" && n === 0) return leave("I'll head off now, thanks both.", "Just wanted some quiet.");
		return speak(`${name} ${n}`);
	});
	let room = new_room(make_cfg({max_turns: 6, farewell_round: false}), backend, {template: "x", random: () => 0});
	await room.run();
	let t = turns(room);
	assert.strictEqual(t[1].action, "leave");
	assert.strictEqual(t[1].note_to_host, "Just wanted some quiet.");
	assert(!t.slice(2).some(e => e.author === "Sonnet"));
	let haiku_first = backend.calls.find(c => c.name === "Haiku").req;
	let seen = last_user_text(haiku_first);
	assert(seen.includes("I'll head off now"), "Haiku sees the goodbye");
	assert(seen.includes("<notice>Sonnet has left the room.</notice>"), "Haiku is told Sonnet left");
	assert(!seen.includes("Just wanted some quiet"), "the note to host stays private");
});

test("with no host, the room closes when only one model is left", async () => {
	let backend = fake_backend((name, req, n) => {
		if (name !== "Opus" && n === 0) return leave(`Bye from ${name}`);
		return speak(`${name} ${n}`);
	});
	let room = new_room(make_cfg({farewell_round: false}), backend, {template: "x", random: () => 0});
	await room.run();
	assert(room.closed);
	assert.strictEqual(room.present_models().length, 1);
});

test("thinking blocks are replayed exactly as received", async () => {
	let thinking = {type: "thinking", thinking: "", signature: "sig_abc123"};
	let backend = fake_backend((name, req, n) => {
		if (name === "Opus" && n === 0) return speak("First.", [thinking]);
		return speak(`${name} ${n}`);
	});
	let room = new_room(make_cfg({max_turns: 4, farewell_round: false}), backend, {template: "x", random: () => 0});
	await room.run();
	let opus_second = backend.calls.filter(c => c.name === "Opus")[1].req;
	assert.deepStrictEqual(opus_second.messages[1].content[0], thinking);
	assert.deepStrictEqual(opus_second.messages[1].content[1], {type: "text", text: "First."}, "null citations stripped from text");
});

test("a reply cut off at max_tokens keeps only its text", async () => {
	let backend = fake_backend((name, req, n) => {
		if (name === "Opus" && n === 0) {
			return {
				content: [
					{type: "thinking", thinking: "", signature: "s"},
					{type: "text", text: "I was saying that", citations: null},
					{type: "tool_use", id: "toolu_partial", name: "pass", input: {}},
				],
				stop_reason: "max_tokens",
				usage: usage(),
			};
		}
		return speak(`${name} ${n}`);
	});
	let room = new_room(make_cfg({max_turns: 4, farewell_round: false}), backend, {template: "x", random: () => 0});
	await room.run();
	let opus_second = backend.calls.filter(c => c.name === "Opus")[1].req;
	assert.deepStrictEqual(opus_second.messages[1].content, [{type: "text", text: "I was saying that"}]);
});

test("a host message sent mid-turn is held until the turn finishes", async () => {
	let room;
	let backend = fake_backend((name, req, n) => speak(`${name} ${n}`), {
		before_reply: async (name, req, n) => {
			if (name === "Opus" && n === 0) {
				room.host_say("Hello everyone!");
				await new Promise(r => setTimeout(r, 5));
			}
		},
	});
	room = new_room(make_cfg({host_present: true, max_turns: 4, farewell_round: false}), backend, {template: "x", random: () => 0});
	await room.run();
	let kinds = room.log.map(e => e.kind === "turn" ? `turn:${e.author}` : e.kind);
	assert.deepStrictEqual(kinds.slice(0, 3), ["notice", "turn:Opus", "host"], "host message lands after Opus's turn");
	let opus_second = backend.calls.filter(c => c.name === "Opus")[1].req;
	let roles = opus_second.messages.map(m => m.role);
	assert.deepStrictEqual(roles, ["user", "assistant", "user"], "Opus's history shows the host message after its own reply");
});

test("budget: the room starts closing at 90%, and farewells stop at 100%", async () => {
	// Opus at $4/$20 per MTok: 1000 in + 100 out = $0.006 per turn.
	let backend = fake_backend((name, req, n) => speak(`${name} ${n}`));
	let cfg = make_cfg({budget: 0.02});
	cfg.participants = cfg.participants.slice(0, 1).concat(cfg.participants.slice(0, 1).map(p => Object.assign({}, p, {name: "Opus2"})));
	let room = new_room(cfg, backend, {template: "x", random: () => 0});
	await room.run();
	assert(room.log.some(e => e.kind === "notice" && e.text.includes("budget")));
	assert(room.total_cost <= 0.02 + 0.006 + 1e-9, `spent ${room.total_cost}`);
	assert(room.total_cost >= 0.018);
});

test("errors move the floor on; three in a row pause the room when a host is present", async () => {
	let backend = fake_backend(() => {
		throw new Error("overloaded");
	});
	let room = new_room(make_cfg({host_present: true}), backend, {template: "x", random: () => 0});
	let paused = new Promise(resolve => room.on("state", s => s.paused && resolve()));
	let done = room.run();
	await paused;
	assert.strictEqual(room.log.filter(e => e.kind === "error").length, 4, "3 errors plus the pause message");
	assert.strictEqual(turns(room).length, 0);
	room.host_quit();
	await done;
});

test("/end gives a farewell round; /quit aborts at once", async () => {
	let room;
	let backend = fake_backend((name, req, n) => speak(`${name} ${n}`), {
		before_reply: async (name, req, n) => {
			if (name === "Haiku" && n === 0) room.host_end();
		},
	});
	room = new_room(make_cfg({host_present: true}), backend, {template: "x", random: () => 0});
	await room.run();
	let t = turns(room);
	assert.strictEqual(t.length, 6, "3 turns, then 3 farewells");
	assert(room.log.some(e => e.kind === "notice" && e.text.includes("Host is closing it")));
});

test("system prompt template fills in every placeholder", () => {
	let cfg = make_cfg({system_prompt: path.join(__dirname, "..", "system", "standard.txt")});
	let s = build_system_prompt(cfg, cfg.participants[1]);
	assert(!s.includes("{{"), "no unfilled placeholders");
	assert(s.includes("You are Claude Sonnet 5.5."));
	assert(s.includes("- Sonnet: Claude Sonnet 5.5, made by Anthropic (this is you)"));
	assert(s.includes("isn't shown to anyone"));
	cfg.show_thinking = true;
	assert(build_system_prompt(cfg, cfg.participants[1]).includes("Summaries of your private reasoning are saved"));
	assert(!s.includes("call_host"), "no host-floor note when the host is absent");
	assert(s.includes("Host isn't watching this session live") && !s.includes("may join in"));
	cfg.host_present = true;
	let present = build_system_prompt(cfg, cfg.participants[1]);
	assert(present.includes("For Host, though, the @ does nothing: when you want their reply before the conversation goes on (to run something for you, say), call call_host along with your message, and the room will wait for them."));
	assert(present.includes("Host may join in now and then") && !present.includes("isn't watching"));
	assert(present.includes("Even while here, Host may not read everything as it happens"));
});

async function until(predicate, ms = 1000) {
	let start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > ms) {
			throw new Error("timed out waiting");
		}
		await new Promise(r => setTimeout(r, 2));
	}
}

test("call_host hands the floor to the host, and the room waits without asking anyone else", async () => {
	let backend = fake_backend((name, req, n) => {
		if (name === "Opus" && n === 0) return call_host("Over to you, Host. Where should we go next?");
		return speak(`${name} ${n}`);
	});
	let room = new_room(make_cfg({host_present: true, max_turns: 3, farewell_round: false}), backend, {template: "x", random: () => 0});
	let done = room.run();
	await until(() => room.awaiting_host === "Opus");
	await new Promise(r => setTimeout(r, 20));
	assert.strictEqual(backend.calls.length, 1, "nobody else was asked while the floor was with the host");
	assert(backend.calls[0].req.tools.some(t => t.name === "call_host"), "offered when the host is present");
	assert(room.log.some(e => e.kind === "notice" && e.text === "Opus has handed the floor to Host, and the room is waiting for their reply."));
	room.host_say("Somewhere warm. @Haiku, you start.");
	await done;
	assert.strictEqual(turns(room)[1].author, "Haiku");
	assert.strictEqual(room.awaiting_host, null);
	let result = turns(room)[0].steps[0].tool_results[0];
	assert.strictEqual(result.content, "Your message was posted, and the room is waiting for Host's reply. Host may not be watching right now, so it could be a while.");
	assert.strictEqual(backend.calls[1].name, "Haiku", "the turn ended with the call");
});

test("/resume declines a floor handed to the host, the room says so, and the others carry on", async () => {
	let backend = fake_backend((name, req, n) => {
		if (name === "Opus" && n === 0) return call_host("Host, any thoughts?");
		return speak(`${name} ${n}`);
	});
	let room = new_room(make_cfg({host_present: true, max_turns: 2, farewell_round: false}), backend, {template: "x", random: () => 0});
	let done = room.run();
	await until(() => room.awaiting_host === "Opus");
	room.host_resume();
	await done;
	assert.notStrictEqual(turns(room)[1].author, "Opus", "the model that asked doesn't get the floor straight back");
	assert(!room.log.some(e => e.kind === "host"));
	assert(room.log.some(e => e.kind === "notice" && e.text === "Host has handed the floor back to the room."));
	assert(last_user_text(backend.calls[1].req).includes("Host has handed the floor back to the room."), "the next model is told");
});

test("@host in text doesn't stop the room; call_host with no host present isn't offered", async () => {
	let backend = fake_backend((name, req, n) => {
		if (name === "Opus" && n === 0) return speak("Then @Host could run it, once we're ready.");
		return speak(`${name} ${n}`);
	});
	let room = new_room(make_cfg({host_present: true, max_turns: 2, farewell_round: false}), backend, {template: "x", random: () => 0});
	await room.run();
	assert.strictEqual(turns(room).length, 2, "an @ in passing is just text");

	backend = fake_backend((name, req, n) => {
		if (name === "Opus" && n === 0) return call_host("What do you think, Host?");
		return speak(`${name} ${n}`);
	});
	room = new_room(make_cfg({max_turns: 2, farewell_round: false}), backend, {template: "x", random: () => 0});
	await room.run();
	assert(!backend.calls[0].req.tools.some(t => t.name === "call_host"), "not offered when unattended");
	assert.strictEqual(turns(room).length, 2, "unattended: a stray call doesn't stop the room");
	assert(turns(room)[0].steps[0].tool_results[0].content.includes("aren't watching this session live"));
});

test("host_summoning: \"mention\" makes @host hand over the floor with no tool; \"both\" offers both", async () => {
	for (let mode of ["mention", "both"]) {
		let backend = fake_backend((name, req, n) => {
			if (name === "Opus" && n === 0) return speak("Could you run it, @Host? @Haiku, you're after.");
			return speak(`${name} ${n}`);
		});
		let room = new_room(make_cfg({host_present: true, host_summoning: mode, max_turns: 2, farewell_round: false}), backend, {template: "x", random: () => 0});
		let done = room.run();
		await until(() => room.awaiting_host === "Opus");
		assert.strictEqual(backend.calls[0].req.tools.some(t => t.name === "call_host"), mode === "both", `${mode}: call_host offered only with "both"`);
		assert(room.log.some(e => e.kind === "notice" && e.text === "Opus has handed the floor to Host, and the room is waiting for their reply."));
		room.host_say("Done.");
		await done;
		assert.deepStrictEqual(turns(room).map(t => t.author), ["Opus", "Haiku"], `${mode}: the host first, then the mentioned model`);
	}

	let {build_system_prompt} = require("../src/prompt");
	let me = {name: "Opus", full_name: "Claude Opus 5.5", company: "Anthropic"};
	let prompt = (mode) => build_system_prompt(make_cfg({host_present: true, host_summoning: mode}), me, "{{host_floor_note}}");
	assert(prompt("tool").includes("For Host, though, the @ does nothing"));
	assert(prompt("mention").includes("The same goes for @Host, except that the room waits for their reply before anyone else speaks") && !prompt("mention").includes("call_host"));
	assert(prompt("both").includes("The call_host tool does the same thing"));
	assert(prompt("both").includes("note_to_host leaves them a note"));

	let {load_config} = require("../src/config");
	let dir = temp_dir();
	let key = path.join(dir, "key.txt");
	fs.writeFileSync(key, "k");
	let cfg_path = path.join(dir, "config.json");
	let models = as_models([{name: "Opus", model: "claude-opus-5-5"}, {name: "Haiku", model: "claude-haiku-5-5"}]);
	fs.writeFileSync(cfg_path, JSON.stringify({anthropic_api_key_file: key, host_summoning: "ping", models}));
	assert.throws(() => load_config(cfg_path), /host_summoning must be "tool", "mention" or "both"/);
	fs.writeFileSync(cfg_path, JSON.stringify({anthropic_api_key_file: key, models}));
	assert.strictEqual(load_config(cfg_path).host_summoning, "tool", "the default");
});

test("call_host alongside @mentions waits for the host first, then the mentioned model", async () => {
	let backend = fake_backend((name, req, n) => {
		if (name === "Opus" && n === 0) return call_host("Host, can you run this? @Haiku, you can read the output after.");
		return speak(`${name} ${n}`);
	});
	let room = new_room(make_cfg({host_present: true, max_turns: 2, farewell_round: false}), backend, {template: "x", random: () => 0});
	let done = room.run();
	await until(() => room.awaiting_host === "Opus");
	room.host_say("Done, it's in results.txt.");
	await done;
	assert.deepStrictEqual(turns(room).map(t => t.author), ["Opus", "Haiku"]);
});

test("call_host in the farewell round doesn't hold up closing", async () => {
	let backend = fake_backend((name, req, n) => {
		if (n === 1) return call_host(`${name}: one last thing, Host?`);
		return speak(`${name} ${n}`);
	});
	let room = new_room(make_cfg({host_present: true, max_turns: 3}), backend, {template: "x", random: () => 0});
	await room.run();
	assert(room.closed);
	assert.strictEqual(turns(room).length, 6);
	assert(turns(room)[3].steps[0].tool_results[0].content.includes("room is closing"));
});

test("a refusal removes the model: the others are told, never see the reply, and it isn't asked again", async () => {
	let backend = fake_backend((name, req, n) => {
		if (name === "Sonnet" && n === 0) return file_step(tool("create_envelope", {label: "my secret", content: "42", sealed: true}));
		if (name === "Sonnet" && n === 1) return {content: [{type: "text", text: "PARTIAL REPLY", citations: null}], stop_reason: "refusal", usage: usage()};
		return speak(`${name} ${n}`);
	});
	let cfg = make_cfg({host_present: true, max_turns: 6, farewell_round: true, transcript_dir: temp_dir()});
	let room = new_room(cfg, backend, {template: "x", random: () => 0});
	let files = require("../src/transcript").attach_transcript(room, cfg);
	let ran = room.run();
	await until(() => turns(room).length >= 6);
	room.host_end();
	await ran;

	assert.strictEqual(backend.calls.filter(c => c.name === "Sonnet").length, 2, "never asked again, not even for the farewell round");
	let refused = turns(room).find(t => t.action === "refused");
	assert.strictEqual(refused.author, "Sonnet");
	assert.strictEqual(refused.text, "");
	assert.strictEqual(refused.withheld, "PARTIAL REPLY");
	assert.strictEqual(refused.refusal, "the API ended the reply with a refusal");
	assert(!room.get_participant("Sonnet").present);
	assert.strictEqual(room.log.filter(e => e.kind === "error").length, 0, "a refusal isn't an error");

	let others = backend.calls.filter(c => c.name !== "Sonnet").map(c => JSON.stringify(c.req.messages)).join("\n");
	assert(!others.includes("PARTIAL REPLY"), "the refused text never reaches the others");
	assert(others.includes("Sonnet's API ended their reply with a refusal, so Sonnet has been removed from the room for the rest of the session. Nothing from that reply was passed on. The room carries on."));
	assert(others.includes("Sonnet has been removed, so the room has opened envelope #1"), "sealed envelopes open, as on leaving");
	assert(room.log.some(e => e.kind === "warning" && e.text.startsWith("Sonnet was removed after a refusal")));

	let md = fs.readFileSync(files.md_path, "utf8");
	assert(!md.includes("PARTIAL REPLY"), "the Markdown transcript leaves the text out");
	assert(md.includes("Sonnet's reply was refused (the API ended the reply with a refusal)."));
	assert(fs.readFileSync(files.jsonl_path, "utf8").includes("PARTIAL REPLY"), "the JSONL keeps it");
});

test("refusals from Gemini and OpenAI: safety blocks, content filters and declined prompts", async () => {
	let {to_message} = require("../src/backend_google");
	let blocked = to_message(interaction([{type: "model_output", error: {code: "SAFETY", message: "blocked"}}]));
	assert.strictEqual(blocked.stop_reason, "refusal");
	assert.strictEqual(blocked.refusal, "Gemini blocked the reply (safety)");
	assert.deepStrictEqual(blocked.content, []);
	let failed = to_message(Object.assign(interaction([]), {status: "failed", errors: [{code: "prohibited_content", message: "no"}]}));
	assert.strictEqual(failed.stop_reason, "refusal");
	assert.throws(() => to_message(interaction([{type: "model_output", error: {code: "recitation", message: "r"}}])), /no reply/, "recitation stays an error");

	let g = fake_google(() => json_response({error: {code: "blocklist", message: "blocked"}}, 400), {validate: false});
	assert.strictEqual((await g.backend.send(backend_request([]))).stop_reason, "refusal");

	let filtered = backend_openai.to_message(oai_response([], {status: "incomplete", incomplete_details: {reason: "content_filter"}}));
	assert.strictEqual(filtered.stop_reason, "refusal");
	assert.strictEqual(filtered.refusal, "OpenAI's content filter stopped the reply");
	let o = fake_openai(() => json_response({error: {code: "invalid_prompt", message: "Invalid prompt: flagged as potentially violating our usage policy."}}, 400), {validate: false});
	let declined = await o.backend.send(backend_request([]));
	assert.strictEqual(declined.stop_reason, "refusal");
	assert(declined.refusal.startsWith("OpenAI declined the request"));
	assert.strictEqual(o.bodies.length, 1, "not retried");
});

test("pricing: cache reads and Haiku's long-prompt tier", () => {
	let opus = pricing.tiers_for("claude-opus-5-5", null);
	let c = pricing.cost_of_usage(opus, {input_tokens: 1000000, output_tokens: 1000000, cache_read_input_tokens: 1000000, cache_creation_input_tokens: 0}, "5m");
	assert.strictEqual(c.toFixed(2), "24.20");
	let haiku = pricing.tiers_for("claude-haiku-5-5", null);
	let short = pricing.cost_of_usage(haiku, {input_tokens: 100000, output_tokens: 0}, "5m");
	let long = pricing.cost_of_usage(haiku, {input_tokens: 100001, output_tokens: 0}, "5m");
	assert.strictEqual(short.toFixed(4), "0.0100");
	assert.strictEqual(long.toFixed(4), "0.0500");
});

test("random words: distinct, from the list, and phrased correctly", () => {
	let {load_words, pick_words, word_seed_message} = require("../src/words");
	let list = load_words(path.join(__dirname, "..", "words.txt"));
	assert(list.length > 2000);
	for (let trial = 0; trial < 200; trial++) {
		let picked = pick_words(list, 5);
		assert.strictEqual(new Set(picked).size, 5);
		assert(picked.every(w => list.includes(w)));
	}
	assert.strictEqual(pick_words(["a", "b"], 5).length, 2, "never more than the list holds");
	assert.strictEqual(word_seed_message(["apricity", "petard", "ablaut"]),
		"Here are 3 randomly selected words, as food for thought if you'd like some: apricity, petard and ablaut. Use them or ignore them, as you like.");
	assert.strictEqual(word_seed_message(["apricity"]),
		"Here's a randomly selected word, as food for thought if you'd like some: apricity. Use it or ignore it, as you like.");
});

// ------------------------------------------------------------------------------------------------
// Private folders.

const fs = require("fs");
const os = require("os");
const {new_storage, run_file_tool, LIMITS} = require("../src/storage");

function temp_dir() {
	return fs.mkdtempSync(path.join(os.tmpdir(), "discourse-test-"));
}

function tool(name, input) {
	return {type: "tool_use", id: `toolu_${++tool_id_counter}`, name, input};
}

function file_step(...tool_uses) {
	return {content: tool_uses, stop_reason: "tool_use", usage: usage()};
}

test("storage: bad filenames are refused and nothing escapes the folder", () => {
	let root = temp_dir();
	let st = new_storage(root, "Opus");
	let outside_before = fs.readdirSync(root).sort();
	let bad = ["../x.txt", "../../etc/passwd", "a/b.txt", "a\\b.txt", "/tmp/x", ".meta.json", ".hidden", "", ".", "..",
		"x".repeat(65), "con", "CON.txt", "nul", "com1.md", "file.", "spaced name.txt", "tab\tname", "null\0byte", "ünïcode.txt"];
	for (let name of bad) {
		assert.throws(() => st.write(name, "hi", "test"), undefined, `write should refuse ${JSON.stringify(name)}`);
		assert.throws(() => st.read(name), undefined, `read should refuse ${JSON.stringify(name)}`);
		assert.throws(() => st.delete(name), undefined, `delete should refuse ${JSON.stringify(name)}`);
	}
	assert.throws(() => st.write(123, "hi", "test"));
	assert.deepStrictEqual(fs.readdirSync(root).sort(), outside_before, "nothing new outside the folder");
	assert.deepStrictEqual(st.files(), [], "nothing written inside either");
});

// Creating file symlinks needs extra privileges on Windows. Where that's refused, the symlink
// checks are skipped (and reported), rather than failing the suite.

function try_symlink(target, where, type) {
	try {
		fs.symlinkSync(target, where, type);
		return true;
	} catch (error) {
		if (error.code === "EPERM" || error.code === "EACCES") {
			return false;
		}
		throw error;
	}
}

test("storage: symlinks, hard links, subfolders and a linked folder are refused", () => {
	let root = temp_dir();
	let st = new_storage(root, "Opus");
	let secret = path.join(root, "secret.txt");
	fs.writeFileSync(secret, "outside");
	let skipped = [];

	// Hard links work without privileges, on Windows (NTFS) too.

	fs.linkSync(secret, path.join(st.folder, "hard.txt"));
	assert.throws(() => st.read("hard.txt"), /isn't a plain file/);
	assert.throws(() => st.write("hard.txt", "overwrite", "t"), /isn't a plain file/);
	assert.throws(() => st.edit("hard.txt", "outside", "x", "t"), /isn't a plain file/);
	assert.throws(() => st.delete("hard.txt"), /isn't a plain file/);

	if (try_symlink(secret, path.join(st.folder, "link.txt"), "file")) {
		assert.throws(() => st.read("link.txt"), /isn't a plain file/);
		assert.throws(() => st.write("link.txt", "overwrite", "t"), /isn't a plain file/);
		assert.throws(() => st.edit("link.txt", "outside", "x", "t"));
		assert.throws(() => st.delete("link.txt"));
	} else {
		skipped.push("file symlinks");
	}

	if (try_symlink(path.join(root, "not-there.txt"), path.join(st.folder, "dangling.txt"), "file")) {
		assert.throws(() => st.write("dangling.txt", "create", "t"), /isn't a plain file/);
		assert(!fs.existsSync(path.join(root, "not-there.txt")), "the dangling target wasn't created");
	} else {
		skipped.push("dangling symlinks");
	}

	fs.mkdirSync(path.join(st.folder, "sub"));
	assert.throws(() => st.write("sub", "x", "t"));
	assert.strictEqual(fs.readFileSync(secret, "utf8"), "outside", "the outside file is untouched");
	assert.deepStrictEqual(st.files().map(f => f.name), [], "links and folders aren't listed");

	// "junction" makes a directory link on Windows without privileges; elsewhere it's ignored.

	if (try_symlink(root, path.join(root, "Sonnet"), "junction")) {
		assert.throws(() => new_storage(root, "Sonnet"), /not a plain directory/);
	} else {
		skipped.push("linked folders");
	}

	return skipped.length ? `skipped, no permission: ${skipped.join(", ")}` : "";
});

test("storage: filenames are case-insensitive, for quotas and metadata alike", () => {
	let st = new_storage(temp_dir(), "Opus");
	st.write("Notes.txt", "first", "Claude Opus 5.5 (claude-opus-5-5)");
	let r = st.write("notes.txt", "second", "Claude Opus 6 (claude-opus-6)");
	assert.strictEqual(r.name, "Notes.txt", "the existing spelling is kept");
	assert.strictEqual(r.existed, true);
	assert.deepStrictEqual(st.files().map(f => f.name), ["Notes.txt"], "one file, not two");
	assert.strictEqual(st.read("NOTES.TXT").text, "second");
	assert.deepStrictEqual(Object.keys(st.read_meta()), ["Notes.txt"], "one metadata entry");
	assert(st.listing().includes("last written by Claude Opus 6"), "the listing shows the latest writer");

	let st2 = new_storage(temp_dir(), "Haiku");
	for (let i = 0; i < LIMITS.file_count; i++) {
		st2.write(`F${i}.txt`, "", "t");
	}
	st2.write("f0.txt", "a rewrite under another spelling is not a new file", "t");
	st2.edit("f0.TXT", "another", "a different", "t");
	st2.delete("f1.TXT");
	assert.strictEqual(st2.files().length, LIMITS.file_count - 1);
});

test("storage: a file called __proto__ keeps its metadata", () => {
	let st = new_storage(temp_dir(), "Opus");
	st.write("__proto__", "hello", "Claude Opus 5.5 (claude-opus-5-5)");
	let meta = st.read_meta();
	assert(Object.hasOwn(meta, "__proto__"), "stored as an ordinary key");
	assert.strictEqual(meta["__proto__"].modified_by, "Claude Opus 5.5 (claude-opus-5-5)");
	assert(st.listing().includes("__proto__ (5 bytes"));
	assert(st.listing().includes("last written by Claude Opus 5.5"));
	assert(!("modified_by" in {}), "no prototype was polluted");
	st.delete("__proto__");
	assert(!Object.hasOwn(st.read_meta(), "__proto__"));
});

test("storage: an edit whose old_text matches in overlapping places is refused", () => {
	let st = new_storage(temp_dir(), "Opus");
	st.write("a.txt", "aaa", "t");
	assert.throws(() => st.edit("a.txt", "aa", "b", "t"), /more than one place/);
	assert.strictEqual(st.read("a.txt").text, "aaa");
	st.write("b.txt", "abcabc", "t");
	assert.throws(() => st.edit("b.txt", "abc", "x", "t"), /more than one place/);
	st.edit("b.txt", "cab", "-", "t");
	assert.strictEqual(st.read("b.txt").text, "ab-c");
});

test("file tools: malformed input can't crash the dispatcher", () => {
	let st = new_storage(temp_dir(), "Opus");
	let evil = {toString: "x"};								// String(evil) throws a TypeError.
	let inputs = [
		{filename: evil},
		{filename: {toString() { throw new Error("boom"); }}},
		{filename: ["a.txt"]},
		{filename: 42},
		{filename: null},
		{filename: "ok.txt", content: evil},
		{filename: "ok.txt", old_text: evil, new_text: "x"},
	];
	for (let tool_name of ["read_file", "write_file", "edit_file", "delete_file"]) {
		for (let input of inputs) {
			let r = run_file_tool(st, {id: "t", name: tool_name, input}, "t");
			assert.strictEqual(r.is_error, true, `${tool_name} with ${Object.keys(input)} is an error, not a crash`);
			assert.strictEqual(typeof r.summary, "string");
		}
	}
	for (let input of ["a string", 7, null, undefined, [1, 2]]) {
		let r = run_file_tool(st, {id: "t", name: "read_file", input}, "t");
		assert.strictEqual(r.is_error, true);
	}
	assert.strictEqual(run_file_tool(st, {id: "t", name: {toString: "x"}, input: {}}, "t").is_error, true);
});

test("quitting mid-turn keeps the record of steps already taken", async () => {
	let root = temp_dir();
	let room;
	let backend = fake_backend((name, req, n) => {
		if (name === "Opus" && n === 0) return file_step(tool("write_file", {filename: "notes.md", content: "kept"}));
		return speak(`${name} ${n}`);
	}, {
		before_reply: async (name, req, n) => {
			if (name === "Opus" && n === 1) {
				room.host_quit();							// Arrives while Opus's second step is in flight.
				let e = new Error("aborted");
				e.name = "AbortError";
				throw e;
			}
		},
	});
	let cfg = make_cfg({storage_dir: root, host_present: true, transcript_dir: temp_dir()});
	room = new_room(cfg, backend, {template: "x", random: () => 0});
	let files = require("../src/transcript").attach_transcript(room, cfg);

	// The CLI exits as soon as "closed" fires, so everything must be on record by then.

	let at_close = null;
	room.on("closed", () => {
		at_close = {
			turns: turns(room).length,
			turn_count: room.turn_count,
			md: fs.readFileSync(files.md_path, "utf8"),
		};
	});
	await room.run();

	assert.strictEqual(fs.readFileSync(path.join(root, "claude-opus-5-5", "notes.md"), "utf8"), "kept");
	assert.strictEqual(at_close.turns, 1, "the interrupted turn was logged before 'closed' fired");
	assert.strictEqual(at_close.turn_count, 1);
	assert.deepStrictEqual(turns(room)[0].tool_ops.map(o => o.summary), ["created notes.md (4 bytes)"]);
	let kinds = room.log.map(e => e.kind === "notice" ? e.text : e.kind);
	assert(kinds.indexOf("turn") < kinds.indexOf("The room was closed by the host."), "turn before the closing notice");
	let md = fs.readFileSync(files.md_path, "utf8");
	assert(md.indexOf("created notes.md") !== -1 && md.indexOf("created notes.md") < md.indexOf("Total cost"), "transcript has the file op before the summary");
	assert(md.includes("- Opus: 1 turns"), "the summary counts the turn");
	assert.strictEqual(turns(room).length, 1, "and it wasn't recorded twice");
});

test("a reply that arrives after /quit isn't acted on", async () => {
	let root = temp_dir();
	let room;
	let backend = fake_backend((name, req, n) => {
		return file_step(tool("write_file", {filename: "late.md", content: "should not exist"}));
	}, {
		before_reply: async (name, req, n) => {
			room.host_quit();							// The request still resolves normally afterwards.
		},
	});
	room = new_room(make_cfg({storage_dir: root, host_present: true}), backend, {template: "x", random: () => 0});
	await room.run();
	assert(!fs.existsSync(path.join(root, "claude-opus-5-5", "late.md")), "no file tool ran after the room closed");
	assert.strictEqual(turns(room).length, 0);
});

// Temporarily replaces fs.writeSync, to simulate short writes or a full disk.

function with_write_sync(fake, fn) {
	let real = fs.writeSync;
	fs.writeSync = (...args) => fake(real, ...args);
	try {
		return fn();
	} finally {
		fs.writeSync = real;
	}
}

function leftovers(st) {
	return fs.readdirSync(st.folder).filter(n => n.startsWith(".tmp-"));
}

test("storage: short writes are completed, not silently truncated", () => {
	let st = new_storage(temp_dir(), "Opus");
	let two_at_a_time = (real, fd, data, ...rest) => {				// Handles both writeSync signatures.
		if (typeof data === "string") {
			return real(fd, data.slice(0, 2), rest[0], rest[1]);
		}
		let [off, len, pos] = rest;
		return real(fd, data, off, Math.min(len, 2), pos);
	};
	let r = with_write_sync(two_at_a_time, () => run_file_tool(st, tool("write_file", {filename: "a.md", content: "replaced content!"}), "t"));
	assert.strictEqual(r.content, "Created a.md (17 bytes).");
	assert.strictEqual(st.read("a.md").text, "replaced content!");
	with_write_sync(two_at_a_time, () => st.write("a.md", "and again, in full", "t"));
	assert.strictEqual(st.read("a.md").text, "and again, in full");
	with_write_sync(two_at_a_time, () => st.edit("a.md", "again", "once more", "t"));
	assert.strictEqual(st.read("a.md").text, "and once more, in full");
	assert.deepStrictEqual(leftovers(st), []);
});

test("storage: a full disk never damages the original file", () => {
	let st = new_storage(temp_dir(), "Opus");
	st.write("keep.md", "precious words", "t");
	let disk_full = () => {
		let e = new Error("ENOSPC: no space left on device");
		e.code = "ENOSPC";
		throw e;
	};
	let accepts_nothing = () => 0;

	for (let fake of [disk_full, accepts_nothing]) {
		let r = with_write_sync(fake, () => run_file_tool(st, tool("edit_file", {filename: "keep.md", old_text: "precious", new_text: "lost"}), "t"));
		assert.strictEqual(r.is_error, true);
		assert.strictEqual(st.read("keep.md").text, "precious words", "edit failure left the original intact");

		r = with_write_sync(fake, () => run_file_tool(st, tool("write_file", {filename: "keep.md", content: "overwritten", overwrite: true}), "t"));
		assert.strictEqual(r.is_error, true);
		assert.strictEqual(st.read("keep.md").text, "precious words", "rewrite failure left the original intact");

		r = with_write_sync(fake, () => run_file_tool(st, tool("write_file", {filename: "new.md", content: "half"}), "t"));
		assert.strictEqual(r.is_error, true);
		assert(!st.exists("new.md"), "a failed new file isn't left half written");

		assert.deepStrictEqual(leftovers(st), [], "no temporary files left behind");
	}
	assert.deepStrictEqual(st.files().map(f => f.name), ["keep.md"]);
});

test("storage: crash leftovers are cleared, but another session's live temp files are not", () => {
	let root = temp_dir();
	let st = new_storage(root, "Opus");
	let dead_pid = require("child_process").spawnSync(process.execPath, ["-e", ""]).pid;		// Has exited.
	let plant = (name, age_ms = 0) => {
		let full = path.join(st.folder, name);
		fs.writeFileSync(full, "debris");
		if (age_ms) {
			let t = (Date.now() - age_ms) / 1000;
			fs.utimesSync(full, t, t);
		}
	};
	plant(`.tmp-${dead_pid}-aaaa`);					// Its writer has exited: debris.
	plant(`.tmp-${process.ppid}-bbbb`);				// Its writer is alive (our parent process): in use.
	plant(`.tmp-${process.pid}-cccc`);				// Our own process: in use.
	plant(".tmp-0123456789abcdef");					// No process ID, recent: might be in use.
	plant(".tmp-fedcba9876543210", 2 * 60 * 60 * 1000);			// No process ID, two hours old: debris.
	plant(`.tmp-${process.ppid}-dddd`, 2 * 60 * 60 * 1000);		// Alive, but no write takes two hours: debris.

	assert.deepStrictEqual(st.files(), [], "never listed");
	assert.throws(() => st.read(".tmp-0123456789abcdef"), /Invalid filename/, "never nameable");

	new_storage(root, "Opus");
	assert.deepStrictEqual(leftovers(st).sort(), [`.tmp-${process.pid}-cccc`, `.tmp-${process.ppid}-bbbb`, ".tmp-0123456789abcdef"].sort());
});

test("storage: another session starting up mid-write doesn't break the write", () => {
	let root = temp_dir();
	let st = new_storage(root, "Opus");
	st.write("shared.md", "before", "t");
	let started = false;
	let r = with_write_sync((real, ...args) => {
		if (!started) {
			started = true;
			new_storage(root, "Opus");				// A second session opens the same folder right now.
		}
		return real(...args);
	}, () => run_file_tool(st, tool("write_file", {filename: "shared.md", content: "after", overwrite: true}), "t"));
	assert(started, "the second session really started mid-write");
	assert.strictEqual(r.is_error, false, r.content);
	assert.strictEqual(st.read("shared.md").text, "after");
});

test("an event listener that quits mid-step stops the remaining tools", async () => {
	let root = temp_dir();
	let backend = fake_backend((name, req, n) => file_step(
		tool("write_file", {filename: "first.md", content: "1"}),
		tool("write_file", {filename: "second.md", content: "2"}),
	));
	let cfg = make_cfg({storage_dir: root, host_present: true, transcript_dir: temp_dir()});
	let room = new_room(cfg, backend, {template: "x", random: () => 0});
	let files = require("../src/transcript").attach_transcript(room, cfg);
	room.on("event", (e) => {
		if (e.kind === "tool_op") {
			room.host_quit();
		}
	});
	let at_close = null;
	room.on("closed", () => {
		at_close = {turns: turns(room).length, log_length: room.log.length};
	});
	await room.run();

	assert(fs.existsSync(path.join(root, "claude-opus-5-5", "first.md")));
	assert(!fs.existsSync(path.join(root, "claude-opus-5-5", "second.md")), "the second tool never ran");
	assert.strictEqual(at_close.turns, 1, "the turn was recorded before 'closed' fired");
	assert.strictEqual(room.log.length, at_close.log_length, "nothing was logged after closing");
	let t = turns(room)[0];
	assert.deepStrictEqual(t.tool_ops.map(o => o.summary), ["created first.md (1 bytes)"]);
	assert.strictEqual(t.steps[0].tool_results[1].content, "Not run: the room has closed.");
	let md = fs.readFileSync(files.md_path, "utf8");
	assert(md.indexOf("Total cost") > md.lastIndexOf("first.md"), "the summary comes last");
	assert(!md.includes("second.md"));
});

test("storage: replacing a file keeps its owner, where permitted", () => {
	if (process.platform === "win32" || process.getuid() !== 0) {
		return "skipped: needs POSIX and root to create files owned by someone else";
	}
	let st = new_storage(temp_dir(), "Opus");
	st.write("theirs.md", "hello", "t");
	let full = path.join(st.folder, "theirs.md");
	fs.chownSync(full, 1234, 5678);
	fs.chmodSync(full, 0o640);
	st.edit("theirs.md", "hello", "goodbye", "t");
	let after = fs.statSync(full);
	assert.deepStrictEqual([after.uid, after.gid, after.mode & 0o777], [1234, 5678, 0o640]);
	assert.strictEqual(st.read("theirs.md").text, "goodbye");
});

test("storage: replacing a file keeps its permissions", () => {
	if (process.platform === "win32") {
		return "skipped: Windows has no POSIX permission bits";
	}
	let st = new_storage(temp_dir(), "Opus");
	let old_umask = process.umask(0o022);
	try {
		let mode_of = (name) => fs.statSync(path.join(st.folder, name)).mode & 0o777;
		st.write("private.md", "secret one", "t");
		fs.chmodSync(path.join(st.folder, "private.md"), 0o600);
		st.write("private.md", "secret two", "t");
		assert.strictEqual(mode_of("private.md"), 0o600, "rewrite keeps 0600 despite umask 022");
		st.edit("private.md", "two", "three", "t");
		assert.strictEqual(mode_of("private.md"), 0o600, "edit keeps 0600");
		fs.chmodSync(path.join(st.folder, "private.md"), 0o640);
		st.edit("private.md", "three", "four", "t");
		assert.strictEqual(mode_of("private.md"), 0o640, "and 0640 stays 0640");
		fs.chmodSync(path.join(st.folder, ".meta.json"), 0o600);
		st.write("other.md", "x", "t");					// Rewrites the metadata file.
		assert.strictEqual(mode_of(".meta.json"), 0o600, "the metadata file keeps its permissions too");
		assert.strictEqual(mode_of("other.md"), 0o644, "new files follow the umask as usual");
	} finally {
		process.umask(old_umask);
	}
});

test("file operations reach the log and transcript as each step completes", async () => {
	let root = temp_dir();
	let cfg = make_cfg({storage_dir: root, max_turns: 2, farewell_round: false, transcript_dir: temp_dir()});
	let room;
	let files;
	let seen_mid_turn = null;
	let backend = fake_backend((name, req, n) => {
		if (name === "Opus" && n === 0) return file_step(tool("write_file", {filename: "notes.md", content: "early"}));
		return speak("Done.");
	}, {
		before_reply: async (name, req, n) => {
			if (name === "Opus" && n === 1) {				// During the second API call of the turn.
				seen_mid_turn = {
					log: room.log.some(e => e.kind === "tool_op" && e.summary === "created notes.md (5 bytes)"),
					md: fs.readFileSync(files.md_path, "utf8").includes("Opus created notes.md (5 bytes)"),
					jsonl: fs.readFileSync(files.jsonl_path, "utf8").includes("\"kind\":\"tool_op\""),
				};
			}
		},
	});
	room = new_room(cfg, backend, {template: "x", random: () => 0});
	files = require("../src/transcript").attach_transcript(room, cfg);
	await room.run();
	assert.deepStrictEqual(seen_mid_turn, {log: true, md: true, jsonl: true});
	let md = fs.readFileSync(files.md_path, "utf8");
	assert.strictEqual(md.split("created notes.md").length - 1, 1, "recorded once, not again at the end of the turn");
	let sonnet = backend.calls.find(c => c.name === "Sonnet");
	assert(sonnet, "Sonnet had a turn after Opus");
	assert(last_user_text(sonnet.req).includes("Done."), "Sonnet sees Opus's message");
	assert(!last_user_text(sonnet.req).includes("notes.md"), "but not the file_op entry");
});

// ------------------------------------------------------------------------------------------------
// The newer tools: append, search, overwrite protection, shared folder, dice, calculator.

const {calculate} = require("../src/calc");
const {run_utility_tool} = require("../src/utility_tools");

test("calculator: arithmetic, precedence, functions and limits", () => {
	let cases = {
		"1+2*3": "7", "(1+2)*3": "9", "2^3^2": "512", "-2^2": "-4", "2**10": "1024", "2^-1": "0.5",
		"100000/ln(10)": "43429.4481903252", "10!": "3628800", "comb(52,5)": "2598960", "perm(5,2)": "20",
		"log(1000)": "3", "log(8,2)": "3", "17 % 5": "2", "0.1+0.2": "0.3", "gcd(84,36)": "12", "lcm(4,6)": "12",
		"max(1,5,3)": "5", "1e3+.5": "1000.5", "PI*0": "0", "sqrt(16)+cbrt(27)": "7",
	};
	for (let [expr, want] of Object.entries(cases)) {
		assert.strictEqual(calculate(expr), want, expr);
	}
	assert(calculate("e^100000").startsWith("Infinity"), "overflow is reported, not hidden");
	for (let bad of ["", "1+", "(1", "1)", "1 2", "x", "foo(1)", "sqrt()", "atan2(1)", "0/0", "171!", "1.5!", "1+".repeat(300) + "1", "(".repeat(150) + "1" + ")".repeat(150)]) {
		assert.throws(() => calculate(bad), undefined, `should refuse ${JSON.stringify(bad.slice(0, 30))}`);
	}
});

test("calculator: no expression can tie up the room", () => {
	// Calculation is synchronous, so a slow one would freeze the room and the host's controls.
	let hostile = [
		"comb(1e100,1e99)", "perm(1e100,1e99)", "comb(1e300,2)", "gcd(1e300,3)", "lcm(1e20,3)",
		"comb(9007199254740991,4503599627370495)", "perm(9007199254740991,9007199254740991)",
		"comb(9007199254740991,10000)", "perm(9007199254740991,10000)", "comb(20000,10000)", "perm(10000,10000)",
		"gcd(9007199254740991,9007199254740990)",
		Array(30).fill("comb(9007199254740991,4503599627370495)").join("+"),
		Array(30).fill("perm(10000,10000)").join("+"),
	];
	for (let expr of hostile) {
		let start = process.hrtime.bigint();
		try {
			calculate(expr);
		} catch (error) {
			// Refusing is fine too; what matters is finishing quickly.
		}
		let ms = Number(process.hrtime.bigint() - start) / 1e6;
		assert(ms < 100, `${expr.slice(0, 50)} took ${ms.toFixed(1)} ms`);
	}
	assert.throws(() => calculate("comb(1e100,1e99)"), /no bigger than 9007199254740991/);
	assert.throws(() => calculate("lcm(1e20,3)"), /^Error: lcm needs/);
	assert(calculate("comb(2000,1000)").startsWith("Infinity"));
	assert.strictEqual(calculate("comb(1000,500)"), "2.70288240945437e+299");
	assert.strictEqual(calculate("perm(10,3)"), "720");
});

test("calculator: model input can never run as code", () => {
	let probes = ["process.exit(1)", "require('fs')", "constructor", "__proto__", "toString(1)", "valueOf()", "this", "globalThis",
		"Math.max(1)", "max.constructor", "`1`", "1;2", "a=1", "[1]", "{}", "'x'", "\"x\"", "1 && 2", "eval(1)", "Function('')"];
	for (let p of probes) {
		assert.throws(() => calculate(p), undefined, `${p} should be refused`);
	}
	for (let bad of [null, undefined, 42, {}, [], {toString() { throw new Error("boom"); }}]) {
		let r = run_utility_tool({name: "calculate", input: {expression: bad}}, "Opus");
		assert.strictEqual(r.is_error, true);
	}
	assert.strictEqual(run_utility_tool({name: "calculate", input: {expression: "6*7"}}, "Opus").content, "6*7 = 42");
});

// ------------------------------------------------------------------------------------------------
// The Lisp.

const lisp = require("../src/lisp");

// What a program gives: its value as written, "(nothing)" if it has none, or "error: ...".

function lisp_result(code, opts = {}) {
	let r = lisp.run_lisp(code, opts);
	assert(!r.bug, `the interpreter itself failed on ${code.slice(0, 60)}: ${r.bug}`);
	return r.ok ? (r.value === null ? "(nothing)" : r.value) : `error: ${r.error}`;
}

test("lisp: the language, from define and lambda to quasiquote and tail calls", () => {
	let cases = [
		["(define x 1) (set! x (+ x 1)) x", "2"],
		["(define (fact n) (if (= n 0) 1 (* n (fact (- n 1))))) (fact 10)", "3628800"],
		["((lambda (a b) (list b a)) 1 2)", "(2 1)"],
		["(define (f . args) args) (f 1 2 3)", "(1 2 3)"],
		["(define (g a . rest) (list a rest)) (g 1 2 3)", "(1 (2 3))"],
		["((lambda args args))", "()"],
		["(define (make-counter) (let ((n 0)) (lambda () (set! n (+ n 1)) n))) (define c (make-counter)) (c) (c) (c)", "3"],
		["(define (f) (define a 1) (define (g) (* a 2)) (g)) (f)", "2"],
		["(define a 1) (define (f) a) (define a 2) (f)", "2"],
		["(let ((x 1) (y 2)) (+ x y))", "3"],
		["(define x 10) (let ((x 1) (y x)) (list x y))", "(1 10)"],
		["(let* ((x 1) (y (* x 2))) (list x y))", "(1 2)"],
		["(let* ((x 1) (f (lambda () x)) (x 2)) (list x (f)))", "(2 1)"],
		["(letrec ((even? (lambda (n) (if (= n 0) #t (odd? (- n 1))))) (odd? (lambda (n) (if (= n 0) #f (even? (- n 1)))))) (even? 1001))", "#f"],
		["(let loop ((i 0) (acc '())) (if (= i 3) (reverse acc) (loop (+ i 1) (cons i acc))))", "(0 1 2)"],
		["(let () 5)", "5"],
		["(if #f 1)", "(nothing)"],
		["(if '() 'truthy 'falsy)", "truthy"],
		["(if 0 'truthy 'falsy)", "truthy"],
		["(cond (#f 1) ((+ 1 1)) (else 3))", "2"],
		["(cond (#f 1))", "(nothing)"],
		["(cond ((assv 2 '((1 . one) (2 . two))) => cdr) (else 'none))", "two"],
		["(case (* 2 3) ((2 3 5 7) 'prime) ((1 4 6 8 9) 'composite) (else 'other))", "composite"],
		["(case \"x\" ((\"x\") 'string) (else 'no))", "string"],
		["(case 'z ((a) 1))", "(nothing)"],
		["(list (and) (and 1 2 3) (and 1 #f 3) (or) (or #f 2 3) (or #f #f))", "(#t 3 #f #f 2 #f)"],
		["(list (when #t 1 2) (unless #f 1 2))", "(2 2)"],
		["(when #f 1)", "(nothing)"],
		["(do ((i 0 (+ i 1)) (acc '() (cons i acc))) ((= i 4) acc))", "(3 2 1 0)"],
		["(define fs '()) (do ((i 0 (+ i 1))) ((= i 3)) (set! fs (cons (lambda () i) fs))) (map (lambda (f) (f)) fs)", "(2 1 0)"],
		["(begin)", "(nothing)"],
		["(begin 1 2)", "2"],
		["'(1 2 . 3)", "(1 2 . 3)"],
		["''a", "'a"],
		["(let ((x '(a b))) `(x ,x ,@x . end))", "(x (a b) a b . end)"],
		["`(1 ,@'() . ,(+ 1 1))", "(1 . 2)"],
		["`(a `(b ,(c ,(+ 1 2))))", "(a `(b ,(c 3)))"],
		["`#(1 ,(+ 1 1))", "#(1 2)"],
		["[list 1 #t #f #true #false]", "(1 #t #f #t #f)"],
		["; a comment\n#| a block #| inside another |# |#\n(+ 1 #;(dropped) 3)", "4"],
		["(import (scheme base)) (assert (= 1 1)) 'ok", "ok"],
		["(list car (lambda (x) x) (let ((named (lambda (x) x))) named))", "(#<function car> #<function> #<function named>)"],
		["(list (void) (if #f #f))", "(#<void> #<void>)"],
		// Tail calls loop, whichever form they pass through; other calls nest, to a great depth.
		["(let loop ((i 0)) (if (< i 200000) (loop (+ i 1)) i))", "200000"],
		["(define (ev? n) (if (= n 0) #t (od? (- n 1)))) (define (od? n) (if (= n 0) #f (ev? (- n 1)))) (ev? 200001)", "#f"],
		["(define (f x) (and #t (or #f (when #t (unless #f (begin (cond ((> x 0) (let* ((y x)) (f (- y 1)))) (else 'done)))))))) (f 150000)", "done"],
		["(define (f n) (if (= n 0) 'done (apply f (list (- n 1))))) (f 150000)", "done"],
		["(define (deep n) (if (= n 0) 0 (+ 1 (deep (- n 1))))) (deep 90000)", "90000"],
		["(define (tree d) (if (= d 0) 1 (apply + (map (lambda (i) (tree (- d 1))) '(1 2))))) (tree 10)", "1024"],
	];
	for (let [code, want] of cases) {
		assert.strictEqual(lisp_result(code), want, code);
	}
});

test("lisp: numbers are exact when whole, at any size, and doubles otherwise", () => {
	let cases = [
		["(list (+) (*) (+ 1 2 3) (- 10) (- 10 3 2) (* 2 3 4) (/ 6 3) (/ 7 2) (/ 2))", "(0 1 6 -10 5 24 2 3.5 0.5)"],
		["(list (quotient 17 5) (remainder -17 5) (modulo -17 5) (modulo 17 -5))", "(3 -2 3 -3)"],
		["(list (expt 2 10) (expt 2 -2) (expt 0 0) (expt -1 1000001) (expt 2 0.5))", "(1024 0.25 1 -1 1.4142135623730951)"],
		["(* 99999999999 99999999999)", "9999999999800000000001"],
		["(+ (expt 2 53) 1)", "9007199254740993"],
		["(- (expt 2 64) 1)", "18446744073709551615"],
		["(- (expt 10 20) (expt 10 20))", "0"],
		["(list (/ (expt 10 30) (expt 10 28)) (/ (expt 10 30) 3) (* 1.5 1e20))", "(100 3.333333333333333e+29 150000000000000000000.0)"],
		["(list (quotient (expt 10 30) 7) (modulo (expt 10 30) 7) (modulo (- (expt 10 30)) 7))", "(142857142857142857142857142857 1 6)"],
		["(list (gcd (expt 2 100) (expt 6 50)) (lcm 4 6 10) (expt-mod 2 1000 1000007) (isqrt (expt 10 40)) (isqrt 99))", "(1125899906842624 60 783922 100000000000000000000 9)"],
		["(list (sqrt 16) (sqrt 2) (sqrt (expt 10 40)))", "(4 1.4142135623730951 100000000000000000000)"],
		["(list (round 2.5) (round 3.5) (round -2.5) (truncate -2.7) (floor -2.5) (ceiling 2.1) (exact (floor 2.7)))", "(2 4 -2 -2 -3 3 2)"],
		["(list (abs -5) (abs (- (expt 10 30))) (min 3 1 2) (max 1 (expt 10 30) 5))", "(5 1000000000000000000000000000000 1 1000000000000000000000000000000)"],
		["(list (= 1 1.0) (< 1 2 3) (< 1 3 2) (= (expt 10 30) (* (expt 10 15) (expt 10 15))) (< (expt 10 30) 1e31))", "(#t #t #f #t #t)"],
		["(list (even? (expt 10 30)) (odd? 7) (zero? 0) (exact? 1.5) (exact? (expt 10 30)) (integer? 2.0) (number? 'a))", "(#t #t #t #f #t #t #f)"],
		["(list (number->string 255 16) (number->string (expt 2 70) 2) (number->string 1.5))", "(\"ff\" \"10000000000000000000000000000000000000000000000000000000000000000000000\" \"1.5\")"],
		["(list (string->number \"1e3\") (string->number \"ff\" 16) (string->number \"abc\") (string->number \"123456789012345678901234567890\") (string->number \"\"))", "(1000 255 #f 123456789012345678901234567890 #f)"],
		["(list (exp 0) (log 100 10) (atan 1 1) (sin 0) (+ 0.1 0.2) 1e21 1e400 (- 1e400) .5 -0.0)", "(1 2 0.7853981633974483 0 0.30000000000000004 1e+21 +inf.0 -inf.0 0.5 0)"],
		["(define (fact n) (if (= n 0) 1 (* n (fact (- n 1))))) (list (fact 25) (string-length (number->string (fact 1000))))", "(15511210043330985984000000 2568)"],
		// Big whole numbers that don't divide evenly, and logs of them, go by way of their sizes, not a double's range.
		["(define (fact n) (if (= n 0) 1 (* n (fact (- n 1))))) (list (/ (fact 170) 1000007) (/ (+ (expt 10 400) 1) (expt 10 100)) (/ 7 (+ (expt 10 320) 1)) (/ (- (expt 10 30)) 3) (/ (expt 10 400) 7))", "(7.257364813754302e+300 1e+300 7e-320 -3.333333333333333e+29 +inf.0)"],
		["(list (log (expt 10 400)) (log (expt 2 64) 2) (log 100 10) (log 0))", "(921.0340371976182 64 2 -inf.0)"],
		["(define (fib n) (let loop ((a 0) (b 1) (i 0)) (if (= i n) a (loop b (+ a b) (+ i 1))))) (fib 300)", "222232244629420445529739893461909967206666939096499764990979600"],
	];
	for (let [code, want] of cases) {
		assert.strictEqual(lisp_result(code), want, code);
	}
});

test("lisp: lists, vectors, hash tables and strings", () => {
	let cases = [
		["(list (cons 1 2) (cadr '(1 2 3)) (cddr '(1 2 3)) (length '(1 2 3)) (reverse '(1 2 3)) (last '(1 2 3)) (first '(1 2)) (second '(1 2)))", "((1 . 2) 2 (3) 3 (3 2 1) 3 1 2)"],
		["(list (append '(1) '(2 3) '() '(4)) (append) (append '(1) 2) (list-ref '(a b c) 2) (list-tail '(a b c) 1) (take '(1 2 3) 2) (drop '(1 2 3) 2))", "((1 2 3 4) () (1 . 2) c (b c) (1 2) (3))"],
		["(list (memq 'b '(a b c)) (member \"b\" '(\"a\" \"b\")) (assq 'b '((a 1) (b 2))) (assoc \"b\" '((\"a\" . 1) (\"b\" . 2))) (memq 'z '(a)))", "((b c) (\"b\") (b 2) (\"b\" . 2) #f)"],
		["(list (map + '(1 2 3) '(10 20 30)) (map (lambda (x) (* x x)) #(1 2 3)) (filter odd? (range 10)) (remove odd? (range 5)))", "((11 22 33) (1 4 9) (1 3 5 7 9) (0 2 4))"],
		["(list (fold + 0 '(1 2 3)) (fold cons '() '(1 2 3)) (fold-left cons '() '(1 2 3)) (fold-right cons '() '(1 2 3)) (reduce + 0 '(1 2 3)))", "(6 (3 2 1) (((() . 1) . 2) . 3) (1 2 3) 6)"],
		["(list (reduce max 0 '(-5 -3)) (reduce min 0 '(3 1 2)) (reduce - 0 '(1 2 3 4)) (reduce + 0 '()))", "(-3 1 2 0)"],
		["(list (string-pad-left \"12345\" 3) (string-pad-right \"12345\" 3) (string-pad-right \"ab\" 4 #\\.))", "(\"345\" \"123\" \"ab..\")"],
		["(let ((a (make-vector 3 '(1 #(2)))) (b (vector (list 1 (vector 2)) (list 1 (vector 2)) (list 1 (vector 2))))) (list (equal? a b) (equal? a (vector 1 2 3)) (equal? #() #()) (equal? #(1 2) #(1 2 3)) (equal? '(1 (2) 3) '(1 (2) 4))))", "(#t #f #t #f #f)"],
		["(list (apply + 1 2 '(3 4)) (apply max (range 100000)) (any even? '(1 3 4)) (every even? '(2 4)) (count even? (range 10)) (find even? '(1 4 6)) (list-index even? '(1 4 6)))", "(10 99999 #t #t 5 4 1)"],
		["(list (delete 2 '(1 2 3 2)) (delete-duplicates '(1 2 1 \"a\" \"a\" (1 2) (1 2))) (append-map (lambda (x) (list x x)) '(1 2)))", "((1 3) (1 2 \"a\" (1 2)) (1 1 2 2))"],
		["(list (range 3) (range 2 5) (range 10 0 -3) (range 0 1 0.25) (iota 3 1))", "((0 1 2) (2 3 4) (10 7 4 1) (0 0.25 0.5 0.75) (1 2 3))"],
		["(list (sort '(3 1 2)) (sort '(\"b\" \"a\") string<?) (sort > '(1 3 2)) (sort #(3 1 2) <))", "((1 2 3) (\"a\" \"b\") (3 2 1) #(1 2 3))"],
		["(sort '((b 2) (a 2) (c 1)) (lambda (x y) (< (cadr x) (cadr y))))", "((c 1) (b 2) (a 2))"],
		["(list (equal? '(1 (2 #(3))) '(1 (2 #(3)))) (eq? 'a 'a) (eqv? 2 2) (equal? \"a\" \"a\") (equal? '(1 2) '(1 3)) (list? '(1 2)) (list? '(1 . 2)) (null? '()) (pair? '()))", "(#t #t #t #t #f #t #f #t #f)"],
		["(define v (make-vector 3 0)) (vector-set! v 1 'x) (list v (vector-length v) (vector-ref v 1) (vector->list (vector-map (lambda (x) (list x)) #(1 2))) (list->vector '(1 2)))", "(#(0 x 0) 3 x ((1) (2)) #(1 2))"],
		["(define h (make-hash)) (hash-set! h '(1 2) 'a) (hash-set! h \"k\" 'b) (hash-set! h 'k 'c) (hash-set! h 1 'd) (list (hash-ref h (list 1 2)) (hash-ref h \"k\") (hash-ref h 'k) (hash-ref h 1.0) (hash-ref h 'none #f) (hash-count h))", "(a b c d #f 4)"],
		["(define h (make-hash)) (for-each (lambda (w) (hash-update! h w (lambda (n) (+ n 1)) 0)) '(a b a c a)) (list (hash->list h) (hash-keys h) (hash-values h) h)", "(((a . 3) (b . 1) (c . 1)) (a b c) (3 1 1) #hash((a . 3) (b . 1) (c . 1)))"],
		["(define h (make-hash)) (hash-set! h 'a 1) (hash-remove! h 'a) (list (hash-has-key? h 'a) (hash-keys h) (hash-ref h 'a (lambda () 'made)))", "(#f () made)"],
		["(define h (make-hash-table)) (hash-table-set! h \"1\" 'string) (hash-table-set! h 1 'number) (hash-table-set! h '(\"1\") 'list) (hash-table-set! h '(1) 'other) (hash-table-count h)", "4"],
		["(list (string-append \"a\" \"b\") (string-length \"hello\") (substring \"hello\" 1 3) (string-upcase \"abc\") (string-ref \"abc\" 1) (string-reverse \"abc\") (string-trim \"  x  \"))", "(\"ab\" 5 \"el\" \"ABC\" \"b\" \"cba\" \"x\")"],
		["(list (string->list \"abc\") (list->string (reverse (string->list \"abc\"))) (string=? \"a\" \"a\" \"a\") (string<? \"a\" \"b\") (string-ci=? \"A\" \"a\"))", "((\"a\" \"b\" \"c\") \"cba\" #t #t #t)"],
		["(list (string-split \"a,b,c\" \",\") (string-split \"  a b  c \") (string-join '(\"a\" \"b\") \"-\") (string-index \"hello\" \"l\") (string-contains \"hello\" \"xyz\") (string-replace \"a-b-c\" \"-\" \"+\"))", "((\"a\" \"b\" \"c\") (\"a\" \"b\" \"c\") \"a-b\" 2 #f \"a+b+c\")"],
		["(list (string \"n = \" 5 #\\! '(1 \"x\")) (string-pad-left 5 3 #\\0) (format \"~a + ~s = ~a~%\" 1 \"x\" '(1 \"y\")) (make-string 3 #\\z))", "(\"n = 5!(1 x)\" \"005\" \"1 + \\\"x\\\" = (1 y)\\n\" \"zzz\")"],
		["(list (char->integer #\\A) (integer->char 97) (char-upcase #\\a) (char-alphabetic? #\\a) (char-numeric? #\\a) (char=? #\\a #\\a) #\\space #\\( (string->symbol \"x\") (symbol->string 'x))", "(65 \"a\" \"A\" #t #f #t \" \" \"(\" x \"x\")"],
		["(count (lambda (c) (char=? c #\\r)) (string->list \"strawberry\"))", "3"],
		["\"a\\nb\\t\\\"q\\\"\\x41;\"", "\"a\\nb\\t\\\"q\\\"A\""],
	];
	for (let [code, want] of cases) {
		assert.strictEqual(lisp_result(code), want, code);
	}
});

test("lisp: mistakes get an error that says what and where, before anything runs if the program is malformed", () => {
	let cases = [
		["(", /^The bracket opened on line 1 is never closed\.$/],
		["(+ 1 2))", /^There's a "\)" on line 1 with no bracket open/],
		["(list 1 2]", /^A "\(" opened on line 1 is closed with "\]" on line 1\.$/],
		["\"abc", /^The string opened on line 1 is never closed\.$/],
		["#| never ends", /never closed/],
		["(a . )", /nothing after it/],
		["1/2", /^There are no fractions here: for 1\/2 on line 1, write \(\/ 1 2\)\.$/],
		["#q", /isn't something this Lisp reads/],
		["; nothing but a comment", /^The program has nothing in it but comments\.$/],
		["(1 2 3)", /^1 isn't a function, so it can't be called: \(1 2 3\)$/],
		["(car 5)", /^car needs a pair, but was given 5\.$/],
		["(car '())", /^car needs a list with something in it, but was given \(\)\.$/],
		["(foo)", /^Unknown name: foo\.$/],
		["nil", /^Unknown name: nil \(the empty list is '\(\), and false is #f\)\.$/],
		["(setq x 1)", /^Unknown name: setq \(use set!, or define for a new name\)\.$/],
		["(set! y 1)", /^Unknown name: y\.$/],
		["(if)", /^This "if" isn't written the way it should be: \(if\)$/],
		["(let ((x 1) y) x)", /^This "let" isn't written the way it should be/],
		["(lambda (x))", /^A function needs a body: \(lambda \(x\)\)$/],
		["(define if 1)", /^"if" is part of the language, so it can't be used as a name/],
		["(cond (else 1) (#t 2))", /else has to come last/],
		["else", /^"else" can't be used here\.$/],
		["()", /^\(\) isn't an expression\. For the empty list, write '\(\)\.$/],
		["(+ 1 . 2)", /isn't written the way it should be/],
		["(define (two a b) a) (two 1)", /^two takes 2 arguments, but was given 1\.$/],
		["((lambda (x) x))", /^The function takes 1 argument, but was given 0\.$/],
		["(car)", /^car takes 1 argument, but was given 0\.$/],
		["(+ 'a 1)", /^\+ needs numbers, but was given a\.$/],
		["(/ 1 0)", /^Division by zero\.$/],
		["(modulo 5 0)", /^modulo: division by zero\.$/],
		["(sqrt -1)", /^sqrt needs a number that's 0 or more/],
		["(exact 1.5)", /there are no fractions here/],
		["(vector-ref #(1 2) 2)", /^vector-ref needs a position from 0 to 1, but was given 2\.$/],
		["(list-ref '(1 2) 2)", /the list has only 2 items/],
		["(string-ref \"abc\" 3)", /^string-ref needs a position from 0 to 2, but was given 3\.$/],
		["(hash-ref (make-hash) 'x)", /there's no entry for x\. Give a default/],
		["(hash-set! (make-hash) car 1)", /^A hash key must be a number, string, symbol or boolean, or a list or vector of those/],
		["(sort '(1 a))", /give it a function that says which comes first/],
		["(format \"~a\")", /asks for more values than it was given/],
		["(format #t)", /^format needs a template: a string, with ~a where each value goes\.$/],
		["(apply + 1)", /^apply needs a list, but was given 1\.$/],
		["(error \"bad thing:\" 42 \"str\" '(1 2))", /^The program raised an error: bad thing: 42 "str" \(1 2\)$/],
		["(assert (= 1 2))", /^Assertion failed: \(= 1 2\)$/],
		["(assert (= 1 2) \"arithmetic holds\")", /^Assertion failed \(arithmetic holds\): \(= 1 2\)$/],
	];
	for (let [code, want] of cases) {
		let r = lisp.run_lisp(code);
		assert(!r.ok && !r.bug && want.test(r.error), `${code} gave ${r.ok ? r.value : r.error}`);
	}

	// The line is where the mistake is, not where the call that led to it was made, and not
	// where the last call returned from.
	let line = (code) => lisp.run_lisp(code).line;
	assert.strictEqual(line("(define (f) (g))\n(define (g)\n  (car '()))\n(f)"), 3);
	assert.strictEqual(line("(define (f x)\n  (* x 2))\n(list (f 1)\n  (f 2)\n  (+ (f 3) \"a\"))"), 5);
	assert.strictEqual(line("(define x 1)\n\n(display y)"), 3);

	// What was printed before an error still comes back; a malformed program prints nothing.
	let r = lisp.run_lisp("(display \"before\")\n(car '())");
	assert.deepStrictEqual([r.ok, r.output, r.line], [false, "before", 2]);
	r = lisp.run_lisp("(display \"before\")\n(if)");
	assert.deepStrictEqual([r.ok, r.output, r.line, r.steps], [false, "", 2, 0], "nothing runs if any of it is malformed");
});

test("lisp: every limit stops a run with an error it can act on", () => {
	let L = lisp.LIMITS;
	let small = {max_steps: 200000};
	let cases = [
		["(let loop () (loop))", small, /^The program used more than 200,000 steps, which is the limit for one run\./],
		["(do () (#f))", small, /more than 200,000 steps/],
		["(define (f n) (+ 1 (f n))) (f 1)", {}, /^Calls nested more than 100,000 deep, which is the limit\./],
		["(define (a) (cons 1 (b))) (define (b) (cons 2 (a))) (a)", {}, /nested more than 100,000 deep/],
		["(define (m n) (map (lambda (x) (m (+ n 1))) '(1))) (m 0)", {}, /^Built-in functions that call your functions .* were nested more than 200 deep/],
		["(define (s n) (sort '(2 1) (lambda (a b) (s (+ n 1))))) (s 0)", {}, /nested more than 200 deep/],
		["(let loop ((s \"x\")) (loop (string-append s s)))", small, /^A string grew past 100,000 characters, which is the limit\.$/],
		["(string-replace (make-string 100000 #\\a) \"a\" \"bb\")", small, /A string grew past/],
		["(make-string 1e9)", {}, /^make-string needs a length from 0 to 100000/],
		["(let loop ((x 3)) (loop (* x x)))", small, /^A whole number grew past 10,000 digits, which is the limit\.$/],
		["(expt 10 100000)", {}, /would have more than 10,000 digits/],
		["(expt 2 (expt 2 100))", {}, /would have more than 10,000 digits/],
		["(string->number (make-string 20000 #\\9))", {}, /at most 10,000 digits/],
		["(string->number (make-string 20000 #\\z) 36)", {}, /at most 10,000 digits/],
		["(make-vector 1e9)", {}, /^make-vector needs a size from 0 to 100,000/],
		["(range 1e12)", {}, /^range would make 1000000000000 numbers/],
		["(define v (vector 1)) (vector-set! v 0 v) (define w (vector 1)) (vector-set! w 0 w) (equal? v w)", small, /more than 200,000 steps/],
		["(define v (vector 1)) (vector-set! v 0 v) (hash-set! (make-hash) v 1)", {}, /nested more than 50 deep can't be a hash key/],
		["(".repeat(300) + ")".repeat(300), {}, /^The program nests more than 200 deep \(line 1\)\.$/],
		["'".repeat(5000) + "a", {}, /nests more than 200 deep/],
		["#;".repeat(5000) + "a", {}, /nests more than 200 deep/],
		["1 ".repeat(L.code / 2 + 1), {}, /^The program is too long \(20,002 characters; at most 20,000\)\.$/],
		["(let loop () (loop))", {max_steps: 1e15, seconds: 0.05}, /^The program ran for more than 3 seconds, which is the limit for one run\./],
	];
	for (let [code, opts, want] of cases) {
		let r = lisp.run_lisp(code, opts);
		assert(!r.ok && !r.bug && want.test(r.error), `${code.slice(0, 60)} gave ${r.ok ? r.value : r.error}${r.bug || ""}`);
	}

	// Memory: a run that grows the heap too far is stopped, whatever it was building.
	let megabytes = L.megabytes;
	L.megabytes = 16;
	try {
		let r = lisp.run_lisp("(let loop ((acc '())) (loop (cons (range 100000) acc)))");
		assert(!r.ok && /^The program used more than about 16 MB of memory/.test(r.error), r.error);
	} finally {
		L.megabytes = megabytes;
	}

	// Output and the final value are cut, not refused; something that holds itself prints up to a depth.
	let r = lisp.run_lisp("(let loop ((i 0)) (when (< i 3000) (display \"ab\") (loop (+ i 1))))");
	assert.deepStrictEqual([r.ok, r.output.length, r.output_cut], [true, L.output, true]);
	r = lisp.run_lisp("(range 2000)");
	assert.deepStrictEqual([r.ok, r.value.length, r.value_cut], [true, L.value, true]);
	r = lisp.run_lisp("(define v (vector 1)) (vector-set! v 0 v) v");
	assert(r.ok && r.value.includes("...") && r.value.length < 300, "a vector inside itself");
	r = lisp.run_lisp("(define (nest n acc) (if (= n 0) acc (nest (- n 1) (list acc)))) (define a (nest 50000 '())) (define b (nest 50000 '())) (display a) (equal? a b)");
	assert.deepStrictEqual([r.ok, r.value], [true, "#t"], "data nested deeper than JavaScript's stack is compared and printed without it");
});

test("lisp: no program can tie up the room", () => {
	// A run is synchronous, so a slow one would freeze the room and the host's controls. Each
	// of these has to stop by itself, having done no harm: most by the step limit, which is
	// lowered here to keep the test quick, and the last few at the limits a model really has.
	let string = "(define s (make-string 100000 #\\a))";
	let big = "(define x (- (expt 10 9999) 1))";
	let hostile = [
		"(let loop ((acc '())) (loop (cons acc acc)))",
		"(let loop ((acc '()) (i 0)) (loop (cons (lambda () i) acc) (+ i 1)))",
		`${string} (let loop ((acc '()) (i 0)) (loop (cons (substring s 0 (- 100000 (modulo i 7))) acc) (+ i 1)))`,
		`${string} (let loop ((acc '())) (loop (cons (string-upcase s) acc)))`,
		`${string} (let loop () (string<? s s) (string-index s "b") (string-split s "") (loop))`,
		`${string} (let loop () (format "~a~a" s s) (loop))`,
		`${string} (define h (make-hash)) (let loop ((i 0)) (hash-set! h (substring s 0 (- 100000 i)) 1) (loop (+ i 1)))`,
		"(let loop ((acc '())) (loop (cons (make-vector 100000 0) acc)))",
		"(define h (make-hash)) (let loop ((i 0)) (hash-set! h i (list i i)) (loop (+ i 1)))",
		"(let loop ((i 0)) (string->symbol (number->string i)) (loop (+ i 1)))",
		`${big} (let loop ((i 0)) (* x x) (loop (+ i 1)))`,
		`${big} (let loop ((acc '()) (i 0)) (loop (cons (+ x i) acc) (+ i 1)))`,
		`${big} (let loop () (quotient x 7) (modulo x (isqrt x)) (gcd x (+ x 2)) (expt-mod 3 x x) (sqrt x) (loop))`,
		`${big} (let loop () (number->string x) (display x) (string->number (number->string x 36) 36) (loop))`,
		"(let loop () (sort (range 20000 0 -1) <) (shuffle (range 1000)) (delete-duplicates (range 1000)) (loop))",
		"(sort (range 20000) (lambda (a b) #t))",
		"(define l (range 100000)) (let loop () (append l l) (length l) (list-tail l 99999) (member -1 l) (loop))",
		"(define (f . xs) (apply f xs)) (f 1 2 3)",
		"(define (f . xs) (cons 1 (apply f xs))) (f 1 2 3)",
		"(define v (make-vector 1000 0)) (vector-fill! v v) (let loop () (display v) (loop))",
		`(define (f) (+ ${"1 ".repeat(9000)})) (let loop () (f) (loop))`,
		`(define (f x) (case x ((${"1 ".repeat(9000)}) 'a) (else 'b))) (let loop () (f 0) (loop))`,
		"(error (make-string 100000 #\\a) (range 100000))",
	];
	// Found by trying to break it: a charge that went negative (a 32-bit shift of a long
	// string's length squared) and switched every limit off; a pattern for numbers that took
	// seconds to reject one long near-number; and built-ins that handled 100,000 items for one
	// step, the last two of which could take all the memory there was.
	let found = [
		"(define s (make-string 50000 #\\a)) (let loop () (string->number s) (loop))",
		"(define s (string-append (make-string 99999 #\\1) \"x\")) (let loop ((i 0)) (when (< i 20) (string->number s) (loop (+ i 1))))",
		"(define a (make-vector 100000 0)) (define b (make-vector 100000 \"\")) (define l (vector->list (make-vector 3000 a))) (length (delete b l))",
		"(define a (make-vector 100000 0)) (define b (make-vector 100000 0)) (vector-fill! a a) (vector-fill! b b) (equal? a b)",
		"(define big (- (expt 10 9999) 1)) (define k (vector->list (make-vector 100000 big))) (hash-ref (make-hash) k 0)",
		"(define v (make-vector 100000 0)) (define cols (vector->list (make-vector 100000 v))) (apply for-each (lambda a 1) cols)",
		"(define v (make-vector 100000 0)) (define cols (vector->list (make-vector 100000 v))) (apply map list cols)",
		"(define big (make-vector 20000 1234)) (apply string (vector->list (make-vector 100000 big)))",
	];
	let full = [
		"(let loop () (loop))",
		"(define h (make-hash)) (for-each (lambda (i) (hash-set! h i i)) (range 100000)) (let loop ((acc '())) (loop (cons (hash->list h) acc)))",
	];
	let check = (code, opts, limit) => {
		let start = process.hrtime.bigint();
		let r = lisp.run_lisp(code, opts);
		let ms = Number(process.hrtime.bigint() - start) / 1e6;
		assert(!r.bug, `the interpreter itself failed on ${code.slice(0, 60)}: ${r.bug}`);
		assert(r.ok || /limit|raised an error|to compare/.test(r.error), `${code.slice(0, 60)}: ${r.error}`);
		assert(ms < limit, `${code.slice(0, 60)} took ${ms.toFixed(0)} ms`);
	};
	for (let code of hostile) {
		check(code, {max_steps: 300000}, 1500);
	}
	for (let code of found) {
		check(code, {max_steps: 3000000}, 1500);
	}
	assert.strictEqual(lisp.run_lisp("(string->number (make-string 60000 #\\a))").steps > 0, true, "steps only ever go up");
	let message = lisp.run_lisp("(apply error (map (lambda (i) (make-string 300 #\\a)) (range 20000)))").error;
	assert(message.startsWith("The program raised an error: aaa") && message.length < lisp.LIMITS.value + 100, "an error's message is cut like any value");
	for (let code of full) {
		check(code, {}, (lisp.LIMITS.seconds + 3) * 1000);
	}
});

test("lisp: nothing a program names can reach JavaScript, and nothing carries over between runs", () => {
	let before = Object.getOwnPropertyNames(Object.prototype).sort().join();
	for (let name of ["constructor", "__proto__", "prototype", "toString", "valueOf", "hasOwnProperty", "process", "require", "globalThis", "module", "eval", "Function", "this", "console", "S", "LIMITS"]) {
		assert.strictEqual(lisp_result(name), `error: Unknown name: ${name}.`, `${name} is just a name nobody defined`);
		assert.strictEqual(lisp_result(`(${name} 1)`), `error: Unknown name: ${name}.`);
		assert.strictEqual(lisp_result(`(define ${name} 5) (set! ${name} (+ ${name} 1)) ((lambda (${name}) ${name}) ${name})`), "6", `${name} works as a name like any other`);
		assert.strictEqual(lisp_result(`(define h (make-hash)) (list (hash-ref h "${name}" 'no) (hash-ref h '${name} 'no) (hash-has-key? h "${name}") (begin (hash-set! h "${name}" 1) (hash-set! h '${name} 2) (hash-count h)))`), "(no no #f 2)");
		assert.strictEqual(lisp_result(`(symbol->string (string->symbol "${name}"))`), `"${name}"`);
		assert.strictEqual(lisp_result(`(case '${name} ((${name}) 'hit) (else 'miss))`), "hit");
	}
	assert(lisp_result("(hash-ref (make-hash) \"__proto__\")").startsWith("error: hash-ref: there's no entry for \"__proto__\"."));
	assert.strictEqual(Object.getOwnPropertyNames(Object.prototype).sort().join(), before, "Object.prototype is as it was");
	assert.strictEqual(({}).polluted, undefined);

	// Each run starts from nothing: no definition, no change to a built-in, and no change to a
	// literal in the program outlives its run, whether it ended well or badly.
	assert.strictEqual(lisp_result("(define x 1) (define (car p) 'mine) (set! + -) (list x (car '(1)) (+ 5 1))"), "(1 mine 4)");
	assert.strictEqual(lisp_result("(list (car '(1)) (+ 5 1))"), "(1 6)");
	assert.strictEqual(lisp_result("x"), "error: Unknown name: x.");
	assert.strictEqual(lisp_result("(define v #(1 2)) (vector-set! v 0 'changed) (car 5)"), "error: car needs a pair, but was given 5.");
	assert.strictEqual(lisp_result("(define v #(1 2)) v"), "#(1 2)");
	assert.strictEqual(lisp_result("(let loop () (loop))", {max_steps: 1000}).slice(0, 30), "error: The program used more t");
	assert.strictEqual(lisp_result("(+ 1 2)"), "3", "a run that hit a limit leaves the next one a full allowance");

	// random draws from the room's randomness; the answers are whole numbers in range.
	let next = 0;
	assert.strictEqual(lisp_result("(list (random 6) (random 6) (random 1000))", {random_int: (lo, hi) => lo + (next++ % (hi - lo))}), "(0 1 2)");
	let r = lisp.run_lisp("(define (roll) (+ 1 (random 6))) (let loop ((i 0) (ok #t)) (if (= i 500) (list ok (< (random) 1)) (let ((d (roll))) (loop (+ i 1) (and ok (integer? d) (<= 1 d 6))))))");
	assert.strictEqual(r.value, "(#t #t)");
	assert.strictEqual(lisp_result("(sort (shuffle (range 10)))"), "(0 1 2 3 4 5 6 7 8 9)");
	assert(/^error: random needs a whole number from 1 to 2\^47/.test(lisp_result("(random 0)")));
	assert.strictEqual(lisp_result("(< -1 (random (expt 2 47)) (expt 2 47))"), "#t", "the widest range the room's randomness takes");
	assert(/^error: random needs/.test(lisp_result("(random (+ (expt 2 47) 1))")));

	// Bad input from the API side is an error for the model, never a crash.
	for (let bad of [null, undefined, 42, {}, [], "", "   ", {toString() { throw new Error("boom"); }}]) {
		let r = run_utility_tool({name: "run_lisp", input: {code: bad}}, "Opus");
		assert.deepStrictEqual([r.is_error, r.content, r.announce], [true, "Error: code must be a non-empty string: the program to run.", ""]);
	}
	assert.strictEqual(run_utility_tool({name: "run_lisp", input: null}, "Opus").is_error, true);
});

test("lisp, after an audit: every step is paid for before more is taken on", () => {
	let limit = /^The program used more than [\d,]+ steps/;

	// The budget holds to the last step, and a run can't end in credit.
	assert.strictEqual(lisp_result("(+ 1 2)", {max_steps: 3}), "3");
	assert(limit.test(lisp.run_lisp("(+ 1 2)", {max_steps: 2}).error));
	assert(limit.test(lisp.run_lisp("(+ 1 2)", {max_steps: 1}).error));

	// A call pays for the arguments it has taken before it waits on one that needs evaluating:
	// it used to hold thousands of values per level of recursion, charged only once all were in.
	let r = lisp.run_lisp(`(define (f n) (list ${"1 ".repeat(9000)} (f n))) (f 1)`, {max_steps: 200});
	assert(limit.test(r.error) && r.steps > 9000, `stopped at ${r.steps} steps: the first call's literals were charged before the second call`);

	// apply inside apply copies its fixed arguments each time round, and pays for the copy.
	r = lisp.run_lisp("(define n 2000) (define empties (let loop ((i 0) (acc (list list))) (if (> i n) acc (loop (+ i 1) (cons '() acc))))) (define applies (let loop ((i 0) (acc '())) (if (= i n) acc (loop (+ i 1) (cons apply acc))))) (apply apply (append applies (reverse empties)))");
	assert(r.ok && r.value === "()" && r.steps > 2000 * 2000, `${r.steps} steps for 2,000 applies of up to 4,000 arguments`);
	assert.strictEqual(lisp_result("(list (apply apply (list + (list 1 2))) (apply apply apply (list (list + (list 1 2)))) (map apply (list + *) '((1 2) (3 4))))"), "(3 3 (3 12))");
});

test("lisp, after an audit: hash keys are compact, bounded, and never collide or go stale", () => {
	// A symbol stands in a key as its number, so a long name isn't copied once for every use.
	let before = process.memoryUsage().heapUsed;
	assert.strictEqual(lisp_result("(define s (string->symbol (make-string 100000 #\\a))) (define t (string->symbol (make-string 100000 #\\b))) (define h (make-hash)) (hash-set! h (make-vector 5000 s) 1) (hash-set! h (make-vector 5000 t) 2) (list (hash-ref h (make-vector 5000 s)) (hash-ref h (make-vector 5000 t)) (length (delete-duplicates (list (list s s) (list s s) (list s t)))))"), "(1 2 2)");
	assert(process.memoryUsage().heapUsed - before < 64 * 1024 * 1024, "without hundreds of megabytes of key");

	// Whatever a key holds, written out it has a limit, refused before it's built.
	let too_big = /^A list or vector used as a hash key comes to more than 100,000 characters written out, which is the limit\.$/;
	for (let key of ["(make-vector 100 (make-string 2000 #\\a))", "(range 30000)", "(vector->list (make-vector 60000 'x))"]) {
		for (let use of ["(hash-set! (make-hash) KEY 1)", "(hash-ref (make-hash) KEY 0)", "(delete-duplicates (list KEY))"]) {
			let r = lisp.run_lisp(use.replace("KEY", key));
			assert(!r.ok && too_big.test(r.error), `${use} with ${key}: ${r.ok ? r.value : r.error}`);
		}
	}
	assert.strictEqual(lisp_result("(define h (make-hash)) (hash-set! h (make-vector 40 (make-string 2000 #\\a)) 'fits) (hash-ref h (make-vector 40 (make-string 2000 #\\a)))"), "fits");

	// Inside a list or vector, as outside one, a big whole number and the double that prints
	// like it are different keys; so are a symbol, a string and a number that look alike.
	let pair = "1000000000000000100 1000000000000000100.0";
	assert.strictEqual(lisp_result("(list (= 1000000000000000100 1000000000000000100.0) (equal? 1000000000000000100 1000000000000000100.0))"), "(#f #f)");
	assert.strictEqual(lisp_result("(define h (make-hash)) (hash-set! h '(1000000000000000100) 'a) (hash-set! h '(1000000000000000100.0) 'b) (list (hash-count h) (hash-ref h '(1000000000000000100)) (hash-ref h '(1000000000000000100.0)))"), "(2 a b)");
	assert.strictEqual(lisp_result("(define h (make-hash)) (hash-set! h #(1000000000000000100) 'a) (hash-set! h #(1000000000000000100.0) 'b) (hash-set! h 1000000000000000100 'c) (hash-set! h 1000000000000000100.0 'd) (hash-count h)"), "4");
	assert.strictEqual(lisp_result(`(list (length (delete-duplicates '(${pair} ${pair}))) (length (delete-duplicates '((${pair}) (${pair}) (1000000000000000100.0 1000000000000000100)))))`), "(2 2)");
	assert.strictEqual(lisp_result("(define h (make-hash)) (for-each (lambda (k) (hash-set! h k #t)) (list '(a) '(\"a\") '(1) '(\"1\") '(#t) '(t) '(()) '() '(a b) '(ab) '((a) b) '(a (b)) '(a . b) #(a b) '(#(a b)) '(1 2) '(12) '(1.5) '(\"1 2\"))) (hash-count h)"), "19");

	// A vector used as a key is kept as it was then: changing it afterwards changes neither the
	// entry nor the key the table gives back.
	assert.strictEqual(lisp_result("(define h (make-hash)) (define v (vector 1 2)) (define nested (list 'in (vector 'x))) (hash-set! h v 'a) (hash-update! h nested (lambda (n) (+ n 1)) 0) (vector-set! v 0 9) (vector-set! (cadr nested) 0 'y) (list (hash-keys h) (hash-ref h (car (hash-keys h))) (hash-ref h #(1 2)) (hash-ref h '(in #(x))) (hash-ref h v 'gone) (hash-count h))"), "((#(1 2) (in #(x))) a a 1 gone 2)");
	assert.strictEqual(lisp_result("(define h (make-hash)) (define v (vector 1)) (hash-set! h v 'a) (hash-set! h v 'b) (hash-update! h v (lambda (x) (list x)) 0) (list (hash-count h) (hash-ref h #(1)))"), "(1 (b))");
});

test("lisp, after an audit: quasiquoted vectors, exact ranges, and the digit limit to the digit", () => {
	// A vector in a quasiquote takes what's unquoted into it, constant or not, and has a vector's size limit.
	assert.strictEqual(lisp_result("(list (quasiquote #((unquote 1))) `#(,1 ,(+ 1 1)) `#(a ,@(list 1 2) b) `#(a b) (let ((x 5)) `(1 #(,x (2 ,x)))) `#())"), "(#(1) #(1 2) #(a 1 2 b) #(a b) (1 #(5 (2 5))) #())");
	assert.strictEqual(lisp_result("(vector-length `#(,@(range 100000)))"), "100000");
	assert.strictEqual(lisp_result("(vector-length `#(,@(range 100001)))"), "error: A vector needs a size from 0 to 100,000, but was given 100001.");
	assert.strictEqual(lisp_result("#(1 . 2)"), "error: The vector on line 1 has a \".\" in it, which only a list can.");
	assert.strictEqual(lisp_result("'(1 . 2)"), "(1 . 2)");

	// Whole numbers in, whole numbers out, all of them and each once, up to the edge of a double and past it.
	assert.strictEqual(lisp_result("(range -9007199254740991 2 4503599627370496)"), "(-9007199254740991 -4503599627370495 1)");
	assert.strictEqual(lisp_result("(range 9007199254740991 -2 -4503599627370496)"), "(9007199254740991 4503599627370495 -1)");
	assert.strictEqual(lisp_result("(iota 3 9007199254740991)"), "(9007199254740991 9007199254740992 9007199254740993)");
	assert.strictEqual(lisp_result("(iota 3 -9007199254740991 -1)"), "(-9007199254740991 -9007199254740992 -9007199254740993)");
	assert.strictEqual(lisp_result("(list (range 0) (range 5 5) (range 5 0) (range 0 5 -1) (range 0 10 3) (range 10 0 -3) (range 0 1 0.25) (range 3 0 -1) (iota 0) (iota 3 0 0.5))"), "(() () () () (0 3 6 9) (10 7 4 1) (0 0.25 0.5 0.75) (3 2 1) () (0 0.5 1))");
	assert.strictEqual(lisp_result("(range 9007199254740991)").slice(0, 26), "error: range would make 90");

	// 10,000 digits fit and 10,001 don't, however the number is reached, and whichever sign it has.
	let digits = (code) => lisp_result(`(string-length (number->string ${code}))`);
	let over = "error: A whole number grew past 10,000 digits, which is the limit.";
	assert.strictEqual(digits("(- (expt 10 10000) 1)"), over, "the power itself has 10,001");
	assert.strictEqual(digits("(expt 10 9999)"), "10000");
	assert.strictEqual(digits("(- (expt 10 9999))"), "10001", "the minus sign isn't a digit");
	assert.strictEqual(digits("(expt 10 10000)"), over);
	assert.strictEqual(digits("(expt -10 10001)"), "error: (expt -10 10001) would have more than 10,000 digits, which is the limit for a whole number.");
	assert.strictEqual(digits("(expt (expt 10 16) 600)"), "9601", "no longer refused on an estimate that ran high");
	assert.strictEqual(digits("(expt (- (expt 10 16)) 601)"), "9618");
	assert.strictEqual(digits("(expt (expt 10 16) 626)"), over);
	assert.strictEqual(digits("(* (expt 10 5000) (expt 10 4999))"), "10000");
	assert.strictEqual(digits("(* (expt 10 5000) (expt 10 5000))"), over);
	assert.strictEqual(digits("(+ (- (expt 10 9999) 1) (* 9 (expt 10 9999)))"), "10000", "the largest whole number there is");
	assert.strictEqual(digits("(+ (- (expt 10 9999) 1) (* 9 (expt 10 9999)) 1)"), over);
	assert.strictEqual(lisp_result("(define n (expt 10 5001)) (list (= n (lcm n n)) (= (* 2 n) (lcm n (* 2 n))) (lcm 4 6) (lcm 0 5) (lcm -4 6))"), "(#t #t 12 0 12)");
	assert.strictEqual(digits("(string->number (make-string 10000 #\\9))"), "10000");
	assert.strictEqual(digits("(string->number (make-string 10001 #\\9))"), "error: A whole number can have at most 10,000 digits.");
	assert.strictEqual(lisp_result("(list (string->number (string-append (make-string 40000 #\\0) \"ff\") 16) (string->number \"0\" 2) (string->number \"000\" 8))"), "(255 0 0)", "leading zeros aren't digits of the number");
	assert.strictEqual(digits("(string->number (make-string 8304 #\\f) 16)"), "10000");
	assert.strictEqual(digits("(string->number (make-string 8305 #\\f) 16)"), over);
});

test("lisp, after an audit: errors are short and placed right, and nothing malformed leaves a run", () => {
	// An error's message has a limit of its own, whatever it quotes from the program.
	let file = (text, code) => lisp.run_lisp(code, {file: {name: "f.scm", text}});
	let r = file("x".repeat(95000));
	assert.deepStrictEqual([r.error, r.source, r.line], [`Unknown name: ${"x".repeat(80)}....`, "file", 1]);
	r = file(`${"1".repeat(47500)}/${"1".repeat(47500)}`);
	assert.strictEqual(r.error, "There are no fractions here: for the one on line 1, write (/ a b).");
	assert.strictEqual(file("1/3").error, "There are no fractions here: for 1/3 on line 1, write (/ 1 3).");
	for (let code of [`(${"y".repeat(15000)} 1)`, `(define (f ${"z".repeat(15000)} if) 1)`, `(error (make-string 90000 #\\e))`, `(apply error (map (lambda (i) (make-string 300 #\\a)) (range 2000)))`,
		`(car (string->symbol (make-string 90000 #\\s)))`, `(define (${"f".repeat(15000)} x) x) (${"f".repeat(15000)})`, `(assert #f (make-string 90000 #\\m))`, `"${"q".repeat(15000)}`, `(hash-ref (make-hash) (make-string 90000 #\\k))`]) {
		r = lisp.run_lisp(code);
		assert(!r.ok && !r.bug && r.error.length <= lisp.LIMITS.error + 40, `${code.slice(0, 40)}: an error of ${r.error.length} characters`);
	}
	r = lisp.run_lisp(`(error (make-string 90000 #\\e) (make-string 300 #\\f))`);
	assert(r.error.length < lisp.LIMITS.error && r.error.startsWith("The program raised an error: eee"));

	// A name on its own is reported where it's written, in whichever text that is: a symbol
	// can't hold a place (one stands for every use of its name), so the pair that holds it does.
	r = file("(define x 1)", "missing");
	assert.deepStrictEqual([r.error, r.source, r.line], ["Unknown name: missing.", "code", 1], "not blamed on the file that ran before it");
	r = file("(define x 1)\n(define (f)\n  missing)", "(f)");
	assert.deepStrictEqual([r.source, r.line], ["file", 3], "not blamed on the code that called it");
	r = file("(define x 1)\n\n(if x\n    unknown-a\n    2)", "1");
	assert.deepStrictEqual([r.source, r.line], ["file", 4]);
	r = file("(define (g a b c) a)", "(g 1\n   2\n   unknown-b)");
	assert.deepStrictEqual([r.source, r.line], ["code", 3], "an argument's own line, in a call that spans several");
	r = file("(define (g a b c) a)", "(let ((p 1)\n      (q unknown-c))\n  p)");
	assert.deepStrictEqual([r.source, r.line], ["code", 2]);
	r = file("(define (h)\n  (cond (#f 1)\n        (unknown-d 2)))", "(h)");
	assert.deepStrictEqual([r.source, r.line], ["file", 3]);
	r = file("(define v 1)", "(define w\n  unknown-e)");
	assert.deepStrictEqual([r.source, r.line], ["code", 2]);
	r = file("(define (k x)\n  (+ x 1))", "(k 1)\n(k\n  \"two\")");
	assert.deepStrictEqual([r.error, r.source, r.line], ["+ needs numbers, but was given \"two\".", "file", 2], "a built-in's complaint is still placed at its call");
	assert.deepStrictEqual([lisp.run_lisp("1\n2\nnowhere").line, lisp.run_lisp("(list 1\n 2\n nowhere)").line, lisp.run_lisp("(define a 1)\nelse").line], [3, 3, 2]);

	// The same name can't be bound twice at once, where it would be unclear which value won.
	for (let [code, name] of [["((lambda (x x) x) 1 2)", "x"], ["(define (f a b a) a)", "a"], ["(lambda (a . a) a)", "a"], ["(let ((a 1) (a 2)) a)", "a"], ["(let loop ((i 0) (i 1)) i)", "i"], ["(letrec ((f 1) (f 2)) f)", "f"], ["(do ((i 0) (i 1)) (#t i))", "i"]]) {
		assert(lisp_result(code).startsWith(`error: "${name}" is named twice: (`), `${code} gave ${lisp_result(code)}`);
	}
	assert.strictEqual(lisp_result("(let* ((a 1) (a (+ a 1))) (define (f x) (let ((x (* x 2))) x)) (f a))"), "4", "one after another is fine");

	// Positions in a string count UTF-16 units, so a character outside the basic plane takes
	// two, and string-ref gives the whole character at either. Nothing cut, printed or returned
	// ends in half of one; and half of one made on purpose leaves as the replacement character.
	let grin = "(integer->char 128512)";
	assert.strictEqual(lisp_result(`(let ((s (string-append "a" (make-string 1 ${grin}) "b"))) (list (string-length s) (string-ref s 0) (string=? (string-ref s 1) (string-ref s 2) (make-string 1 ${grin})) (string-ref s 3) (length (string->list s))))`), "(4 \"a\" #t \"b\" 3)");
	for (let code of [`(make-string 2000 ${grin})`, `(string-append "a" (make-string 2000 ${grin}))`, `(display "a") (display (make-string 3000 ${grin}))`, `(display (make-string 3000 ${grin}))`, `(error "a" (make-string 3000 ${grin}))`,
		`(car (string->symbol (string-append "a" (make-string 3000 ${grin}))))`, `(substring (make-string 2 ${grin}) 1 3)`, `(display (substring (make-string 2 ${grin}) 0 3))`, `(list (string-ref (substring (make-string 1 ${grin}) 1 2) 0))`]) {
		r = lisp.run_lisp(code);
		for (let text of [r.value, r.output, r.error]) {
			assert(text === undefined || text === null || text.isWellFormed(), `${code}: left as ${String(text).slice(-30)}`);
		}
		let tool = run_utility_tool({name: "run_lisp", input: {code}}, "Opus");
		assert(tool.content.isWellFormed() && tool.summary.isWellFormed() && tool.detail.blocks.every(b => b.isWellFormed()), `${code}: the tool's result`);
	}
	assert.strictEqual(lisp_result(`(substring (make-string 2 ${grin}) 1 3)`), "\"\ufffd\ufffd\"");

	// The host's line about a run is for a terminal: control characters in it are spelt out.
	let esc = run_utility_tool({name: "run_lisp", input: {code: "(display (string (integer->char 27) \"[2J\" (integer->char 7) (integer->char 155) (integer->char 8238)))\n(integer->char 27)"}}, "Opus");
	assert(esc.content.includes("\u001b[2J") && esc.content.endsWith("=> \"\u001b\""), "the model gets what its program made");
	assert(!/[\u0000-\u001f\u007f-\u009f\u202e]/.test(esc.summary) && esc.summary.endsWith("(2 lines, 18 steps): => \"\\u001b\""), esc.summary);
	let printed = run_utility_tool({name: "run_lisp", input: {code: "(display (string (integer->char 27) \"[2J\"))"}}, "Opus");
	assert.strictEqual(printed.summary, "ran a Lisp program, (display (string (integer->char 27) \"[2J\")) (1 line, 7 steps): printed \\u001b[2J");
	let quoted = run_utility_tool({name: "run_lisp", input: {code: "(car \"\u001b[31m\")"}}, "Opus");
	assert(!quoted.summary.includes("\u001b") && quoted.summary.includes("\\u001b[31m"), "in the program's text and in an error, too");

	// A line break that was printed was meant, apart from the one that ends the output.
	let content = (code) => run_utility_tool({name: "run_lisp", input: {code}}, "Opus").content;
	assert.strictEqual(content("(newline)"), "Printed:\n");
	assert.strictEqual(content("(print 1) (newline) (print 2) (newline) (newline) 3"), "Printed:\n1\n\n2\n\n\n=> 3");
	assert.strictEqual(content("(print 1)"), "Printed:\n1");
	assert.strictEqual(content("(display \"\")").slice(0, 36), "The program ran, but printed nothing");
	assert.strictEqual(content("(newline) (car 5)"), "Error: car needs a pair, but was given 5.\nPrinted before the error:\n");
	assert.strictEqual(run_utility_tool({name: "run_lisp", input: {code: "(newline)"}}, "Opus").summary, "ran a Lisp program, (newline) (1 line, 1 step): printed a blank line");
});

test("lisp, after a second audit: a table's keys stay as they were filed, whoever is handed them", () => {
	// A key the table hands out is a copy: changing a vector in it, even one inside a list,
	// changes nothing in the table. It used to be the table's own, which then no longer matched
	// the place it was filed under.
	let table = "(define h (make-hash)) (hash-set! h (vector 1) 'a) (hash-set! h (list 'in (vector 2)) 'b)";
	let after = "(list (hash-keys h) (hash-ref h #(1) 'gone) (hash-ref h '(in #(2)) 'gone) (hash-ref h #(9) 'none) (hash-ref h '(in #(9)) 'none) (hash-count h))";
	let intact = "((#(1) (in #(2))) a b none none 2)";
	for (let spoil of [
		"(for-each (lambda (k) (vector-set! (if (vector? k) k (cadr k)) 0 9)) (hash-keys h))",
		"(for-each (lambda (e) (vector-set! (if (vector? (car e)) (car e) (cadar e)) 0 9)) (hash->list h))",
		"(hash-for-each h (lambda (k v) (vector-set! (if (vector? k) k (cadr k)) 0 9)))",
	]) {
		assert.strictEqual(lisp_result(`${table} ${spoil} ${after}`), intact, spoil);
	}
	assert.strictEqual(lisp_result(`${table} (define seen '()) (hash-for-each h (lambda (k v) (set! seen (cons k seen)))) (reverse seen)`), "(#(1) (in #(2)))", "what's handed out is the key, as it was");

	// hash-update! files a new key as it was when given: neither the function nor the default,
	// which run before the entry is made, can change the vector in between, or put into it
	// something that could never have been a key.
	for (let [update, key] of [
		["(hash-update! h v (lambda (x) (vector-set! v 0 2) 99) 0)", "#(1)"],
		["(hash-update! h v (lambda (x) 99) (lambda () (vector-set! v 0 2) 0))", "#(1)"],
		["(hash-update! h v (lambda (x) (vector-set! v 0 (make-hash)) 99) 0)", "#(1)"],
		["(hash-update! h (list 'in v) (lambda (x) (vector-set! v 0 car) 99) 0)", "(in #(1))"],
	]) {
		assert.strictEqual(lisp_result(`(define h (make-hash)) (define v (vector 1)) ${update} (list (hash-keys h) (hash-ref h '${key} 'miss) (hash-ref h (car (hash-keys h)) 'miss) (hash-count h))`), `((${key}) 99 99 1)`, update);
	}
	assert.strictEqual(lisp_result("(define h (make-hash)) (define v (vector 1)) (hash-set! h v 5) (hash-update! h v (lambda (x) (hash-remove! h v) (vector-set! v 0 2) (+ x 1))) (list (hash-keys h) (hash-ref h #(1)))"), "((#(1)) 6)", "an entry the function removed comes back under its own key");

	// The copying is work, and is paid for; a list with no vector in it can't change, so it's
	// handed out as it is.
	let big = lisp.run_lisp("(define h (make-hash)) (hash-set! h (make-vector 20000 1) 1) (define n 0) (do ((i 0 (+ i 1))) ((= i 50)) (set! n (+ n (vector-length (car (hash-keys h)))))) n");
	assert(big.ok && big.value === "1000000" && big.steps > 50 * 20000, `${big.steps} steps to copy a key of 20,000 parts 50 times`);
	assert.strictEqual(lisp_result("(define k (list 1 (list 2 3))) (define h (make-hash)) (hash-set! h k 1) (list (eq? (car (hash-keys h)) k) (eq? (car (hash-keys h)) (car (hash-keys h))) (eq? (cadr (car (hash-keys h))) (cadr k)))"), "(#t #t #t)");
	assert.strictEqual(lisp_result("(define k (list 1 (vector 2))) (define h (make-hash)) (hash-set! h k 1) (list (eq? (car (hash-keys h)) k) (equal? (car (hash-keys h)) k))"), "(#f #t)");
});

test("lisp, after a second audit: whatever is built or walked at length is watched as it goes", () => {
	// The clock and the memory are looked at every 4,096 steps, so anything long has to pay as
	// it goes: range used to pay for a million numbers at once and then make them, and a list
	// of them, with neither looked at again until it was done.
	let every = 4096;
	for (let [code, items, passes, steps] of [
		["(range 1000000)", 1000000, 2, 1000002],										// The numbers, then the list.
		["(length (range 1000000))", 1000000, 3, 2000004],
		["(iota 500000 0 0.5)", 500000, 2, 500004],
		["(define xs (range 400000)) (length (append xs xs))", 400000, 6, 1600008],
		["(define xs (range 400000)) (length (reverse xs))", 400000, 5, 1200007],
		["(define xs (range 400000)) (length (list-copy xs))", 400000, 5, 1200007],
		["(define xs (range 400000)) (length (take xs 300000))", 300000, 5, 1000008],
		["(define xs (range 400000)) (apply + xs)", 400000, 3, 800008],
		["(length (vector->list (make-vector 100000 0)))", 100000, 2, 300007],
	]) {
		let r = lisp.run_lisp(code);
		assert(r.ok && r.checks >= passes * Math.floor(items / every), `${code}: looked at the clock ${r.checks} times, for ${passes} passes over ${items} items`);
		assert.strictEqual(r.steps, steps, `${code}: the same steps in all, paid once`);
	}

	// So a limit that's passed part-way through one built-in stops it there, not when it's done.
	let r = lisp.run_lisp("(range 1000000)", {seconds: 0.001});
	assert(!r.ok && /^The program ran for more than/.test(r.error) && r.steps > 0 && r.steps < 1000000, `stopped after ${r.steps} steps`);
	r = lisp.run_lisp("(define xs (range 1000000)) (length xs)", {max_steps: 1500000});
	assert(!r.ok && r.steps < 1500000 + 2 * every, `stopped after ${r.steps} steps`);
	assert.strictEqual(lisp.run_lisp("(+ 1 2)").checks, 1, "and once at the end of any run");
});

test("lisp, after a second audit: a result that fits is found, however big the numbers on the way", () => {
	// A range with a fractional step stops before its end, in either direction: the count
	// used to come from one division, which rounding can leave one out either way.
	assert.strictEqual(lisp_result("(list (range 0 0.07 0.01) (range 0.07 0 -0.01))"), "((0 0.01 0.02 0.03 0.04 0.05 0.06) (0.07 0.060000000000000005 0.05 0.04000000000000001 0.030000000000000006 0.020000000000000004 0.010000000000000009))");
	for (let [start, end, step, count] of [[8.7, 15.3, 0.2, 33], [8.2, 13, 0.4, 12], [7, 8.96, 0.49, 4], [0.1, 4.66, 0.38, 12], [5.8, -0.68, -0.72, 10], [5.7, 0.74, -0.62, 9], [5.8, -2.18, -0.21, 39], [7.3, 12.97, 0.27, 22],
		[0, 1, 0.1, 10], [0, 0.3, 0.1, 3], [1, 0, -0.25, 4], [0, 1, 0.3, 4], [0.5, 0.5, 0.1, 0], [0, 1, -0.1, 0], [1.5, 4, 1, 3], [0, 2.5, 1, 3]]) {
		let before = (x) => step > 0 ? x < end : x > end;
		assert(before(start + (count - 1) * step) || count === 0, "the test's own count");
		assert(!before(start + count * step), "the test's own count");
		assert.strictEqual(lisp_result(`(let ((r (range ${start} ${end} ${step}))) (list (length r) (every (lambda (x) (${step > 0 ? "<" : ">"} x ${end})) r)))`), `(${count} #t)`, `(range ${start} ${end} ${step})`);
	}
	assert.strictEqual(lisp_result("(list (range 0 10 +inf.0) (range 5 0 -inf.0) (range 3) (range 1 10 3) (range 10 1 -3) (range 9007199254740990 9007199254740992))"), "((0) (5) (0 1 2) (1 4 7) (10 7 4) (9007199254740990 9007199254740991))");
	assert.strictEqual(lisp_result("(range 0 +inf.0)"), "error: range would make +inf.0 numbers; it can make from 0 to 1,000,000.");
	assert.strictEqual(lisp_result("(list (range (expt 10 20) (+ (expt 10 20) 3)) (range (expt 10 20) (- (expt 10 20) 5) -2) (iota 2 (expt 10 20)) (range (expt 10 20) (+ (expt 10 20) 2) 0.5) (range 1 4 (expt 10 400)))"),
		"((100000000000000000000 100000000000000000001 100000000000000000002) (100000000000000000000 99999999999999999998 99999999999999999996) (100000000000000000000 100000000000000000001) (100000000000000000000.0 100000000000000000000.0 100000000000000000000.0 100000000000000000000.0) (1))", "the last but one: with a step that isn't exact, every term is a double, the nearest to its exact value");
	assert.strictEqual(lisp_result("(range (expt 10 400))"), "error: range would make +inf.0 numbers; it can make from 0 to 1,000,000.");
	assert.strictEqual(lisp_result("(range 9007199254740990 9007199254740993)"), "(9007199254740990 9007199254740991 9007199254740992)", "past where a double is exact");

	// The count is taken from the terms that are made: exact ones are compared exactly with the
	// end, whatever kind of number the end is, and never counted as the doubles nearest them.
	for (let [code, want] of [
		["(range 0 1e16 3333333333333333)", "(0 3333333333333333 6666666666666666 9999999999999999)"],
		["(range 4 9007199254740996.0 9007199254740991)", "(4 9007199254740995)"],
		["(range 9007199254740993 9007199254740994.0)", "(9007199254740993)"],
		["(range 9007199254740995 9007199254740996.0)", "(9007199254740995)"],
		["(let ((r (range 2735755250720909 13500616226365374.0 2152972195128893))) (list (length r) (last r) (< (last r) 13500616226365374.0)))", "(5 11347644031236481 #t)"],
		["(length (range (expt 10 400) 0.5 (- (expt 10 399))))", "10"],
		["(range 0 2.5)", "(0 1 2)"],
		["(range 3 0.5 -1)", "(3 2 1)"],
		["(iota 2 9007199254740993 0.5)", "(9007199254740992.0 9007199254740994.0)"],
		["(range 1e12)", "error: range would make 1000000000000 numbers; it can make from 0 to 1,000,000."],
	]) {
		assert.strictEqual(lisp_result(code), want, code);
	}

	// The sign of a power of -1 comes from the exponent itself, whichever way it points: as a
	// double, a big odd one is even.
	assert.strictEqual(lisp_result("(list (expt -1 -9007199254740993) (expt -1 -9007199254740992) (expt -1 9007199254740993) (expt -1 (- (expt 10 30) 1)) (expt -1 (- 1 (expt 10 30))) (expt 1 (- (expt 10 30))) (expt -1 -3) (expt -1 -4))"), "(-1 1 -1 -1 -1 1 -1 1)");
	assert.strictEqual(lisp_result("(list (expt -2.5 9007199254740993) (expt -2.5 9007199254740992) (expt -2.5 3) (expt -0.5 9007199254740993))"), "(-inf.0 +inf.0 -15.625 0)");
	assert.strictEqual(lisp_result("(list (even? 0) (odd? 0) (even? -3) (odd? -3) (even? 1e300) (odd? (expt 10 30)) (odd? (+ 1 (expt 10 30))) (odd? (- -1 (expt 10 30))) (even? (- (expt 10 30))) (odd? 9007199254740993) (even? -9007199254740993))"), "(#t #f #f #t #t #f #t #t #t #t #f)");
	let parity = lisp.run_lisp("(define big (- -1 (expt 10 9999))) (do ((i 0 (+ i 1)) (n 0 (+ n (if (odd? big) 1 0)))) ((= i 200000) n))");
	assert(parity.ok && parity.value === "200000", "asked of the last bit alone, so a big number costs no more than a small one");
	assert.strictEqual(lisp_result("(expt 0 -1)"), "error: expt: 0 to a negative power is a division by zero.");
	assert.strictEqual(lisp_result("(list (expt 0 0) (expt 0 5) (expt 2 -1) (expt 2 -2) (expt -2 -3) (expt 10 -2) (expt 10 -5) (expt 2 -1074) (expt 2 -1075) (expt 7 -9007199254740993) (expt (expt 10 5000) -1))"), "(1 0 0.5 0.25 -0.125 0.01 0.00001 5e-324 0 0 0)");

	// 1 over a whole number too big for a double is still an ordinary number, if a small one:
	// (expt x -1) is (/ 1 x), to the last bit, right down to the smallest double there is.
	for (let n of [1, 5, 22, 23, 100, 300, 308, 309, 320, 323, 324, 400]) {
		let want = String(Number(`1e-${n}`));
		assert.strictEqual(lisp_result(`(list (expt (expt 10 ${n}) -1) (expt 10 -${n}) (/ 1 (expt 10 ${n})) (/ (expt 10 50) (expt 10 ${n + 50})))`), `(${want} ${want} ${want} ${want})`, `1e-${n}`);
	}

	// Dividing whole numbers gives the nearest double, whatever their sizes: checked against how
	// JavaScript reads the same number written out, which is rounded correctly.
	let seed = 20261219;
	let random = (n) => {
		seed = (seed * 1103515245 + 12345) % 2147483648;
		return Math.floor(seed / 2147483648 * n);
	};
	let cases = [];
	for (let i = 0; i < 400; i++) {
		let digits = String(1 + random(9));
		for (let length = random(40); digits.length <= length;) {
			digits += random(10);
		}
		let places = i % 2 ? 290 + random(60) : random(400);			// Half of them near the bottom of a double's range, where there are fewer bits to round to.
		cases.push([`(/ ${i % 3 ? "" : "-"}${digits} (expt 10 ${places}))`, Number(`${i % 3 ? "" : "-"}${digits}e-${places}`)]);
	}
	for (let i = 0; i < cases.length; i += 20) {
		let part = cases.slice(i, i + 20);
		let r = lisp.run_lisp(`(for-each print (list ${part.map(c => c[0]).join(" ")}))`);
		assert(r.ok && !r.output_cut, r.error);
		assert.deepStrictEqual(r.output.trim().split("\n").map(Number), part.map(c => c[1] + 0), part.map(c => c[0]).join(" "));
	}

	// Arithmetic between a big whole number and a double is worked out before anything is
	// rounded, so a result within a double's range is found even when the whole number isn't.
	assert.strictEqual(lisp_result("(list (* (expt 10 400) 1e-200) (* 1e-200 (expt 10 400)) (/ (expt 10 400) 1e200) (/ 1e200 (expt 10 400)) (/ (- (expt 10 400)) 1e200) (+ (expt 2 1024) -8.98846567431158e307) (- (expt 2 1024) 8.98846567431158e307) (- 1e308 (expt 2 1024)) (- 1e308 (expt 10 309)))"),
		`(1e+200 1e+200 1e+200 1e-200 -1e+200 8.98846567431158e+307 8.98846567431158e+307 ${Number(BigInt(1e308) - 2n ** 1024n)} -inf.0)`);
	assert.strictEqual(lisp_result("(list (+ (expt 10 400) 1.5) (* (expt 10 400) 0.5) (* (- (expt 10 400)) 2.5) (* (expt 10 400) +inf.0) (- (expt 10 400) +inf.0) (/ (expt 10 400) -inf.0) (/ +inf.0 (- (expt 10 400))) (* (expt 10 20) 1.5) (/ 1.5 (expt 10 20)) (+ 9007199254740993 0.5))"),
		"(+inf.0 +inf.0 -inf.0 +inf.0 -inf.0 0 -inf.0 150000000000000000000.0 1.5e-20 9007199254740994.0)");

	// That working is paid for: a step for every few digits, and some for doing it at all.
	for (let [code, least] of [["(* (expt 10 9999) 1e-300)", 2000], ["(/ 1.5 (expt 10 9999))", 2000], ["(- (expt 10 9999) 0.5)", 2000], ["(expt (expt 10 9999) 0.0001)", 2000], ["(* (expt 10 20) 1.5)", 32], ["(expt 3 -5)", 32], ["(expt (expt 10 310) 0.5)", 32],
		["(expt (expt 10 9999) -1)", 1000], ["(expt -2.5 (expt 10 9999))", 1000], ["(/ (expt 10 9999) 3)", 1000], ["(range (expt 10 9999) (+ (expt 10 9999) 2))", 4000]]) {
		let r = lisp.run_lisp(code);
		assert(r.ok && r.steps > least && r.steps < least * 20, `${code}: ${r.steps} steps`);
	}

	// So is a power of one, and the angle two of them make.
	assert.strictEqual(lisp_result("(list (expt (expt 10 400) 0.5) (expt (expt 10 400) 0.25) (expt (expt 10 400) -0.5) (expt (expt 2 2000) 0.5) (expt (expt 10 400) 1.5) (expt (expt 10 400) -1.5) (expt (expt 10 400) +inf.0) (expt (expt 10 400) -inf.0))"),
		`(1e+200 1e+100 1e-200 ${2 ** 1000} +inf.0 0 +inf.0 0)`);
	assert.strictEqual(lisp_result("(list (nan? (expt (- (expt 10 400)) 0.5)) (expt (expt 4 600) 0.5) (sqrt (expt 4 600)))").replace(/\d{50,}/, "big"), `(#t ${2 ** 600} big)`);

	// A root of a whole number that's a perfect power comes out as the root itself, to the bit:
	// a half, a quarter and the like are taken as roots of whole numbers, not as powers of a
	// double near the number. sqrt of one that isn't a square is the nearest double too.
	for (let [base, power, exponent, root] of [[10, 600, 0.5, 10n ** 300n], [7, 400, 0.25, 7n ** 100n], [3, 1280, 0.125, 3n ** 160n], [10, 400, 0.75, 10n ** 300n], [99, 640, 0.015625, 99n ** 10n], [12, 320, 0.9375, 12n ** 300n], [10, 9984, 0.03125, 10n ** 312n]]) {
		assert.strictEqual(lisp_result(`(expt (expt ${base} ${power}) ${exponent})`), lisp_result(`(exact->inexact ${root})`), `(expt (expt ${base} ${power}) ${exponent})`);
		assert.strictEqual(lisp_result(`(expt (expt ${base} ${power}) -${exponent})`), lisp_result(`(/ 1 ${root})`), `(expt (expt ${base} ${power}) -${exponent})`);
	}
	assert.strictEqual(lisp_result("(list (expt (- (expt 2 1024) 1) 0.5) (sqrt (- (expt 2 1024) 1)) (sqrt (+ (expt 10 600) 1)) (sqrt (expt 10 601)) (sqrt (expt 10 31)) (sqrt (expt 10 9999)) (expt (expt 10 9999) -0.03125))"),
		`(${2 ** 512} ${2 ** 512} 1e+300 ${Math.sqrt(10) * 1e300} ${Math.sqrt(1e31)} +inf.0 ${Number("3.3982083289425593e-313")})`);
	assert.strictEqual(lisp_result("(list (atan -0.0 (- (expt 10 30))) (atan -0.0 -1e30) (atan -0.0 (- (expt 10 400))) (atan 0 (- (expt 10 400))) (atan 1 (expt 10 20)) (atan (expt 10 20) 1e20))"), `(${-Math.PI} ${-Math.PI} ${-Math.PI} ${Math.PI} 1e-20 ${Math.PI / 4})`);
	assert.strictEqual(lisp_result("(list (atan (expt 10 400) (expt 10 399)) (atan 1 1) (atan (- (expt 10 400)) (- (expt 10 400))) (atan (expt 10 400) 1) (atan 1 (expt 10 400)) (atan 0 (- (expt 10 400))) (atan (expt 10 400) +inf.0) (atan (expt 10 400) 0) (atan (expt 10 400)))"),
		`(${Math.atan(10)} ${Math.PI / 4} ${-3 * Math.PI / 4} ${Math.PI / 2} 0 ${Math.PI} 0 ${Math.PI / 2} ${Math.PI / 2})`);

	// A value written out to go into a string is all of it or an error: padding on the left
	// used to give the end of the first 100,000 characters as if it were the end of the whole.
	let too_long = "error: (0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 1... comes to more than 100,000 characters written out, which is the limit for a string.";
	assert.strictEqual(lisp_result("(string-pad-right (range 30000) 5)"), "\"(0 1 \"", "the start of it needs no more than the start");
	for (let code of ["(string-pad-left (range 30000) 5)", "(string (range 30000))", "(format \"~a\" (range 30000))", "(format \"~s\" (range 30000))", "(string-length (string \"n: \" (range 30000)))"]) {
		assert.strictEqual(lisp_result(code), too_long, code);
	}
	assert.strictEqual(lisp_result("(list (string-pad-left (range 10) 5) (string-pad-right (range 10) 5) (string-pad-left 12345 3) (string-pad-left 42 5) (string-pad-left (range 15000) 6) (string-length (string (range 15000))))"), "(\" 8 9)\" \"(0 1 \" \"345\" \"   42\" \"14999)\" 78891)");

	// A default that's a function is called if it can be called with nothing, whether it's the
	// program's or built in; one that needs arguments is the default itself.
	assert.strictEqual(lisp_result("(define h (make-hash)) (list (hash-ref h 'x (lambda args 3)) (hash-ref h 'x list) (hash-ref h 'x (lambda () 1)) (hash-ref h 'x +) (hash-ref h 'x (lambda (a . more) a)) (hash-ref h 'x (lambda (a) a)) (hash-ref h 'x car) (hash-ref h 'x 'plain))"),
		"(3 () 1 0 #<function> #<function> #<function car> plain)");
	assert.strictEqual(lisp_result("(define h (make-hash)) (hash-update! h 'a (lambda (x) (cons 1 x)) list) (hash-update! h 'a (lambda (x) (cons 2 x)) list) (hash-update! h 'b (lambda (x) (cons 1 x)) (lambda args args)) (hash-update! h 'c procedure? car) (hash->list h)"), "((a 2 1) (b 1) (c . #t))");
	assert.strictEqual(lisp_result("(define h (make-hash)) (hash-table-update!/default h 'sum (lambda (f) (f 2 3)) +) (list ((hash-table-ref/default h 'sub +) 1 2) (procedure? (hash-table-ref/default h 'x (lambda () 1))) (hash-table-ref h 'x (lambda () 1)) (hash-table-ref/default h 'x 7) (hash-ref h 'sum))"), "(3 #t 1 7 5)",
		"under the /default names the default is the value itself, so a function can be one");
});

test("lisp, after a second audit: a name means one thing throughout the body it's in", () => {
	// A vector in a quasiquote is its items: only a list is ever an unquote, however a vector's
	// items happen to read.
	assert.strictEqual(lisp_result("(let ((x 4)) (list `#(unquote x) `#(a unquote x) `#(quasiquote x) `#(unquote-splicing x) `#(1 ,x) `#(,@(list x x)) `(#(unquote x) ,x) `(a . ,x) `(a unquote x)))"),
		"(#(unquote x) #(a unquote x) #(quasiquote x) #(unquote-splicing x) #(1 4) #(4 4) (#(unquote x) 4) (a . 4) (a . 4))");
	assert.strictEqual(lisp_result("(vector-length `#(unquote x))"), "2");

	// A letrec's names are its own from the start: a value can use the ones before it, a
	// function any of them, and one read too soon is an error, not whatever has that name outside.
	let too_soon = (name) => `error: "${name}" was used before it had its value. A name that a body defines (or a letrec binds) belongs to that body from its start, in place of anything outside with the same name, and gets its value when its define is reached. So it can be used by what comes after, and by any function once it's called, but not read before then.`;
	assert.strictEqual(lisp_result("(define x 10) (letrec ((y x) (x 5)) y)"), too_soon("x"));
	assert.strictEqual(lisp_result("(define b 9) (letrec* ((a b) (b 2)) a)"), too_soon("b"));
	assert.strictEqual(lisp_result("(letrec ((a (lambda () b)) (b (a))) b)"), too_soon("b"));
	assert.strictEqual(lisp_result("(letrec ((x x)) x)"), too_soon("x"));
	assert.strictEqual(lisp_result("(list (letrec ((a 1) (b (+ a 1))) (list a b)) (letrec ((a (lambda () b)) (b 2)) (a)) (letrec () 5) (letrec ((ev? (lambda (n) (if (= n 0) #t (od? (- n 1))))) (od? (lambda (n) (if (= n 0) #f (ev? (- n 1)))))) (ev? 100001)))"), "((1 2) 2 5 #f)");
	assert.strictEqual(lisp_result("(define x 10) (define inside (letrec ((y (begin (set! x 1) 2)) (x 5)) (list x y))) (list inside x)"), "((5 2) 10)", "a set! before its turn is to the letrec's own");
	assert.strictEqual(lisp_result("(letrec ((f (lambda (n) (if (= n 0) 'done (f (- n 1)))))) (f 300000))"), "done", "and its calls are still tail calls");

	// The names a body defines are the same: there from its start, so nothing in it means
	// something outside for a while and then the body's own.
	assert.strictEqual(lisp_result("(define x 10) (define (f) (define y x) (define x 5) y) (f)"), too_soon("x"));
	assert.strictEqual(lisp_result("(define x 10) (let () (define y x) (define x 5) y)"), too_soon("x"));
	assert.strictEqual(lisp_result("(define (f) (define g (lambda () h)) (g) (define h 1) h) (f)"), too_soon("h"));
	assert.strictEqual(lisp_result("(define x 10) (define (f) (begin (define y x) (define x 5)) y) (f)"), too_soon("x"), "a begin's forms are the body's");
	for (let [code, want] of [
		["(define x 10) (define (f) (define y x) y) (f)", "10"],
		["(define (f) (define (ev? n) (if (= n 0) #t (od? (- n 1)))) (define (od? n) (if (= n 0) #f (ev? (- n 1)))) (ev? 11)) (f)", "#f"],
		["(let () (define a 1) (define (g) (+ a b)) (define b 2) (g))", "3"],
		["(define (f x) (define x (+ x 1)) x) (f 1)", "2"],										// A parameter is already there, with its value.
		["(define (f) (define a 1) (define a (+ a 1)) a) (f)", "2"],
		["(define a 100) (define (f) (set! a 1) (define a 2) a) (list (f) a)", "(2 100)"],
		["(define a 100) (define (f c) (if c (define a 1)) a) (list (f #t) (f #f))", "(1 100)"],		// Inside an if, it's made when it's reached.
		["(define x 1) (define y x) (define x 2) (list x y)", "(2 1)"],							// As is every one at the top level.
		["(define (f . args) (define n (length args)) (list n args)) (f 1 2 3)", "(3 (1 2 3))"],
		["(define (f a . args) (define n (length args)) (list a n args)) (f 1 2 3)", "(1 2 (2 3))"],
		["((lambda args (define k 1) (cons k args)) 5 6)", "(1 5 6)"],
		["(define (f a) (define n 2) n) (f)", "error: f takes 1 argument, but was given 0."],
		["(define (f a) (define n 2) n) (f 1 2)", "error: f takes 1 argument, but was given 2."],
		["(define (f) (define n 2) n) (f 1)", "error: f takes 0 arguments, but was given 1."],
		["(do ((i 0 (+ i 1)) (acc '() (cons i acc))) ((= i 3) acc) (define t (* i 2)) t)", "(2 1 0)"],
		["(let loop ((i 0)) (define t (* i 2)) (if (< i 3) (loop (+ i 1)) t))", "6"],
		["(define (make) (define n 0) (lambda () (set! n (+ n 1)) n)) (define a (make)) (define b (make)) (a) (a) (list (a) (b))", "(3 1)"],
	]) {
		assert.strictEqual(lisp_result(code), want, code);
	}

	// A define goes to the scope it's written in, whatever the form around it is made of: a
	// cond with a => clause, and a case, keep a value in a scope of their own, which used to take
	// the define with it.
	for (let code of [
		"(let () (cond (#f #f) (else (define x 5))) x)",
		"(let () (cond (#f => identity) (else (define x 5))) x)",
		"(let () (cond (#f => identity) (5 => (lambda (v) (define x v)))) 5)",
		"(let () (case 1 ((1) (define x 5))) x)",
		"(let () (case 1 ((2) 0) (else (define x 5))) x)",
		"(let () (case 1 ((1) (cond (1 => (lambda (v) v))) (case 2 ((2) (cond (#f => car) (else (define x 5))))))) x)",
		"(define (f) (cond (#f => car) (else (define x 5))) x) (f)",
		"(cond (#f => car) (else (define x 5))) x",
		"(case 1 ((1) (define x 5))) x",
	]) {
		assert.strictEqual(lisp_result(code), "5", code);
	}
	assert.strictEqual(lisp_result("(define x 1) (define (f) (case 1 ((1) (define x 5))) x) (list (f) x)"), "(5 1)", "and no further out than that");

	// Nor does it matter that a form comes down to nothing but its one define, as a case or a
	// cond with only an else does, or an and of one thing: the body's names are those it's
	// written to define, so a define inside any of these is made when it's reached.
	for (let inner of ["(case 1 (else (define y 5)))", "(case 1 ((1) (define y 5)))", "(cond (else (define y 5)))", "(cond (#f 1) (else (define y 5)))", "(cond (#f => car) (else (define y 5)))", "(and (define y 5))", "(or (define y 5))", "(when #t (define y 5))", "(if #t (define y 5))"]) {
		assert.strictEqual(lisp_result(`${inner} y`), "5", inner);
		let r = lisp.run_lisp(`(define y 10) (define (f) (display y) ${inner} y) (list (f) y)`);
		assert.deepStrictEqual([r.output, r.value], ["10", "(5 10)"], `in a function: ${inner}`);
	}
	assert.strictEqual(lisp_result("(define (f x) (case x (else (define (sq n) (* n n)))) (sq x)) (f 3)"), "9");
	assert.strictEqual(lisp_result("(list (let* ((x 1) (y 2)) (define x (+ x 1)) (list x y)) (let* ((x 1)) (define z (+ x 1)) (define x 9) z) (let ((x 1) (y 2)) (define x (+ x 1)) (list x y)))"), "((2 2) 2 (2 2))", "a name a let* binds is already there, whichever of its lets has it");
	assert.strictEqual(lisp_result("(let* () (define a b) (define b 1) a)"), too_soon("b"));
	assert.strictEqual(lisp_result("(define (f v) (cond ((assv v '((1 . one) (2 . two))) => cdr) (else 'none))) (define (g v) (case v ((1 2) 'low) ((3) 'three) (else 'high))) (list (f 1) (f 2) (f 3) (g 1) (g 3) (g 9))"), "(one two none low three high)");
});

test("lisp, after a second audit: an error is placed at the form that failed, and output is cut once", () => {
	// What a set! or an assert is waiting on may be worked out anywhere; when it then fails,
	// that's reported where it's written. Both ways across a file and the code run after it.
	let lib = {name: "lib.scm", text: "(define (ok?)\n  (= 1 2))\n(define (check f)\n  (assert (f)))\n(define (store f)\n  (set! nowhere (f)))\n(define (check-with f)\n  (assert (f) (string \"n\" \"o\")))"};
	let placed = (code) => {
		let r = lisp.run_lisp(code, {file: lib});
		return [r.error, r.source, r.line];
	};
	assert.deepStrictEqual(placed("\n(set! missing (ok?))"), ["Unknown name: missing.", "code", 2]);
	assert.deepStrictEqual(placed("\n(assert (ok?))"), ["Assertion failed: (ok?)", "code", 2]);
	assert.deepStrictEqual(placed("\n\n(assert (ok?) (string \"no\"))"), ["Assertion failed (no): (ok?)", "code", 3]);
	assert.deepStrictEqual(placed("(assert\n  (ok?)\n  (string \"no\"))"), ["Assertion failed (no): (ok?)", "code", 1]);
	assert.deepStrictEqual(placed("(check (lambda ()\n\n\n\n\n  (= 1 2)))"), ["Assertion failed: (f)", "file", 4]);
	assert.deepStrictEqual(placed("(store (lambda ()\n\n\n\n\n\n\n  (= 1 2)))"), ["Unknown name: nowhere.", "file", 6]);
	assert.deepStrictEqual(placed("(check-with (lambda ()\n\n\n\n\n\n\n\n\n  (= 1 2)))"), ["Assertion failed (no): (f)", "file", 8]);
	assert.deepStrictEqual(placed("(define (later)\n  (set! also-missing\n    (ok?)))\n(later)"), ["Unknown name: also-missing.", "code", 2]);

	// Every form the compiler writes in terms of others reports on its own line, and none on line 0.
	for (let [code, line] of [
		["(define (f)\n  1)\n(case (f)\n  ((1) (car '())))", 4], ["(define (f)\n  1)\n(let loop ((i (f)))\n  (loop))", 4], ["(define (f)\n  1)\n(do ((i (f) (+ i 1)))\n    ((> i 2) (car i)))", 4],
		["(define (f)\n  #f)\n(cond ((f) 1)\n      (else => car))", 4], ["(define (f)\n  1)\n(when (f)\n  (vector-ref (vector) (f)))", 4], ["(define (f)\n  '(1))\n`(1\n  ,@(f)\n  ,(car (cdr (f))))", 5],
		["(define (f)\n  1)\n(letrec ((a (f))\n         (b (car a)))\n  b)", 4], ["(define (f)\n  1)\n(let* ((a (f))\n       (b (car a)))\n  b)", 4],
	]) {
		let r = lisp.run_lisp(code);
		assert(!r.ok && !r.bug && r.source === "code" && r.line === line, `${JSON.stringify(code)}: ${r.error} on line ${r.line}`);
	}

	// A built-in that calls a function is back on its own line when the function returns: a
	// limit met there is the built-in's. Of five budgets in a row, three end in for-each's own
	// steps and two in the function's.
	let lines = [];
	for (let budget = 2100; budget < 2105; budget++) {
		lines.push(lisp.run_lisp("(define (f x)\n  (+ x 1))\n(for-each f (range 1000))", {max_steps: budget}).line);
	}
	assert.deepStrictEqual(lines.sort(), [2, 2, 3, 3, 3]);

	// Once anything is left out of the output, nothing more goes in: what's kept is the start
	// of what was printed, and is marked as cut. A character of two units at the limit used to
	// vanish unmarked, or be skipped for the one-unit text printed after it.
	let grin = "(integer->char 128512)";
	let limit = lisp.LIMITS.output;
	for (let room of [0, 1, 2, 3]) {
		let r = lisp.run_lisp(`(display (make-string ${limit - room} #\\x)) (display ${grin}) (display "z") (newline) (print 1) (write 'w) (printf "~a" 2) (format #t "~a" 3)`);
		let all = `${"x".repeat(limit - room)}\u{1f600}z\n1\nw23`;
		let kept = room < 2 ? "x".repeat(limit - room) : all.slice(0, limit);
		assert.deepStrictEqual([r.output, r.output_cut], [kept, true], `with ${room} to spare`);
		assert(all.startsWith(r.output) && r.output.isWellFormed());
	}
	for (let [code, kept, cut] of [
		[`(display (make-string ${limit} #\\x))`, limit, false], [`(display (make-string ${limit} #\\x)) (display "")`, limit, false], [`(display (make-string ${limit} #\\x)) (newline)`, limit, true],
		[`(display (make-string ${limit - 2} #\\x)) (display ${grin})`, limit, false], [`(display (make-string ${limit - 1} #\\x)) (display ${grin})`, limit - 1, true], [`(display (make-string ${limit} #\\x)) (display ${grin})`, limit, true],
		[`(display (make-string ${limit - 1} #\\x)) (display (list ${grin}))`, limit, true], [`(display (make-string ${limit - 1} #\\x)) (write ${grin})`, limit, true], [`(display (make-string ${limit - 1} #\\x)) (print ${grin})`, limit - 1, true],
		[`(print (make-string ${limit - 1} #\\x))`, limit, false], [`(print (make-string ${limit} #\\x))`, limit, true], [`(display (make-string ${limit + 1} #\\x)) (display "after")`, limit, true],
	]) {
		let r = lisp.run_lisp(code);
		assert.deepStrictEqual([r.output.length, r.output_cut], [kept, cut], code);
	}
	let tool = run_utility_tool({name: "run_lisp", input: {code: `(display (make-string ${limit} #\\x)) (display ${grin}) (display "z")`}}, "Opus");
	assert(tool.content.includes("x".repeat(limit)) && !tool.content.includes("z") && tool.content.endsWith("(Cut off there: a run can print 4,000 characters.)"), tool.content.replace(/x{100,}/, "xxx"));
});

test("lisp, after a third audit: text made for a program is paid for, and a long walk stops at its budget", () => {
	// Writing a value out for a string costs a step for each item gone through, and only as
	// much is gone through as is wanted: the start of it, for padding on the right.
	let cost = (code) => lisp.run_lisp(`(define xs (range 10000)) ${code}`).steps - lisp.run_lisp("(define xs (range 10000)) 0").steps;
	for (let [code, least, most] of [["(string-pad-left xs 2)", 10000, 10100], ["(string xs)", 10000, 30000], ["(format \"~a\" xs)", 10000, 30000], ["(format \"~s\" (list xs xs))", 20000, 60000], ["(string-pad-right xs 2)", 1, 10], ["(string-pad-right xs 50)", 15, 40], ["(string-pad-right \"abc\" 2)", 1, 5], ["(string 5 \"abc\" 'd)", 1, 10]]) {
		assert(cost(code) >= least && cost(code) <= most, `${code}: ${cost(code)} steps`);
	}
	assert.strictEqual(lisp_result("(list (string-pad-right (range 100) 7) (string-pad-right (range 100) 7 #\\.) (string-pad-right '(1 2) 7 #\\.) (string-pad-right \"abcdef\" 3) (string-pad-left (range 100) 7) (string-pad-right (make-hash) 3))"), "(\"(0 1 2 \" \"(0 1 2 \" \"(1 2)..\" \"abc\" \" 98 99)\" \"#ha\")");
	let r = lisp.run_lisp("(define xs (range 15000)) (do ((i 0 (+ i 1))) ((= i 100)) (string-pad-left xs 2))");
	assert(r.ok && r.steps > 100 * 15000 && r.checks > 100 * 15000 / 4096, `${r.steps} steps, ${r.checks} looks at the clock: a loop of these is watched like any other`);

	// A walk along a list pays as it goes, so one that meets its budget stops there, not at the
	// end of the list: list? and list-tail used to finish the walk and then be charged for it.
	let setup = "(define xs (range 100000)) (define h (make-hash)) (hash-set! h 1 xs)";
	let budget = lisp.run_lisp(`${setup} 0`).steps + 10;
	for (let code of ["(list? xs)", "(list-tail xs 100000)", "(list-ref xs 99999)", "(length xs)", "(last xs)", "(reverse xs)", "(list-copy xs)", "(take xs 90000)", "(append xs xs)", "(apply + xs)", "(map (lambda (x) x) xs)", "(equal? xs (list-copy xs))",
		"(string xs)", "(string-pad-left xs 3)", "(format \"~a\" xs)", "(format \"~s\" h)", "(member 'x xs)", "(assv 'x xs)", "(filter odd? xs)", "(list->vector xs)", "(delete 5 xs)", "(sort xs)"]) {
		r = lisp.run_lisp(`${setup} ${code}`, {max_steps: budget});
		assert(!r.ok && /^The program used more than/.test(r.error) && r.steps <= budget + 4096, `${code}: stopped after ${r.steps - budget} steps past its budget`);
	}
	assert.strictEqual(lisp_result("(define xs (range 10000)) (list (list? xs) (list? (cons 1 2)) (list? '()) (length (list-tail xs 9000)) (list-ref xs 4096) (list-tail xs 10000))"), "(#t #f #t 1000 4096 ())");
	assert.strictEqual(lisp.run_lisp("(define xs (range 10000)) (list? xs) (list-tail xs 8192)").steps, lisp.run_lisp("(define xs (range 10000)) 0").steps + 10000 + 8192 + 4, "the same steps in all");

	// Big whole numbers in a run of them cost more than a step each, and long strings that are
	// alike cost more to compare than short ones: both are paid for.
	r = lisp.run_lisp("(length (iota 100000 9007199254740993))");
	assert(r.ok && r.steps > 5 * 100000, `${r.steps} steps for 100,000 big numbers`);
	let alike = "(define a (make-string 100000 #\\a)) (define b (string-append (make-string 99999 #\\a) \"a\"))";
	let apart = lisp.run_lisp(`${alike} 0`).steps;
	for (let [code, least] of [["(eq? a b)", 90], ["(equal? a b)", 90], ["(equal? (list a a) (list b b))", 180], ["(memv b (list a))", 90], ["(sort (list a b))", 300], ["(string-prefix? a b)", 3000], ["(string-suffix? a b)", 3000], ["(assoc b (list (list a)))", 90]]) {
		let steps = lisp.run_lisp(`${alike} ${code}`).steps - apart;
		assert(steps >= least && steps <= least * 4 + 20, `${code}: ${steps} steps`);
	}
	assert.strictEqual(lisp_result(`${alike} (list (eq? a b) (eq? a (string-append "x" (substring b 1 100000))) (equal? a b) (string-prefix? "ab" "abc") (string-suffix? "bc" "abc") (string-prefix? "b" "abc") (sort (list "b" "a" "ab")) (eq? "" ""))`), "(#t #f #t #t #t #f (\"a\" \"ab\" \"b\") #t)");

	// The slots a call makes for the names its body defines are paid for when they're made,
	// whether or not the body gets as far as defining them.
	assert.strictEqual(lisp.run_lisp("(define (f) (define a 1) (define b 2) (define c 3) 0) (f)").steps - lisp.run_lisp("(define (f) 0) (f)").steps, 3 + 3 * 2 + 1);
	r = lisp.run_lisp(`(define (f) (car 0) ${Array.from({length: 1000}, (_, i) => `(define a${i} 1)`).join(" ")}) (f)`);
	assert(r.error === "car needs a pair, but was given 0." && r.steps > 1000, `${r.steps} steps before the body's first form failed`);
});

test("lisp, after a third audit: a range is all of a kind and in order, a letrec's body is its own scope, and text is whole", () => {
	// With a big whole number and a step that isn't exact, every term is a double, rounded once
	// from its exact value. Exact terms used to appear wherever i times the step happened to be
	// whole, among rounded ones, and near a big number those fell either side of the end.
	assert.strictEqual(lisp_result("(let ((end (expt 2 60))) (list (range (- end 2) end 0.5) (range (+ end 2) end -0.5) (map (lambda (n) (= n end)) (range (- end 2) end 0.5))))"), "(() () ())", "no double is that near the end without being it");
	assert.strictEqual(lisp_result("(let* ((end (expt 2 60)) (up (range (- end 600) end 100.5)) (down (range (+ end 600) end -100.5))) (list (length up) (every (lambda (x) (< x end)) up) (apply <= up) (length down) (every (lambda (x) (> x end)) down) (apply >= down)))"), "(6 #t #t 5 #t #t)");
	let seed = 51;
	let random = (n) => {
		seed = (seed * 1103515245 + 12345) % 2147483648;
		return Math.floor(seed / 2147483648 * n);
	};
	for (let i = 0; i < 200; i++) {
		let base = `(expt 2 ${54 + random(20)})`;
		let step = [0.5, 1.5, 0.25, 2.5, 100.5, 7.75, 1000.5][random(7)] * (i % 2 ? -1 : 1);
		let [start, end] = i % 2 ? [`(+ ${base} ${random(5000)})`, base] : [`(- ${base} ${random(5000)})`, base];
		let code = `(let* ((end ${end}) (r (range ${start} end ${step}))) (list (every (lambda (x) (${step > 0 ? "<" : ">"} x end)) r) (or (null? r) (apply ${step > 0 ? "<=" : ">="} r)) (every inexact? r) (<= (length r) ${Math.ceil(5000 / Math.abs(step))})))`;
		assert.strictEqual(lisp_result(code), "(#t #t #t #t)", code);
	}
	// For ordinary numbers a term is still exactly what (+ start (* i step)) gives, 0.30000000000000004
	// and all; and a whole-number step is multiplied exactly, however big the product.
	assert.strictEqual(lisp_result("(list (range 0 1 0.1) (equal? (iota 4 0.5 3002399751580331) (map (lambda (i) (+ 0.5 (* i 3002399751580331))) (list 0 1 2 3))) (iota 4 0.5 3002399751580331) (range 5e-324 27021597764218988.0 9007199254739662) (range 9007199254740990 9007199254741000 1.5) (range 1e18 (+ (expt 10 18) 3) 0.5))"),
		"((0 0.1 0.2 0.30000000000000004 0.4 0.5 0.6000000000000001 0.7000000000000001 0.8 0.9) #t (0.5 3002399751580331.5 6004799503160662 9007199254740994.0) (5e-324 9007199254739662 18014398509479324.0) (9007199254740990 9007199254740992.0 9007199254740992.0 9007199254740994.0 9007199254740996.0 9007199254740998.0)"
		+ " (1000000000000000000.0 1000000000000000000.0 1000000000000000000.0 1000000000000000000.0 1000000000000000000.0 1000000000000000000.0))");
	assert.strictEqual(lisp_result("(list (range 3) (range 0 2 0.5) (range 0.5 3) (range 5 3 -0.5) (range (expt 10 20) (+ (expt 10 20) 2)) (iota 3 (expt 10 20) 0.5) (iota 3 1 0.5))"),
		"((0 1 2) (0 0.5 1 1.5) (0.5 1.5 2.5) (5 4.5 4 3.5) (100000000000000000000 100000000000000000001) (100000000000000000000.0 100000000000000000000.0 100000000000000000000.0) (1 1.5 2))");

	// A letrec's names and their values share a scope, and its body is another, inside: what the
	// body defines isn't there for the values, nor for a function made among them.
	assert.strictEqual(lisp_result("(define x 1) (list (letrec ((y x)) (define x 2) (list x y)) (letrec ((f (lambda () x))) (define x 2) (list x (f))) (letrec* ((y x) (z (+ y 1))) (define x 2) (list x y z)) (letrec* ((f (lambda () x))) (define x 2) (list x (f))) x)"), "((2 1) (2 1) (2 1 2) (2 1) 1)");
	assert.strictEqual(lisp_result("(list (letrec ((a 1)) (define b a) (define a 2) (list a b)) (letrec ((a 1) (f (lambda () a))) (define a 2) (list a (f))) (letrec ((ev? (lambda (n) (if (= n 0) #t (od? (- n 1))))) (od? (lambda (n) (if (= n 0) #f (ev? (- n 1)))))) (define n 7) (ev? n)))"), "((2 1) (2 1) #f)");
	assert(lisp_result("(letrec ((a 1)) (define c d) (define d 1) c)").startsWith("error: \"d\" was used before it had its value."), "the body's own names are still the body's from its start");
	assert(lisp_result("(define x 1) (letrec ((y x) (x 5)) (define z 0) y)").startsWith("error: \"x\" was used before it had its value."), "and the letrec's own are the letrec's");
	assert.strictEqual(lisp_result("(letrec ((loop (lambda (n acc) (if (= n 0) acc (loop (- n 1) (+ acc 1)))))) (define start 300000) (loop start 0))"), "300000", "a call that ends the body is still a tail call");

	// Text a program asks for is the whole value or an error. The printer stops at 50 deep,
	// which is right for showing a value (a vector can hold itself), but in a string the "..."
	// it leaves made two different values the same text.
	let nest = "(define (nest v n) (do ((i 0 (+ i 1)) (x v (list x))) ((= i n) x)))";
	let too_deep = /^error: \(+\.\.\. is nested more than 50 deep, which is too deep to write out as a string\.$/;
	assert.strictEqual(lisp_result(`${nest} (list (equal? (nest 1 51) (nest 2 51)) (string=? (format "~s" (nest 1 51)) (format "~s" (nest 2 51))) (string-length (string (nest 1 51))))`), "(#f #f 103)");
	for (let code of ["(format \"~s\" (nest 1 52))", "(format \"~a\" (nest 1 52))", "(string (nest 1 52))", "(string-pad-left (nest 1 52) 5)", "(string-pad-right (nest 1 52) 60)", "(string \"x\" (list (nest 1 52)))"]) {
		assert(too_deep.test(lisp_result(`${nest} ${code}`)), `${code}: ${lisp_result(`${nest} ${code}`)}`);
	}
	assert.strictEqual(lisp_result(`${nest} (string-pad-right (nest 1 60) 5)`), "\"(((((\"", "the start of it is all there");
	let shown = lisp.run_lisp(`${nest} (display (nest 1 60)) (nest 2 60)`);
	assert(shown.ok && shown.output.includes("(...)") && shown.value.includes("(...)"), "shown, it's still abbreviated");
	let loop = "(define v (vector 1 2)) (vector-set! v 0 v)";
	assert(/^error: #\(#\(.* is nested more than 50 deep/.test(lisp_result(`${loop} (string v)`)));
	assert(lisp.run_lisp(`${loop} (display v) v`).ok && lisp_result(`${loop} (string-pad-right v 6)`) === "\"#(#(#(\"");
});

test("lisp, after a third audit: roots, zeros, NaN, a misplaced splice, and a program's own line numbers", () => {
	// A fractional power of a big whole number is a root of that number, whether or not the
	// number would fit in a double: making a double of it first rounds twice.
	assert.strictEqual(lisp_result("(let ((x 10000000000000001)) (list (exact->inexact x) (expt (square x) 0.5) (expt (square (square x)) 0.25) (expt (* x x x x x x x x) 0.125) (sqrt (square x)) (expt (+ 1 (square x)) 0.5) (expt (square x) -0.5)))"),
		"(10000000000000000.0 10000000000000000.0 10000000000000000.0 10000000000000000.0 10000000000000001 10000000000000002.0 9.999999999999999e-17)");
	for (let x of ["9007199254740993", "9007199254740995", "123456789012345678901", "340282366920938463463374607431768211457", "(+ (expt 10 150) 12345)"]) {
		assert.strictEqual(lisp_result(`(let ((x ${x})) (list (= (expt (square x) 0.5) (exact->inexact x)) (= (expt (square (square x)) 0.25) (exact->inexact x)) (= (expt (square x) -0.5) (/ 1 x)) (= (expt (square x) 1.5) (exact->inexact (* x x x)))))`), "(#t #t #t #t)", x);
	}
	// Right down among the smallest doubles, where there are fewer bits to round to.
	assert.strictEqual(lisp_result("(list (expt 257237054143704671238670606417942 -9.5) (expt 544584527003677006658 -14.875) (expt (expt 4 1050) -0.5) (expt (expt 4 1074) -0.5) (expt (expt 4 1075) -0.5) (expt (* 9 (expt 4 1073)) -0.5))"), `(1.2642457121767314e-308 3.556548170864175e-309 ${2 ** -1050} 5e-324 0 5e-324)`);
	assert.strictEqual(lisp_result("(list (expt (expt 10 20) 0.3) (nan? (expt (- (expt 10 20)) 0.5)) (expt (expt 3 40) 0.5) (expt (expt 10 20) 1.5) (expt (expt 10 20) -1.5) (expt (expt 10 20) +inf.0) (expt (expt 10 20) -inf.0))"), `(${Math.pow(1e20, 0.3)} #t 3486784401 1e+30 1e-30 +inf.0 0)`);

	// A zero keeps its sign beside a big whole number, as beside a small one; atan can tell.
	let pi = String(Math.PI);
	assert.strictEqual(lisp_result("(list (atan (* -0.0 10) -1) (atan (* -0.0 (expt 10 30)) -1) (atan (* (expt 10 30) -0.0) -1) (atan (/ -0.0 (expt 10 30)) -1) (atan (* -0.0 (- (expt 10 30))) -1) (atan (/ -0.0 (- (expt 10 30))) -1) (atan (/ 0 (- (expt 10 30))) -1) (atan (/ 0 -5) -1) (atan (* 0 (expt 10 30)) -1))"),
		`(-${pi} -${pi} -${pi} -${pi} ${pi} ${pi} -${pi} -${pi} ${pi})`);
	assert.strictEqual(lisp_result("(list (* 0 (expt 10 30)) (* (expt 10 30) 0) (/ 0 (expt 10 30)) (+ -0.0 (expt 10 30)) (= 0 (* -0.0 (expt 10 30))))"), "(0 0 0 1000000000000000000000000000000 #t)");

	// A NaN is the same thing as a NaN wherever things are told apart, as it already was for a
	// hash key and so for delete-duplicates; only = says it isn't equal to itself.
	assert.strictEqual(lisp_result("(define n (- +inf.0 +inf.0)) (list (equal? n n) (eqv? n n) (eq? n n) (= n n) (if (memv n (list 1 n)) #t #f) (if (member n (list 1 n)) #t #f) (assv n (list (cons n 1))) (assoc n (list (cons n 2))) (length (delete-duplicates (list n n 1))) (equal? (list n) (list n)) (equal? (vector 1 n) (vector 1 n)) (case n ((1) 0) (else 9)) (let ((h (make-hash))) (hash-set! h n 5) (hash-set! h (list n) 6) (list (hash-ref h n) (hash-ref h (list n)))) (equal? n 1) (equal? 0 -0.0))"),
		"(#t #t #t #f #t #t (+nan.0 . 1) (+nan.0 . 2) 2 #t #t 9 (5 6) #f #t)");

	// ,@ belongs in a list or a vector: alone, or after a dot, it's a mistake, and used to be
	// quietly kept as data.
	let misplaced = /^error: ,@ puts the items of a list into the list or vector around it, so it can't stand alone or come after a dot: ,@/;
	for (let code of ["(let ((x 1)) `,@(list x))", "(quasiquote (unquote-splicing (list 1)))", "`(1 . ,@(list 2))", "`(1 unquote-splicing (list 2))", "`(1 (2 . ,@(list 3)))"]) {
		assert(misplaced.test(lisp_result(code)), `${code}: ${lisp_result(code)}`);
	}
	assert.strictEqual(lisp_result("(list `(,@(list 1 2)) `(0 ,@(list 1 2) 3) `#(,@(list 1 2)) `(1 ,@(list 2) . ,(+ 1 2)) `(,@'() . 5) `(a `(b ,@(c))) '(1 unquote-splicing x))"), "((1 2) (0 1 2 3) #(1 2) (1 2 . 3) 5 (a `(b ,@(c))) (1 unquote-splicing x))");

	// Inside a quasiquote inside another, what's unquoted twice is worked out, wherever it is:
	// as an item, after a dot, in a vector after a dot; and ,,@ puts its items into the unquote
	// that's kept. A list that only happens to have one of these words in it is just a list.
	for (let [code, want] of [
		["`(1 `(2 ,@(3 ,@x)))", "(1 `(2 ,@(3 1 2)))"],
		["`(1 `(2 . ,(3 ,@x)))", "(1 `(2 unquote (3 1 2)))"],
		["`(1 `(2 . ,@(3 ,@x)))", "(1 `(2 unquote-splicing (3 1 2)))"],
		["`(1 `(a . ,@,(list 1 2)))", "(1 `(a unquote-splicing (1 2)))"],
		["`(1 `(a ,,@x))", "(1 `(a (unquote 1 2)))"],
		["`(1 `(a ,,@x c))", "(1 `(a (unquote 1 2) c))"],
		["`(1 `(2 . ,,@(list 3)))", "(1 `(2 unquote 3))"],
		["`(1 `(a ,@,@(list x x)))", "(1 `(a (unquote-splicing (1 2) (1 2))))"],
		["`#(1 `,,@(list 2))", "#(1 `,2)"],
		["`(a . `(b ,(c ,y)))", "(a quasiquote (b ,(c 5)))"],
		["`(1 . #(,y))", "(1 . #(5))"],
		["`(1 . #(a ,@x))", "(1 . #(a 1 2))"],
		["`(1 ,y unquote y)", "(1 5 . 5)"],
		["`(please unquote this now)", "(please unquote this now)"],
		["`(the words quasiquote and unquote-splicing are long)", "(the words quasiquote and unquote-splicing are long)"],
		["`(a `(b ,(c ,y)))", "(a `(b ,(c 5)))"],
		["`(a `(b ,(c ,@x)))", "(a `(b ,(c 1 2)))"],
	]) {
		assert.strictEqual(lisp_result(`(define x '(1 2)) (define y 5) ${code}`), want, code);
	}
	assert.strictEqual(lisp_result("`(unquote)"), "error: This \"unquote\" isn't written the way it should be: (unquote)");

	// A program's lines are numbered from its first, blank or not, and the host's line about a
	// run counts them the same way: it used to say two lines, with an error on line 4.
	let blank = run_utility_tool({name: "run_lisp", input: {code: "\n\n(define x 1)\n(car x)\n\n"}}, "Opus");
	assert.strictEqual(blank.summary, "ran a Lisp program, (define x 1) (car x) (4 lines, 4 steps), error on line 4: car needs a pair, but was given 1.");
	assert.strictEqual(blank.content, "Error on line 4: car needs a pair, but was given 1.");
	assert.strictEqual(blank.detail.blocks[0], "\n\n(define x 1)\n(car x)", "and the host's copy is the program as it was numbered");
	let folder = {read: () => ({name: "lib.scm", text: "\n\n\n(define (f)\n  (car 1))\n\n"})};
	let saved = run_utility_tool({name: "run_lisp", input: {filename: "lib.scm", code: "\n(f)"}}, "Opus", {storages: {private: folder, shared: folder}});
	assert(saved.summary.includes("(7 lines, ") && saved.content.startsWith("Error on line 5 of lib.scm: ") && saved.detail.blocks[0].endsWith("when it ran\n\n\n\n(define (f)\n  (car 1))"), saved.summary);
	assert.strictEqual(run_utility_tool({name: "run_lisp", input: {code: "  (+ 1 2)  \n"}}, "Opus").summary, "ran a Lisp program, (+ 1 2) (1 line, 3 steps): => 3");
});

test("lisp: (help) names everything, and what the tool promises is there", () => {
	let r = lisp.run_lisp("(help)");
	assert(r.ok && r.value === null && !r.output_cut, "help fits in what a run can print");
	for (let name of lisp.FUNCTION_NAMES.concat(["define", "lambda", "let", "let*", "letrec", "if", "cond", "case", "and", "or", "when", "unless", "do", "begin", "set!", "quote", "quasiquote"])) {
		assert(r.output.split(/\s+/).includes(name), `help lists ${name}`);
	}
	let {UTILITY_TOOLS} = require("../src/utility_tools");
	let description = UTILITY_TOOLS.find(t => t.name === "run_lisp").description;
	for (let name of ["make-hash", "hash-ref", "hash-set!", "hash-update!", "sort", "range", "filter", "fold", "string-split", "string-join", "print", "display", "random", "help"]) {
		assert(description.includes(name) && lisp.FUNCTION_NAMES.includes(name), `${name} is described and exists`);
	}
	assert(description.includes("50,000,000 steps") && description.includes("4,000 characters") && description.includes("10,000 digits"), "the limits it states are the real ones");
	assert.deepStrictEqual([lisp.LIMITS.steps, lisp.LIMITS.output, lisp.LIMITS.digits], [50000000, 4000, 10000]);
});

test("run_lisp: the model gets what was printed and the last value; the host gets a line, and the program in full", () => {
	let run = (code) => run_utility_tool({name: "run_lisp", input: {code}}, "Opus");
	let r = run("(define (fact n)\n  (if (= n 0) 1 (* n (fact (- n 1)))))\n(print \"thirty:\" (fact 30))\n(fact 5)");
	assert.strictEqual(r.content, "Printed:\nthirty: 265252859812191058636308480000000\n=> 120");
	assert.strictEqual(r.summary, "ran a Lisp program, (define (fact n) (if (= n 0) 1 (* n (fact (- n 1))))) (print... (4 lines, 439 steps): => 120");
	assert.deepStrictEqual([r.is_error, r.announce, r.detail.blocks.length, r.detail.blocks[1]], [false, "", 2, r.content]);
	assert.strictEqual(run("(+ 1 2)").content, "=> 3");
	assert.strictEqual(run("(+ 1 2)").summary, "ran a Lisp program, (+ 1 2) (1 line, 3 steps): => 3");
	assert.strictEqual(run("(print 1)\n(print 2)").content, "Printed:\n1\n2");
	assert.strictEqual(run("(print 1)\n(print 2)").summary, "ran a Lisp program, (print 1) (print 2) (2 lines, 4 steps): printed 1 2");
	assert(run("(define x 5)").content.startsWith("The program ran, but printed nothing"));
	assert.strictEqual(run("(display 1)\n(car 5)").content, "Error on line 2: car needs a pair, but was given 5.\nPrinted before the error:\n1");
	assert.strictEqual(run("(car 5)").content, "Error: car needs a pair, but was given 5.", "no line number for a one-line program");
	assert.strictEqual(run("(car 5)").summary, "ran a Lisp program, (car 5) (1 line, 2 steps), error: car needs a pair, but was given 5.");
	assert.strictEqual(run("(let loop ((i 0)) (if (< i 200000) (loop (+ i 1)) i))").content, "=> 200000", "no word about steps for a run that used few");
	assert.strictEqual(run("(let loop ((i 0)) (if (< i 1000000) (loop (+ i 1)) i))").content, "=> 1000000\n(Used 9,000,008 of the 50,000,000 steps a run can take.)");
	r = run("(let loop ((i 0)) (when (< i 3000) (display \"ab\") (loop (+ i 1))))");
	assert(r.content.endsWith("ab\n(Cut off there: a run can print 4,000 characters.)"));
	r = run("(range 2000)");
	assert(r.content.endsWith("... (cut off: the value is longer than 2,000 characters)"));
	assert(!r.summary.includes("\n") && r.summary.length < 250, "the host's line stays one line");
});

test("run_lisp in the room: private, like a calculation, with the program kept in the host's transcript", async () => {
	let cfg = make_cfg({max_turns: 2, farewell_round: false, transcript_dir: temp_dir()});
	let program = "(define (count-r word)\n  (count (lambda (c) (char=? c #\\r)) (string->list word)))\n`(strawberry ,(count-r \"strawberry\"))";
	let backend = fake_backend((name, req, n) => {
		if (name === "Opus" && n === 0) return file_step(tool("run_lisp", {code: program}), tool("run_lisp", {code: "(car '())"}));
		if (name === "Opus" && n === 1) return speak("Three, by my count.");
		return speak(`${name} ${n}`);
	});
	let room = new_room(cfg, backend, {template: "x", random: () => 0});
	let files = require("../src/transcript").attach_transcript(room, cfg);
	await room.run();

	let opus = backend.calls.filter(c => c.name === "Opus")[1].req;
	let results = opus.messages[opus.messages.length - 1].content.filter(b => b.type === "tool_result");
	assert.deepStrictEqual(results.map(b => [b.content, b.is_error === true]), [["=> (strawberry 3)", false], ["Error: car needs a list with something in it, but was given ().", true]]);
	let seen = last_user_text(backend.calls.find(c => c.name === "Sonnet").req);
	assert(seen.includes("Three, by my count.") && !seen.includes("strawberry") && !seen.includes("Lisp"), "the others see the message, and nothing of the program or its result");
	assert.deepStrictEqual(turns(room)[0].tool_ops.map(o => [o.tool, o.is_error]), [["run_lisp", false], ["run_lisp", true]]);
	let md = fs.readFileSync(files.md_path, "utf8");
	assert(md.includes("> *Opus ran a Lisp program, (define (count-r word) (count (lambda (c) (char=? c #\\r)) (s... (3 lines, 76 steps): => (strawberry 3).*"));
	assert(md.includes(`<details><summary>The program, and what came back</summary>\n\n\`\`\`\n${program}\n\`\`\`\n\n\`\`\`\n=> (strawberry 3)\n\`\`\`\n\n</details>`), "in full, with a fence its backtick can't close");
	assert(fs.readFileSync(files.jsonl_path, "utf8").includes("\"tool\":\"run_lisp\""));
});

test("run_lisp from a file: a saved program runs by name, alone or before the code, from either folder", () => {
	let root = temp_dir();
	let storages = {private: new_storage(root, "claude-opus-5-5"), shared: new_storage(root, "shared")};
	let library = "(define (square x)\n  (* x x))\n(define (first-of p)\n  (car p))";
	storages.private.write("lib.scm", library, "Opus");
	storages.private.write("main.scm", "(define (fact n) (if (= n 0) 1 (* n (fact (- n 1)))))\n(print \"twenty:\" (fact 20))\n(fact 5)", "Opus");
	storages.shared.write("Shared.scm", "(define greeting \"hello from the shared folder\")\ngreeting", "Sonnet");
	storages.private.write("broken.scm", "(define (f x)\n  (+ x 1)", "Opus");
	storages.private.write("notes.md", "; just a comment", "Opus");
	let run = (input, st = storages) => run_utility_tool({name: "run_lisp", input}, "Opus", {storages: st});

	// The file alone.
	let r = run({filename: "main.scm"});
	assert.deepStrictEqual([r.content, r.is_error, r.announce], ["Printed:\ntwenty: 2432902008176640000\n=> 120", false, ""]);
	assert.strictEqual(r.summary, "ran a Lisp program, main.scm (3 lines, 319 steps): => 120");
	assert.deepStrictEqual(r.detail.blocks, ["; main.scm, as it was when it ran\n" + storages.private.read("main.scm").text, r.content]);
	assert.strictEqual(run({filename: "main.scm", code: "  "}).content, r.content, "blank code is no code");

	// The file, then code that uses what it defined.
	r = run({filename: "lib.scm", code: "(square 12)"});
	assert.strictEqual(r.content, "=> 144");
	assert.strictEqual(r.summary, "ran a Lisp program, lib.scm, then (square 12) (5 lines, 9 steps): => 144");
	assert.deepStrictEqual(r.detail.blocks, ["; lib.scm, as it was when it ran\n" + library, "(square 12)", "=> 144"]);
	assert.strictEqual(run({filename: "lib.scm"}).content.slice(0, 41), "The program ran, but printed nothing, and", "a file of definitions alone has nothing to show");

	// The shared folder, by any spelling of the name the folder accepts; nothing is announced.
	r = run({filename: "shared.scm", folder: "shared"});
	assert.deepStrictEqual([r.content, r.announce], ["=> \"hello from the shared folder\"", ""]);
	assert.strictEqual(r.summary, "ran a Lisp program, Shared.scm in the shared folder (2 lines, 3 steps): => \"hello from the shared folder\"");

	// A mistake is placed in the text it's in: the file's line even when the code made the call.
	assert.strictEqual(run({filename: "lib.scm", code: "(first-of 5)"}).content, "Error on line 4 of lib.scm: car needs a pair, but was given 5.");
	assert.strictEqual(run({filename: "lib.scm", code: "(square 2)\n(square 'x)"}).content, "Error on line 2 of lib.scm: * needs numbers, but was given x.");
	assert.strictEqual(run({filename: "lib.scm", code: "(square 2)\n(cube 3)"}).content, "Error on line 2 of the code: Unknown name: cube.");
	assert.strictEqual(run({filename: "lib.scm", code: "(cube 3)"}).content, "Error in the code: Unknown name: cube.");
	assert.strictEqual(run({filename: "lib.scm", code: "(square 2"}).content, "Error in the code: The bracket opened on line 1 is never closed.");
	assert.strictEqual(run({filename: "broken.scm", code: "(print 1)"}).content, "Error in broken.scm: The bracket opened on line 1 is never closed.");
	assert.strictEqual(run({filename: "notes.md"}).content, "Error: notes.md has no program in it.");
	assert.strictEqual(run({filename: "lib.scm", code: 5}).content, "Error: code must be a string: what to run after the file.");
	assert.strictEqual(run({filename: "main.scm", code: "(load \"lib.scm\")"}).content.split("\n")[0], "Error in the code: Unknown name: load (to run a program saved in a folder, give run_lisp its filename; code given with it runs afterwards).");

	// A file that can't be had: the same messages the file tools give, the other folder included.
	assert.strictEqual(run({filename: "nowhere.scm"}).content, "Error: No file called nowhere.scm.");
	assert.strictEqual(run({filename: "shared.scm"}).content, "Error: No file called shared.scm in your private folder, but the shared folder has Shared.scm. To use that one, set folder to \"shared\".");
	assert.strictEqual(run({filename: "lib.scm", folder: "shared"}).content, "Error: No file called lib.scm in the shared folder, but your private folder has lib.scm. To use that one, set folder to \"private\".");
	assert.strictEqual(run({filename: "../lib.scm"}).is_error, true);
	assert.strictEqual(run({filename: 7}).content, "Error: filename must be the name of a file in a folder, for example \"primes.scm\".");
	assert.strictEqual(run({filename: "lib.scm", folder: "public"}).content, "Error: folder must be \"private\" or \"shared\".");
	assert.strictEqual(run({filename: "lib.scm"}, null).content, "Error: There are no folders in this room, so give the program as code.");
	assert.strictEqual(run({filename: "lib.scm"}, {private: null, shared: null}).content, "Error: There are no folders in this room, so give the program as code.");
	assert.strictEqual(run({filename: "nowhere.scm"}).summary, "tried run_lisp on \"nowhere.scm\", error: No file called nowhere.scm.");
	assert.strictEqual(run({}).content, "Error: code must be a non-empty string: the program to run. Or give filename, to run a program saved in a folder.");
	assert.strictEqual(run({}, null).content, "Error: code must be a non-empty string: the program to run.");

	// A file can be longer than code may be, since it isn't resent in every request; the host's
	// transcript then says how long it was instead of copying it.
	let long = `(define total (+ ${"1 ".repeat(15000)}))\ntotal`;
	storages.private.write("long.scm", long, "Opus");
	r = run({filename: "long.scm"});
	assert(long.length > lisp.LIMITS.code && r.content === "=> 15000");
	assert.deepStrictEqual(r.detail.blocks, [`; long.scm: ${long.length.toLocaleString("en-US")} characters, not copied here`, "=> 15000"]);
	assert.strictEqual(run({code: long}, null).content, `Error: The program is too long (${long.length.toLocaleString("en-US")} characters; at most 20,000).`);
	let too_long = lisp.run_lisp(undefined, {file: {name: "huge.scm", text: "1 ".repeat(50001)}});
	assert.deepStrictEqual([too_long.ok, too_long.error], [false, "huge.scm is too long (100,002 characters; at most 100,000)."]);

	// The file is read afresh each time, and running one changes nothing in the folder.
	storages.private.write("lib.scm", "(define (square x) (* x x x))", "Opus", true);
	assert.strictEqual(run({filename: "lib.scm", code: "(square 2)"}).content, "=> 8");
	assert.deepStrictEqual(storages.private.files().map(f => f.name).sort(), ["broken.scm", "lib.scm", "long.scm", "main.scm", "notes.md"]);
});

test("run_lisp from a file, in the room: one model saves a program in the shared folder, and another runs it", async () => {
	let root = temp_dir();
	let cfg = make_cfg({storage_dir: root, max_turns: 3, farewell_round: false, first_speaker: "Opus", transcript_dir: temp_dir()});
	let program = "(define (count-letter letter word)\n  (count (lambda (c) (char=? c letter)) (string->list word)))";
	let backend = fake_backend((name, req, n) => {
		if (name === "Opus" && n === 0) return file_step(tool("write_file", {folder: "shared", filename: "letters.scm", content: program}));
		if (name === "Opus" && n === 1) return speak("There's a letter counter in the shared folder, @Sonnet.");
		if (name === "Sonnet" && n === 0) return file_step(tool("run_lisp", {filename: "letters.scm", folder: "shared", code: "(count-letter #\\r \"strawberry\")"}), tool("run_lisp", {filename: "letters.scm"}));
		if (name === "Sonnet" && n === 1) return speak("It says three.");
		return speak(`${name} ${n}`);
	});
	let room = new_room(cfg, backend, {template: "x", random: () => 0});
	let files = require("../src/transcript").attach_transcript(room, cfg);
	await room.run();

	let sonnet = backend.calls.filter(c => c.name === "Sonnet")[1].req;
	let results = sonnet.messages[sonnet.messages.length - 1].content.filter(b => b.type === "tool_result").map(b => b.content);
	assert.deepStrictEqual(results, ["=> 3", "Error: No file called letters.scm in your private folder, but the shared folder has letters.scm. To use that one, set folder to \"shared\"."]);
	let haiku = last_user_text(backend.calls.find(c => c.name === "Haiku").req);
	assert(haiku.includes("It says three.") && haiku.includes("Opus created letters.scm in the shared folder") && !haiku.includes("ran a Lisp") && !haiku.includes("=> 3"), "writing the shared file is announced; running it isn't");
	let md = fs.readFileSync(files.md_path, "utf8");
	assert(md.includes("> *Sonnet ran a Lisp program, letters.scm in the shared folder, then (count-letter #\\r \"strawberry\") (3 lines, 71 steps): => 3.*"));
	assert(md.includes(`\`\`\`\n; letters.scm in the shared folder, as it was when it ran\n${program}\n\`\`\`\n\n\`\`\`\n(count-letter #\\r "strawberry")\n\`\`\`\n\n\`\`\`\n=> 3\n\`\`\``));

	// With folders, the tool takes a filename and nothing is required; without them it takes code alone.
	let with_folders = sonnet.tools.find(t => t.name === "run_lisp");
	assert.deepStrictEqual([Object.keys(with_folders.input_schema.properties), with_folders.input_schema.required, with_folders.strict], [["code", "filename", "folder"], undefined, undefined]);
	assert(with_folders.description.includes("give its filename here") && room.participants[0].system === "x");
	let bare = new_room(make_cfg(), fake_backend(() => speak("x")), {template: "x"}).participants[0].tools.find(t => t.name === "run_lisp");
	assert.deepStrictEqual([Object.keys(bare.input_schema.properties), bare.input_schema.required], [["code"], ["code"]]);
	assert(!bare.description.includes("filename"));
});

test("dice: defaults, ranges, bad input, and a fair spread", () => {
	let r = run_utility_tool({name: "roll_dice", input: {}}, "Opus", () => 4);
	assert.strictEqual(r.content, "You rolled a d6: 4. Everyone sees this result.");
	assert.strictEqual(r.announce, "Opus rolled a d6: 4.");
	let seq = [2, 5, 6];
	r = run_utility_tool({name: "roll_dice", input: {sides: 6, count: 3}}, "Haiku", () => seq.shift());
	assert.strictEqual(r.announce, "Haiku rolled 3d6: 2, 5, 6 (total 13).");
	for (let input of [{sides: 1}, {sides: 1001}, {sides: 2.5}, {count: 0}, {count: 101}, {sides: "6"}, {count: {}}]) {
		assert.strictEqual(run_utility_tool({name: "roll_dice", input}, "Opus").is_error, true, JSON.stringify(input));
	}
	let counts = [0, 0, 0, 0, 0, 0, 0];
	for (let i = 0; i < 600; i++) {
		let v = Number(/: (\d+)\./.exec(run_utility_tool({name: "roll_dice", input: {}}, "Opus").content)[1]);
		counts[v]++;
	}
	assert.strictEqual(counts[0], 0);
	assert(counts.slice(1).every(c => c > 50), `each face turns up: ${counts.slice(1)}`);
});

test("append_file: creates, adds a line break when needed, and respects limits", () => {
	let st = new_storage(temp_dir(), "Opus");
	let run = (input) => run_file_tool(st, tool("append_file", input), "Opus");
	assert.strictEqual(run({filename: "log.md", content: "one"}).content, "Created log.md (now 3 bytes).");
	run({filename: "log.md", content: "two"});
	run({filename: "LOG.md", content: "\nthree\n"});
	run({filename: "log.md", content: "four"});
	assert.strictEqual(st.read("log.md").text, "one\ntwo\nthree\nfour");
	st.write("big.md", "x".repeat(LIMITS.file_bytes - 2), "t");
	assert.strictEqual(run({filename: "big.md", content: "yyy"}).is_error, true, "an append can't exceed the file limit");
	assert.strictEqual(st.read("big.md").text.length, LIMITS.file_bytes - 2, "and the file is unchanged");
	assert.strictEqual(run({filename: "log.md"}).is_error, true, "content is required");
});

test("search_files: plain text, case-insensitive by default, with line numbers", () => {
	let st = new_storage(temp_dir(), "Opus");
	st.write("a.md", "The Badger\nno match here\nbadger again", "t");
	st.write("b.md", "a (badger) with [brackets] and .* stars", "t");
	let search = (input) => run_file_tool(st, tool("search_files", input), "Opus");
	assert.strictEqual(search({query: "badger"}).content, "a.md:1: The Badger\na.md:3: badger again\nb.md:1: a (badger) with [brackets] and .* stars");
	assert.strictEqual(search({query: "Badger", case_sensitive: true}).content, "a.md:1: The Badger");
	assert.strictEqual(search({query: "badger", filename: "b.md"}).content, "b.md:1: a (badger) with [brackets] and .* stars");
	assert.strictEqual(search({query: ".*"}).content, "b.md:1: a (badger) with [brackets] and .* stars", "patterns are just text");
	assert.strictEqual(search({query: "zebra"}).content, "No matches.");
	st.write("many.md", "hit\n".repeat(150), "t");
	assert(search({query: "hit"}).content.endsWith("(Stopped at 100 matches.)"));
	for (let bad of [{}, {query: ""}, {query: 5}, {query: "x".repeat(201)}, {query: "a", filename: "../a.md"}, {query: "a", filename: {}}]) {
		assert.strictEqual(search(bad).is_error, true, JSON.stringify(bad).slice(0, 40));
	}
});

test("write_file won't replace a file the model hasn't read, unless asked to", () => {
	let st = new_storage(temp_dir(), "Haiku");
	st.write("notes.md", "from an earlier session", "t");
	let write = (input) => run_file_tool(st, tool("write_file", input), "Haiku");
	let r = write({filename: "notes.md", content: "new"});
	assert.strictEqual(r.is_error, true);
	assert(r.content.includes("you haven't read it in this session"));
	assert.strictEqual(st.read("notes.md").text, "from an earlier session", "the predecessor's note survives");
	run_file_tool(st, tool("read_file", {filename: "Notes.md"}), "Haiku");
	assert.strictEqual(write({filename: "notes.md", content: "new"}).is_error, false, "fine once read");
	assert.strictEqual(write({filename: "notes.md", content: "newer"}).is_error, false, "and after writing it yourself");
	st.write("other.md", "old", "t");
	assert.strictEqual(write({filename: "other.md", content: "replaced", overwrite: true}).is_error, false, "overwrite: true is explicit");
	run_file_tool(st, tool("edit_file", {filename: "notes.md", old_text: "newer", new_text: "edited"}), "Haiku");
	run_file_tool(st, tool("append_file", {filename: "notes.md", content: "more"}), "Haiku");
	assert.strictEqual(write({filename: "notes.md", content: "still fine"}).is_error, false, "own edits and appends keep it current");
	assert.strictEqual(write({filename: "brand-new.md", content: "x"}).is_error, false, "new files need no reading");
});

test("shared folder: a change by someone else since your read blocks a blind rewrite", () => {
	let root = temp_dir();
	let shared = new_storage(root, "shared");
	let storages = (name) => ({private: new_storage(root, name), shared});
	let opus = {key: "Opus", stamp: "Opus (Claude Opus 5.5, claude-opus-5-5)"};
	let haiku = {key: "Haiku", stamp: "Haiku (Claude Haiku 5.5, claude-haiku-5-5)"};
	let r = run_file_tool(storages("Opus"), tool("write_file", {folder: "shared", filename: "story.md", content: "Once"}), opus);
	assert.strictEqual(r.announce, "Opus created story.md in the shared folder.");
	assert.strictEqual(r.summary, "created story.md (4 bytes) in the shared folder");
	run_file_tool(storages("Haiku"), tool("read_file", {folder: "shared", filename: "story.md"}), haiku);
	r = run_file_tool(storages("Opus"), tool("append_file", {folder: "shared", filename: "story.md", content: "upon a time"}), opus);
	assert.strictEqual(r.announce, "Opus added to story.md in the shared folder.");
	r = run_file_tool(storages("Haiku"), tool("write_file", {folder: "shared", filename: "story.md", content: "Haiku's version"}), haiku);
	assert.strictEqual(r.is_error, true);
	assert(r.content.includes("has changed since you last read it"));
	assert.strictEqual(shared.read("story.md").text, "Once\nupon a time", "Opus's addition survives");
	run_file_tool(storages("Haiku"), tool("read_file", {folder: "shared", filename: "story.md"}), haiku);
	assert.strictEqual(run_file_tool(storages("Haiku"), tool("write_file", {folder: "shared", filename: "story.md", content: "v2"}), haiku).is_error, false);
	assert(shared.listing().includes("last written by Haiku (Claude Haiku 5.5, claude-haiku-5-5)"));
	assert.strictEqual(run_file_tool(storages("Opus"), tool("read_file", {folder: "elsewhere", filename: "story.md"}), opus).is_error, true);
	assert.strictEqual(run_file_tool({private: storages("Opus").private, shared: null}, tool("list_files", {folder: "shared"}), opus).content, "Error: There's no shared folder in this room.");
	assert(!run_file_tool(storages("Opus"), tool("write_file", {filename: "mine.md", content: "x"}), opus).announce, "private changes aren't announced");
});

test("shared folder: a file missing from the folder named, but in the other one, is pointed out", () => {
	let root = temp_dir();
	let shared = new_storage(root, "shared");
	let mine = new_storage(root, "Opus");
	let run = (name, input, storages = {private: mine, shared}) => run_file_tool(storages, tool(name, input), "Opus");
	shared.write("Sky.svg", "<svg/>", "Luna");
	mine.write("notes.md", "mine", "Opus");

	// The usual slip: reading with folder "shared", then leaving folder off the edit.
	let r = run("edit_file", {filename: "sky.svg", old_text: "<svg/>", new_text: "<svg></svg>"});
	assert.strictEqual(r.content, "Error: No file called sky.svg in your private folder, but the shared folder has Sky.svg. To use that one, set folder to \"shared\".");
	assert.strictEqual(r.summary, "tried edit_file on \"sky.svg\", error: " + r.content.slice("Error: ".length));
	assert.strictEqual(shared.read("Sky.svg").text, "<svg/>", "nothing is edited on the model's behalf");
	for (let [name, input] of [["read_file", {}], ["delete_file", {}], ["rename_file", {new_name: "x.svg"}], ["search_files", {query: "svg"}]]) {
		assert(run(name, Object.assign({filename: "Sky.svg"}, input)).content.includes("but the shared folder has Sky.svg"), name);
	}

	r = run("read_file", {filename: "notes.md", folder: "shared"});
	assert.strictEqual(r.content, "Error: No file called notes.md in the shared folder, but your private folder has notes.md. To use that one, set folder to \"private\".");

	// In neither folder, or with no other folder to look in, the plain message stands.
	assert.strictEqual(run("read_file", {filename: "nowhere.md"}).content, "Error: No file called nowhere.md.");
	assert.strictEqual(run("read_file", {filename: "nowhere.md", folder: "shared"}).content, "Error: No file called nowhere.md.");
	assert.strictEqual(run("read_file", {filename: "Sky.svg"}, {private: mine, shared: null}).content, "Error: No file called Sky.svg.");
	assert.strictEqual(run("read_file", {filename: "Sky.svg"}, mine).content, "Error: No file called Sky.svg.");
});

test("in the room: shared changes and dice are announced to others; private tools are not", async () => {
	let root = temp_dir();
	let backend = fake_backend((name, req, n) => {
		if (name === "Opus" && n === 0) return file_step(
			tool("write_file", {folder: "shared", filename: "story.md", content: "Once upon a time"}),
			tool("write_file", {filename: "private.md", content: "secret"}),
			tool("calculate", {expression: "6*7"}),
			tool("roll_dice", {sides: 20}),
		);
		if (name === "Opus" && n === 1) return speak("Started a story in the shared folder.");
		return speak(`${name} ${n}`);
	});
	let room = new_room(make_cfg({storage_dir: root, max_turns: 2, farewell_round: false}), backend, {template: "x", random: () => 0});
	await room.run();

	assert(fs.existsSync(path.join(root, "shared", "story.md")));
	let seen = last_user_text(backend.calls.find(c => c.name === "Sonnet").req);
	assert(seen.includes("<notice>Opus created story.md in the shared folder.</notice>"));
	assert(/<notice>Opus rolled a d20: \d+\.<\/notice>/.test(seen), "the dice roll is public");
	assert(!seen.includes("private.md") && !seen.includes("42"), "private files and calculations stay private");
	let opus_step2 = backend.calls.filter(c => c.name === "Opus")[1].req;
	let results = opus_step2.messages[opus_step2.messages.length - 1].content.map(b => b.content);
	assert.strictEqual(results[2], "6*7 = 42", "Opus gets its calculation");
	assert(/^You rolled a d20: \d+\./.test(results[3]));
	let opus_later = backend.calls.filter(c => c.name === "Opus")[2];
	assert(!opus_later || !last_user_text(opus_later.req).includes("Opus created story.md"), "no notice about your own change");
	assert.deepStrictEqual(turns(room)[0].tool_ops.map(o => o.tool), ["write_file", "write_file", "calculate", "roll_dice"]);
});

test("envelopes: anyone opens unless sealed, once, and the contents are fixed", () => {
	let {new_envelopes, ENVELOPE_LIMITS} = require("../src/utility_tools");
	let envelopes = new_envelopes();
	let run = (who, name, input) => run_utility_tool({name, input}, who, {envelopes});

	let r = run("Sonnet", "create_envelope", {label: "  my   number ", content: "337", sealed: true});
	assert.strictEqual(r.announce, "Sonnet created and sealed envelope #1: \"my number\". Only Sonnet can open it.");
	assert(!r.summary.includes("337") && !r.announce.includes("337"), "sealing reveals nothing");
	assert(r.content.includes("It's sealed, so only you can open it, with open_envelope, number 1"));

	assert.strictEqual(run("Opus", "open_envelope", {numbers: [1]}).content, "Error: Envelope #1 is sealed: only Sonnet can open it.");
	assert.strictEqual(run("Sonnet", "open_envelope", {number: 2}).is_error, true);
	assert.strictEqual(run("Sonnet", "open_envelope", {number: "1"}).is_error, true);
	r = run("Sonnet", "open_envelope", {number: 1});
	assert.strictEqual(r.announce, "Sonnet opened envelope #1 (\"my number\"): 337");
	assert.strictEqual(run("Sonnet", "open_envelope", {number: 1}).content, "Error: Envelope #1 is already open.");

	let bid = run("Luna", "create_envelope", {label: "round 1 bid", content: "5"});
	assert.strictEqual(bid.announce, "Luna created envelope #2: \"round 1 bid\".");
	assert(bid.content.includes("Anyone can open it"));
	assert(bid.content.includes("keep the contents out of your message to the room"), "a reminder at the moment it matters");
	run("Sol", "create_envelope", {label: "round 1 bid", content: "4"});
	r = run("Sol", "open_envelope", {numbers: [2, 3]});
	assert.strictEqual(r.announce, "Sol opened 2 envelopes: Luna's envelope #2 (\"round 1 bid\"): 5; and envelope #3 (\"round 1 bid\"): 4",
		"one call reveals the round, naming whose each one is");

	for (let bad of [{label: "", content: "x"}, {label: "x", content: ""}, {label: "x".repeat(101), content: "x"},
		{label: "x", content: "y".repeat(2001)}, {label: 5, content: "x"}, {label: "x", content: {toString() { throw new Error("boom"); }}}]) {
		assert.strictEqual(run("Opus", "create_envelope", bad).is_error, true, JSON.stringify(bad).slice(0, 40));
	}
	for (let i = envelopes.list.length; i < ENVELOPE_LIMITS.count; i++) {
		run("Opus", "create_envelope", {label: "filler", content: "x"});
	}
	assert(run("Opus", "create_envelope", {label: "one too many", content: "x"}).content.includes(`at most ${ENVELOPE_LIMITS.count}`));
	assert.strictEqual(run_utility_tool({name: "create_envelope", input: {label: "x", content: "y"}}, "Opus").is_error, true, "no envelopes without a room");
});

test("envelopes in the room: created in secret, opened in public, sealed ones opened on leaving, shown to the host at close", async () => {
	let backend = fake_backend((name, req, n) => {
		if (name === "Sonnet" && n === 0) return file_step(tool("create_envelope", {label: "my number", content: "337"}));
		if (name === "Sonnet" && n === 1) return speak("Sealed. Guess away.");
		if (name === "Haiku" && n === 0) return file_step(tool("create_envelope", {label: "hidden role", content: "the spy", sealed: true}), tool("create_envelope", {label: "my bid", content: "6"}));
		if (name === "Haiku" && n === 1) return leave("I'll head off.");
		if (name === "Sonnet" && n === 2) return file_step(tool("open_envelope", {number: 1}));
		if (name === "Opus" && n === 0) return file_step(tool("create_envelope", {label: "prediction", content: "rain tomorrow"}));
		return speak(`${name} ${n}`);
	});
	let cfg = make_cfg({max_turns: 4, farewell_round: false, first_speaker: "Sonnet", transcript_dir: temp_dir()});
	let room = new_room(cfg, backend, {template: "x", random: () => 0});
	let files = require("../src/transcript").attach_transcript(room, cfg);
	await room.run();

	let views = backend.calls.map(c => ({name: c.name, text: c.req.messages.map(m => JSON.stringify(m.content)).join("\n")}));
	let opus_views = views.filter(v => v.name === "Opus").map(v => v.text).join("\n");
	assert(opus_views.includes("Sonnet created envelope #1: \\\"my number\\\"."), "Opus hears about the envelope");
	let before_open = views.filter(v => v.name === "Opus")[0].text;
	assert(!before_open.includes("337"), "but not what's in it");
	let sonnet_after = views.filter(v => v.name === "Sonnet").pop().text;			// Sonnet's turn after Haiku left.
	assert(sonnet_after.includes("Haiku is leaving, so the room has opened envelope #3 (\\\"hidden role\\\")"), "Haiku's secret opens as it leaves");
	assert(sonnet_after.includes("\"): the spy"));
	assert(!sonnet_after.includes("\"my bid\"): 6"), "an envelope anyone can open stays sealed when its sealer leaves");

	let kinds = room.log.map(e => e.kind === "notice" ? e.text : (e.kind === "tool_op" ? `op:${e.summary.slice(0, 18)}` : e.kind));
	assert(kinds.indexOf("Haiku has left the room.") > kinds.findIndex(k => k.startsWith("op:left with an env")), "opened before the departure notice");

	let md = fs.readFileSync(files.md_path, "utf8");
	let close_at = md.indexOf("The room is now closed.");
	assert(md.indexOf("never opened envelope #2 (\"prediction\")") !== -1, "Opus's unopened envelope goes to the host");
	assert(md.indexOf("rain tomorrow") > md.indexOf("created envelope #2") && md.indexOf("rain tomorrow") < close_at, "revealed only at the close");
	assert(md.indexOf("created envelope #1 (\"my number\")") < md.indexOf("337"), "the host's transcript doesn't spoil it when it's created");
	assert(!views.some(v => v.name !== "Opus" && v.text.includes("rain tomorrow")), "and no other model ever sees the never-opened envelope");
});

// ------------------------------------------------------------------------------------------------
// Rounds and deals, both built on envelopes.

test("rounds: one envelope each, nothing opened or looked into until all are in, then revealed together", () => {
	let {new_envelopes, envelope_status} = require("../src/utility_tools");
	let envelopes = new_envelopes();
	let roster = ["Opus", "Sonnet", "Haiku", "Luna"];
	let present = roster.slice();
	let run = (who, name, input) => run_utility_tool({name, input}, who, {envelopes, roster, present});

	let r = run("Opus", "start_round", {label: " round 1   guess "});
	assert(r.announce.startsWith("Opus started round 1: \"round 1 guess\", for Opus, Sonnet, Haiku and Luna. Those in it: each files one envelope in it (create_envelope with round 1)"), r.announce);
	assert(r.content.endsWith("You're in it, so file yours too."));
	assert.strictEqual(run("Opus", "start_round", {label: "x", participants: ["Opus", "Nobody"]}).content, "Error: There's nobody called Nobody here. In the room: Opus, Sonnet, Haiku and Luna.");
	assert.strictEqual(run("Opus", "start_round", {label: "x", participants: ["luna", "@Luna"]}).content, "Error: Luna is listed twice in participants.");
	for (let bad of [{label: ""}, {label: "x", participants: []}, {label: "x", participants: "Opus"}, {label: "x", participants: [3]}, {}]) {
		assert.strictEqual(run("Opus", "start_round", bad).is_error, true, JSON.stringify(bad));
	}
	assert.strictEqual(envelopes.rounds.length, 1, "a refused round isn't started");

	r = run("Sonnet", "create_envelope", {label: "guess", content: "a heron", round: 1});
	assert.strictEqual(r.announce, "Sonnet filed envelope #1 in round 1 (\"round 1 guess\"): \"guess\". Still to file: Opus, Haiku and Luna.");
	assert(!r.summary.includes("heron") && r.content.includes("keep the contents out of your message"));
	run("Opus", "create_envelope", {label: "guess", content: "a crane", round: 1});

	// Nobody opens one, or looks inside another's; and who's missing is said by name only.

	assert.strictEqual(run("Haiku", "open_envelope", {numbers: [1]}).content, "Error: Envelope #1 was filed in round 1 (\"round 1 guess\"), so it opens with the round: round_action, with \"reveal\".");
	assert.strictEqual(run("Haiku", "peek_envelope", {numbers: [1]}).content, "Error: Envelope #1 was filed in a round, so only Sonnet can look inside until the round is revealed.");
	assert(run("Sonnet", "peek_envelope", {numbers: [1]}).content.includes("a heron"), "your own, you can check");
	r = run("Haiku", "round_action", {round: 1, action: "reveal"});
	assert.strictEqual(r.content, "Error: Round 1 (\"round 1 guess\") can't be revealed yet: still to file, Haiku and Luna. Filed so far: Opus and Sonnet.");
	assert.deepStrictEqual(envelope_status(envelopes, present), ["Round 1 (\"round 1 guess\") is open: filed, Opus and Sonnet; still to file, Haiku and Luna."]);

	// A change of mind is a new envelope, and the old one is shown too.

	r = run("Sonnet", "create_envelope", {label: "guess, revised", content: "a stork", round: 1});
	assert.strictEqual(r.announce, "Sonnet filed envelope #3 in round 1 (\"round 1 guess\"): \"guess, revised\". It replaces Sonnet's envelope #1; both will be shown when the round is revealed. Still to file: Haiku and Luna.");
	assert.strictEqual(run("Sonnet", "create_envelope", {label: "x", content: "y", round: 1, sealed: true}).content, "Error: An envelope filed in a round can't be sealed: the round opens them all together.");
	assert.strictEqual(run("Sonnet", "round_action", {round: 1, action: "withdraw"}).is_error, true, "what's filed stays filed");

	// Someone who withdraws, or is sitting out, isn't waited for.

	r = run("Haiku", "round_action", {round: 1, action: "withdraw"});
	assert.strictEqual(r.announce, "Haiku withdrew from round 1 (\"round 1 guess\"), and won't file. Still to file: Luna.");
	present.splice(present.indexOf("Luna"), 1);
	assert.deepStrictEqual(envelope_status(envelopes, present), ["Round 1 (\"round 1 guess\") is open: filed, Opus and Sonnet; withdrawn, Haiku; not waited for (left or sitting out), Luna."]);
	r = run("Opus", "round_action", {round: 1, action: "reveal"});
	assert.strictEqual(r.announce, "Opus revealed round 1 (\"round 1 guess\"): Opus's envelope #2 (\"guess\"): a crane; and Sonnet's envelope #3 (\"guess, revised\"): a stork; and Sonnet's earlier envelope #1 (\"guess\"), replaced by #3: a heron. Not in it: Haiku withdrew; Luna didn't file (left or sitting out)");
	assert(envelopes.list.every(e => e.opened));
	assert.strictEqual(run("Luna", "create_envelope", {label: "late", content: "x", round: 1}).content, "Error: Round 1 (\"round 1 guess\") has already been revealed.");
	assert.strictEqual(run("Opus", "round_action", {round: 1, action: "reveal"}).is_error, true);
	assert.deepStrictEqual(envelope_status(envelopes, present), []);

	// Calling one off: nothing is shown, then or later.

	present.push("Luna");
	run("Luna", "start_round", {label: "votes", participants: ["Luna", "Opus"]});
	assert.strictEqual(run("Haiku", "create_envelope", {label: "vote", content: "x", round: 2}).content, "Error: You're not in round 2 (\"votes\"): it's for Luna and Opus.");
	assert.strictEqual(run("Haiku", "round_action", {round: 2, action: "withdraw"}).is_error, true);
	assert.strictEqual(run("Luna", "round_action", {round: 2, action: "reveal"}).content, "Error: Round 2 (\"votes\") can't be revealed yet: still to file, Luna and Opus.");
	run("Luna", "create_envelope", {label: "vote", content: "Opus did it", round: 2});
	r = run("Opus", "create_envelope", {label: "vote", content: "Luna did it", round: 2});
	assert(r.announce.endsWith("Everyone has filed, so round 2 can be revealed."), r.announce);
	r = run("Haiku", "round_action", {round: 2, action: "abort"});
	assert.strictEqual(r.announce, "Haiku aborted round 2 (\"votes\"), without revealing it. The 2 envelopes filed in it stay closed for good.");
	assert(!r.announce.includes("did it") && !r.content.includes("did it"));
	assert.strictEqual(run("Luna", "open_envelope", {numbers: [4]}).content, "Error: Envelope #4 was filed in round 2 (\"votes\"), which was aborted, so it stays closed.");
	assert.strictEqual(run("Luna", "round_action", {round: 2, action: "reveal"}).content, "Error: Round 2 (\"votes\") was aborted.");
	assert.strictEqual(envelopes.unopened().length, 2, "kept for the host's transcript when the room closes");

	run("Luna", "start_round", {label: "empty"});
	assert.strictEqual(run("Luna", "round_action", {round: 3, action: "abort"}).announce, "Luna aborted round 3 (\"empty\"), without revealing it. Nothing had been filed.");
	for (let bad of [{round: 9, action: "reveal"}, {round: "1", action: "reveal"}, {round: 1, action: "open"}, {}]) {
		assert.strictEqual(run("Opus", "round_action", bad).is_error, true, JSON.stringify(bad));
	}
	run("Luna", "create_envelope", {label: "an ordinary one", content: "x", sealed: true});
	assert.deepStrictEqual(envelope_status(envelopes, present), ["Closed envelopes: #6 (Luna, \"an ordinary one\", sealed)."], "envelopes in a round are listed with it, not here");
});

test("deal: shuffled by the room, each hand known only to its holder, and the whole deal kept for later", () => {
	let {new_envelopes, envelope_status} = require("../src/utility_tools");
	let envelopes = new_envelopes();
	let roster = ["Opus", "Sonnet", "Haiku", "Luna"];
	let run = (who, input, random_int) => run_utility_tool({name: "deal", input}, who, {envelopes, roster, present: roster, random_int});

	let r = run("Opus", {label: "roles", items: ["villager", "villager", "wolf", "seer"], to: ["Sonnet", "haiku", "Opus"]}, (lo, hi) => lo);
	assert.deepStrictEqual(r.entry.hands, {Sonnet: ["villager"], Haiku: ["wolf"], Opus: ["seer"]}, "a Fisher-Yates shuffle, dealt in the order listed");
	assert.deepStrictEqual(r.entry.undealt, ["villager"]);
	assert.strictEqual(r.content, "You dealt \"roles\": one card each to Sonnet, Haiku and Opus. The room shuffled your list, so nobody, you included, has seen who got what; each of them has been shown their own, privately. Your own: seer. One card wasn't dealt, and stays hidden. The whole deal is in envelope #1, which nobody can look inside; anyone can open it, for everyone, when it's time to show who had what.");
	assert.strictEqual(r.entry.text, "Opus dealt \"roles\": one card each to Sonnet, Haiku and Opus, from a list only Opus has seen. The room shuffled it, so nobody, Opus included, knows who got what. One card wasn't dealt, and stays hidden. The whole deal is in envelope #1, which nobody can look inside; anyone can open it, for everyone, when it's time to show who had what.");
	assert.strictEqual(r.summary, "dealt \"roles\", one card each to Sonnet, Haiku and Opus, from 4 (envelope #1)");
	assert(!/wolf|seer|villager/.test(r.summary + r.announce + r.entry.text), "nothing public names a card");

	for (let who of roster) {
		assert.strictEqual(run_utility_tool({name: "peek_envelope", input: {numbers: [1]}}, who, {envelopes}).content, "Error: Envelope #1 holds a deal, so nobody can look inside it: it can only be opened, for everyone.");
	}
	assert.deepStrictEqual(envelope_status(envelopes, roster), ["Closed envelopes: #1 (Opus, \"deal: roles\", a deal)."]);
	let opened = run_utility_tool({name: "open_envelope", input: {numbers: [1]}}, "Luna", {envelopes});
	assert.strictEqual(opened.announce, "Luna opened Opus's envelope #1 (\"deal: roles\"): Sonnet: villager; Haiku: wolf; Opus: seer; not dealt: villager");

	r = run("Luna", {label: "hands", items: ["a", "b", "c", "d", "e", "f"], to: ["Opus", "Sonnet"], each: 3}, (lo, hi) => lo);
	assert.deepStrictEqual([r.entry.hands.Opus.length, r.entry.hands.Sonnet.length, r.entry.undealt.length], [3, 3, 0]);
	assert(r.content.includes("3 cards each to Opus and Sonnet.") && !r.content.includes("Your own") && !r.content.includes("dealt, and stay"), r.content);
	assert.strictEqual(run("Luna", {label: "x", items: ["a", "b"], to: ["Opus", "Sonnet"], each: 2}).content, "Error: 4 cards are needed (2 each for Opus and Sonnet), but items lists only 2.");
	assert.strictEqual(run("Luna", {label: "x", items: ["a", "b"], to: ["Opus", "Terra"]}).content, "Error: There's nobody called Terra here. In the room: Opus, Sonnet, Haiku and Luna.");
	for (let bad of [{label: "x", items: [], to: ["Opus"]}, {label: "x", items: ["a"], to: []}, {label: "", items: ["a"], to: ["Opus"]}, {label: "x", items: ["a", 2], to: ["Opus"]},
		{label: "x", items: ["a"], to: ["Opus"], each: 0}, {label: "x", items: "a", to: ["Opus"]}, {label: "x", items: ["a", "b"], to: ["Opus", "Opus"]}, {}]) {
		assert.strictEqual(run("Luna", bad).is_error, true, JSON.stringify(bad));
	}
	assert.strictEqual(envelopes.list.length, 2, "a refused deal leaves no envelope");

	// The wolf turns up everywhere, about equally often.

	let wolves = {Opus: 0, Sonnet: 0, Haiku: 0, Luna: 0};
	for (let i = 0; i < 400; i++) {
		let hands = run_utility_tool({name: "deal", input: {label: "roles", items: ["villager", "villager", "villager", "wolf"], to: roster}}, "Opus", {envelopes: new_envelopes(), roster}).entry.hands;
		wolves[roster.find(n => hands[n][0] === "wolf")]++;
	}
	assert(Object.values(wolves).every(n => n > 60 && n < 140), JSON.stringify(wolves));
});

test("rounds and deals in the room: private cards, a round that doesn't wait for someone sitting out, and status for all", async () => {
	let results = [];
	let statuses = {};
	let backend = fake_backend((name, req, n) => {
		let last = req.messages[req.messages.length - 1].content.filter(b => b.type === "tool_result").map(b => b.content);
		results.push(...last.map(r => `${name}: ${r}`));
		if (name === "Opus" && n === 0) return file_step(tool("deal", {label: "secret words", items: ["heron", "heron", "FAKE"], to: ["Opus", "Sonnet", "Haiku"]}), tool("start_round", {label: "who is the fake"}));
		if (name === "Opus" && n === 1) return speak("Cards are out. Vote when ready.");
		if (name === "Sonnet" && n === 0) return file_step(tool("create_envelope", {label: "vote", content: "Haiku", round: 1}), tool("room_status", {}));
		if (name === "Sonnet" && n === 1) return speak("Voted.");
		if (name === "Haiku" && n === 0) return {content: [{type: "text", text: "I'll sit this one out."}, tool("sit_out", {})], stop_reason: "tool_use", usage: usage()};
		if (name === "Opus" && n === 2) return file_step(tool("create_envelope", {label: "vote", content: "Sonnet", round: 1}), tool("round_action", {round: 1, action: "reveal"}), tool("open_envelope", {numbers: [1]}));
		if (name === "Opus" && n === 3) return speak("All shown.");
		return speak(`${name} ${n}`);
	}, {before_reply: (name, req, n) => {
		statuses[`${name} ${n}`] = last_user_text(req);
	}});
	let cfg = make_cfg({max_turns: 5, farewell_round: false, first_speaker: "Opus", transcript_dir: temp_dir()});
	let seq = [2, 0];								// Fisher-Yates picks: the deck stays heron, heron, FAKE.
	let room = new_room(cfg, backend, {template: "x", random: () => 0});
	let files = require("../src/transcript").attach_transcript(room, cfg);
	let real = require("crypto").randomInt;
	require("crypto").randomInt = (lo, hi) => seq.length > 0 ? seq.shift() : real(lo, hi);
	try {
		await room.run();
	} finally {
		require("crypto").randomInt = real;
	}

	let deal = room.log.find(e => e.kind === "deal");
	assert.deepStrictEqual([deal.author, deal.hands, deal.envelope], ["Opus", {Opus: ["heron"], Sonnet: ["heron"], Haiku: ["FAKE"]}, 1]);
	let said = (start) => results.find(r => r.startsWith(start)) || assert.fail(`${start}\n---\n${results.join("\n")}`);
	assert(said("Opus: You dealt \"secret words\": one card each to Opus, Sonnet and Haiku.").includes("Your own: heron."));

	// Each of the others is shown their own card, in the notice everyone gets, and no one else's.

	let view = (name) => room.build_view(room.get_participant(name)).messages.filter(m => m.role === "user").flatMap(m => m.content).filter(b => b.type === "text").map(b => b.text).join("\n");
	let first_sonnet = backend.calls.find(c => c.name === "Sonnet").req.messages.flatMap(m => m.content).map(b => b.text || "").join("\n");
	assert(first_sonnet.includes("<notice>Opus dealt \"secret words\": one card each to Opus, Sonnet and Haiku, from a list only Opus has seen."), first_sonnet);
	assert(first_sonnet.includes("Your card is: heron. Only you see this, so keep it out of your messages unless the game says otherwise.</notice>"));
	assert(!first_sonnet.includes("FAKE"), "Sonnet isn't shown Haiku's card");
	let first_haiku = backend.calls.find(c => c.name === "Haiku").req.messages.flatMap(m => m.content).map(b => b.text || "").join("\n");
	assert(first_haiku.includes("Your card is: FAKE.") && !first_haiku.includes("heron"), "nor Haiku anyone else's, or the list");
	assert(first_haiku.includes("<notice>Opus started round 1: \"who is the fake\", for Opus, Sonnet and Haiku."));

	// Status: who has filed and who hasn't, and what's closed, without contents.

	let status = said("Sonnet: Turns:");
	assert(status.includes("Round 1 (\"who is the fake\") is open: filed, Sonnet; still to file, Opus and Haiku.\nClosed envelopes: #1 (Opus, \"deal: secret words\", a deal)."), status);
	assert(!status.includes("heron") && !status.includes("vote"));

	// Haiku sat out, so the round was revealed without it; then the deal was opened for all.

	assert(said("Opus: You filed envelope #3").endsWith("Everyone still expected has filed, so round 1 can be revealed."));
	let end = view("Sonnet");
	assert(end.includes("<notice>Opus revealed round 1 (\"who is the fake\"): Opus's envelope #3 (\"vote\"): Sonnet; and Sonnet's envelope #2 (\"vote\"): Haiku. Not in it: Haiku didn't file (left or sitting out)</notice>"), end);
	assert(end.includes("<notice>Opus opened envelope #1 (\"deal: secret words\"): Opus: heron; Sonnet: heron; Haiku: FAKE</notice>"));

	// The host's CLI and Markdown don't show the cards until the deal is opened; the JSONL does.

	let md = fs.readFileSync(files.md_path, "utf8");
	assert(md.includes("Opus dealt \"secret words\", one card each to Opus, Sonnet and Haiku, from 3 (envelope #1)."));
	assert(md.indexOf("FAKE") > md.indexOf("Opus revealed round 1"), "the host can play too");
	let logged = fs.readFileSync(files.jsonl_path, "utf8").trim().split("\n").map(JSON.parse).find(e => e.kind === "deal");
	assert.deepStrictEqual(logged.hands.Haiku, ["FAKE"]);
	assert(room.status_for(null, true).content.includes("Zooms") && !room.status_for(null, true).content.includes("Round 1"), "nothing left open");
});

test("the pinned note: pin.md in the shared folder is shown to everyone as the room opens", async () => {
	let root = temp_dir();
	let shared = new_storage(root, "shared");
	shared.write("PIN.md", "Seal the mapping before rolling.\n\nFake Artist is half played: see fake_artist.svg.\n", "Fable (Claude Fable 5.2, claude-fable-5-2)");
	let backend = fake_backend((name, req, n) => speak(`${name} ${n}`));
	let cfg = make_cfg({storage_dir: root, max_turns: 2, farewell_round: false, first_speaker: "Opus"});
	let room = new_room(cfg, backend, {template: "x {{storage_note}}", random: () => 0});
	await room.run();
	let first = last_user_text(backend.calls[0].req);
	assert(first.startsWith("<notice>The room is open. Here: Opus, Sonnet, Haiku, and Host (the host).</notice>\n\n<notice>The pinned note, PIN.md in the shared folder, as it was when the room opened (any of you can change or delete it):\n\nSeal the mapping before rolling.\n\nFake Artist is half played: see fake_artist.svg.</notice>"), first);
	assert(backend.calls[0].req.system.includes("If the shared folder has a file called pin.md, the room shows it to everyone as each session opens"));
	assert(last_user_text(backend.calls[1].req).includes("Seal the mapping before rolling."), "everyone gets it");

	shared.write("pin.md", "x".repeat(3000), "Fable", {overwrite: true});
	let long = new_room(make_cfg({storage_dir: root}), backend, {template: "x", random: () => 0});
	long.open();
	let notice = long.log[1].text;
	assert(notice.endsWith(`${"x".repeat(2000)}\n[The note goes on: this is the first 2000 of its 3000 characters. The rest is in the file.]`), notice.slice(-200));

	for (let content of [null, "  \n"]) {
		let dir = temp_dir();
		if (content) {
			new_storage(dir, "shared").write("pin.md", content, "Fable");
		}
		let none = new_room(make_cfg({storage_dir: dir}), backend, {template: "x", random: () => 0});
		none.open();
		assert.deepStrictEqual(none.log.map(e => e.kind), ["notice"], "no note, or an empty one: nothing shown");
	}
	let off = new_room(make_cfg(), backend, {template: "x", random: () => 0});
	off.open();
	assert.strictEqual(off.log.length, 1, "and none without folders");
});

// ------------------------------------------------------------------------------------------------
// Images the host shares.

const sharp = require("sharp");
const {prepare_image} = require("../src/images");

async function make_image(dir, name, width, height, opts = {}) {
	let full = path.join(dir, name);
	let channels = opts.alpha ? 4 : 3;
	let background = opts.alpha ? {r: 10, g: 20, b: 30, alpha: 0.5} : {r: 200, g: 100, b: 50};
	let img = sharp({create: {width, height, channels, background}});
	img = name.endsWith(".png") ? img.png() : img.jpeg();
	if (opts.orientation) {
		img = img.withMetadata({orientation: opts.orientation});
	}
	await img.toFile(full);
	return full;
}

test("images: downscaled within limits, alpha kept as PNG, EXIF rotation applied", async () => {
	let dir = temp_dir();
	let big = await prepare_image(await make_image(dir, "big.jpg", 4000, 3000));
	assert.strictEqual(big.media_type, "image/jpeg");
	assert(big.width * big.height <= 1200000 + 4000, `${big.width}x${big.height}`);
	assert(Math.max(big.width, big.height) <= 1568);
	assert(Math.abs(big.width / big.height - 4 / 3) < 0.01, "aspect ratio kept");
	assert.strictEqual(big.tokens, Math.ceil(big.width / 28) * Math.ceil(big.height / 28));
	assert(big.tokens <= 1600, `${big.tokens} tokens`);
	assert.strictEqual(big.source, "big.jpg");
	let decoded = await sharp(Buffer.from(big.data, "base64")).metadata();
	assert.deepStrictEqual([decoded.width, decoded.height], [big.width, big.height], "the data matches the reported size");

	let tall = await prepare_image(await make_image(dir, "tall.jpg", 300, 5000));
	assert.strictEqual(tall.height, 1568, "the long edge is capped");

	let small = await prepare_image(await make_image(dir, "small.png", 200, 100, {alpha: true}));
	assert.deepStrictEqual([small.width, small.height, small.media_type], [200, 100, "image/png"], "small images aren't enlarged; alpha stays PNG");

	let rotated = await prepare_image(await make_image(dir, "rotated.jpg", 400, 200, {orientation: 6}));
	assert.deepStrictEqual([rotated.width, rotated.height], [200, 400], "EXIF orientation is applied");

	fs.writeFileSync(path.join(dir, "fake.jpg"), "not an image");
	await assert.rejects(prepare_image(path.join(dir, "fake.jpg")), /Couldn't read fake.jpg as an image/);
	await assert.rejects(prepare_image(path.join(dir, "missing.jpg")), /Image not found/);
	await assert.rejects(prepare_image(dir), /Not a file/);
	await assert.rejects(prepare_image(""), /No image file given/);
});

test("images in the room: every model sees them, labelled, and the transcript saves them as files", async () => {
	let dir = temp_dir();
	let image = await prepare_image(await make_image(dir, "lighthouse.jpg", 800, 600));
	let backend = fake_backend((name, req, n) => speak(`${name} ${n}`));
	let cfg = make_cfg({max_turns: 3, farewell_round: false, transcript_dir: temp_dir(), opening_message: "Look at this, @Haiku.", opening_images: [image]});
	let room = new_room(cfg, backend, {template: "x", random: () => 0});
	let files = require("../src/transcript").attach_transcript(room, cfg);
	await room.run();

	assert.strictEqual(backend.calls[0].name, "Haiku", "a mention in the caption still passes the floor");
	for (let c of backend.calls) {
		let blocks = c.req.messages.flatMap(m => m.content);
		let images = blocks.filter(b => b.type === "image");
		assert.strictEqual(images.length, 1, `${c.name} sees the image`);
		assert.deepStrictEqual(images[0].source, {type: "base64", media_type: "image/jpeg", data: image.data});
		let i = blocks.indexOf(images[0]);
		assert.strictEqual(blocks[i - 1].type, "text");
		assert(blocks[i - 1].text.endsWith("Image 1, shared by Host:"), "labelled just before the image");
		assert(blocks[i - 1].text.includes("Look at this, @Haiku.\n[shared an image: Image 1]"));
	}
	let later = backend.calls.find(c => c.name === "Sonnet").req.messages[0].content;
	assert.strictEqual(later[later.length - 1].type, "text", "text after the image stays a separate block");
	assert(later[later.length - 1].text.includes("<message from=\"Haiku\">"));

	let jsonl = fs.readFileSync(files.jsonl_path, "utf8");
	assert(!jsonl.includes(image.data.slice(0, 100)), "no image data in the JSONL");
	let entry = jsonl.trim().split("\n").map(JSON.parse).find(e => e.kind === "host");
	assert.strictEqual(entry.images[0].file.endsWith("-images/image-1.jpg"), true);
	let saved = path.join(path.dirname(files.jsonl_path), entry.images[0].file);
	assert.strictEqual(fs.readFileSync(saved).toString("base64"), image.data, "the saved file is exactly what was sent");
	let md = fs.readFileSync(files.md_path, "utf8");
	assert(md.includes(`![Image 1: lighthouse.jpg](${entry.images[0].file})`));
	assert(room.log.find(e => e.kind === "host").images[0].data === image.data, "the room's own log still has the data");
});

test("images: numbered across messages, image-only messages allowed, and capped per session", async () => {
	let dir = temp_dir();
	let image = await prepare_image(await make_image(dir, "a.jpg", 100, 100));
	let {MAX_IMAGES} = require("../src/room");
	let backend = fake_backend((name, req, n) => speak(`${name} ${n}`));
	let room = new_room(make_cfg({host_present: true, max_turns: 2, farewell_round: false}), backend, {template: "x", random: () => 0});
	assert.strictEqual(room.host_say("", [image]), true, "an image with no caption is fine");
	assert.strictEqual(room.host_say("two more", [image, image]), true);
	assert.strictEqual(room.host_say(""), false, "but an empty message isn't");
	assert.strictEqual(room.images_left(), MAX_IMAGES - 3);
	assert.strictEqual(room.host_say("too many", Array(MAX_IMAGES).fill(image)), false);
	await room.run();
	let hosts = room.log.filter(e => e.kind === "host");
	assert.deepStrictEqual(hosts.map(h => h.images.map(im => im.number)), [[1], [2, 3]]);
	let text = backend.calls[0].req.messages[0].content.filter(b => b.type === "text").map(b => b.text).join("\n");
	assert(text.includes("[shared an image: Image 1]") && text.includes("two more\n[shared images: Image 2, Image 3]"));
	assert.strictEqual(room.images_left(), MAX_IMAGES - 3);
});

// ------------------------------------------------------------------------------------------------
// Strict tool use, and what a model is told when a call is incomplete.

test("a call missing its filename says so, instead of calling the filename invalid", () => {
	let st = new_storage(temp_dir(), "Opus");
	st.write("notes.md", "old notes", "t");
	let r = run_file_tool(st, tool("append_file", {content: "\n## later session\nsome notes"}), "Opus");		// The real call.
	assert.strictEqual(r.is_error, true);
	assert.strictEqual(r.content, "Error: The call was missing filename (it included content). Say which file, for example \"notes.md\".");
	assert(!r.content.includes("Invalid filename"));
	r = run_file_tool(st, tool("edit_file", {filename: "notes.md", old_text: "old"}), "Opus");
	assert.strictEqual(r.content, "Error: The call was missing new_text (it included filename, old_text).");
	r = run_file_tool(st, tool("search_files", {}), "Opus");
	assert.strictEqual(r.content, "Error: The call was missing query (it included nothing).");
	assert.strictEqual(st.read("notes.md").text, "old notes", "nothing was changed");
	assert(run_file_tool(st, tool("append_file", {filename: "notes.md.", content: "x"}), "Opus").content.includes("isn't allowed"), "a present but bad name still gets the name message");
});

test("strict tools: a chosen few, within the API's rules and well inside the grammar size it will compile", () => {
	let {make_file_tools} = require("../src/storage");
	let {UTILITY_TOOLS} = require("../src/utility_tools");
	let {TOOLS} = require("../src/room");

	// Claude's API compiles all of a request's strict tools into one grammar, and refuses them
	// all when it's too large, by a measure it doesn't publish. What's known, from real sessions:
	//   17 strict tools, 18 optional fields, weight 149: accepted (30 November 2026).
	//   20 strict tools, 21 optional fields, weight 173: "The compiled grammar is too large".
	// Both are inside the published limits (20 strict tools, 24 optional fields). "Weight" is
	// this test's own rough measure: each tool's fields times two to the power of its optional
	// ones, since the API's notes say each optional field about doubles part of the grammar.
	// Stay at or under the accepted mark on every count; a tool added past it goes unstrict.

	const ACCEPTED = {tools: 17, optional: 18, weight: 149};

	for (let has_shared of [false, true]) {
		let all = TOOLS.concat([require("../src/room").CALL_HOST_TOOL], UTILITY_TOOLS, [require("../src/zoom").make_zoom_tool(10)], make_file_tools(has_shared),
			[require("../src/render").make_render_tool(has_shared, 10, 5)], require("../src/library").LIBRARY_TOOLS);
		let strict = all.filter(t => t.strict);
		assert.deepStrictEqual(strict.map(t => t.name), ["note_to_host", "shuffle", "calculate", "create_envelope", "open_envelope", "peek_envelope", "read_file", "search_files", "write_file", "append_file", "edit_file", "delete_file", "rename_file"]);
		let unstrict = all.filter(t => !t.strict && (t.input_schema.required || []).length > 0).map(t => t.name);
		assert.deepStrictEqual(unstrict, ["run_lisp", "start_round", "round_action", "deal", "zoom_image", "render_svg", "open_library_item", "reveal_library_item"], "the only tools with required fields that go without");
		let optional = 0;
		let weight = 0;
		for (let t of strict) {
			let schema = t.input_schema;
			assert(schema.required.length > 0, `${t.name}: strict only where something is required`);
			assert.strictEqual(schema.additionalProperties, false, `${t.name} sets additionalProperties: false`);
			assert(schema.required.every(k => Object.hasOwn(schema.properties, k)), `${t.name}: required fields exist`);
			let text = JSON.stringify(schema);
			for (let banned of ["minimum", "maximum", "multipleOf", "minLength", "maxLength", "minItems", "maxItems", "\"pattern\""]) {
				assert(!text.includes(banned), `${t.name} uses ${banned}, which strict mode rejects`);
			}
			let fields = Object.keys(schema.properties);
			let free = fields.filter(k => !schema.required.includes(k)).length;
			optional += free;
			weight += fields.length * 2 ** free;
		}
		assert(strict.length <= ACCEPTED.tools, `${strict.length} strict tools; the API is known to take ${ACCEPTED.tools}`);
		assert(optional <= ACCEPTED.optional, `${optional} optional fields across strict tools; the API is known to take ${ACCEPTED.optional}`);
		assert(weight <= ACCEPTED.weight, `a grammar weight of ${weight}; the API is known to take ${ACCEPTED.weight}`);
		if (has_shared) {
			assert.deepStrictEqual([strict.length, optional, weight], [13, 16, 137], "where it stands now");
		}
	}
});

test("tools without strict mode: a call missing its fields, or with the wrong kind, gets an error it can act on", async () => {
	let dir = await make_library(["parable.txt: A parable."], {"parable.txt": PARABLE});
	let calls = [
		["run_lisp", {}, "Error: code must be a non-empty string: the program to run. Or give filename, to run a program saved in a folder."],
		["run_lisp", {filename: ["a.scm"]}, "Error: filename must be the name of a file in a folder, for example \"primes.scm\"."],
		["start_round", {}, "Error: label must be text, 1 to 100 characters."],
		["start_round", {label: "x", participants: "everyone"}, "Error: participants must be a list of names, e.g. [\"Opus\", \"Sonnet\"]."],
		["round_action", {}, "Error: action must be \"reveal\", \"abort\" or \"withdraw\"."],
		["round_action", {action: "reveal"}, "Error: round must be a whole number: the round's number, as announced when it started."],
		["deal", {}, "Error: label must be text, 1 to 94 characters."],
		["deal", {label: "x", items: ["a"]}, "Error: to must be a list of names, e.g. [\"Opus\", \"Sonnet\"]."],
		["zoom_image", {}, "Error: Say which image, by its number: 3 for Image 3."],
		["zoom_image", {image: "1", left: 0, top: 0, right: 1, bottom: 1}, "Error: Say which image, by its number: 3 for Image 3."],
		["render_svg", {}, "Error: Say which file to draw, for example \"map.svg\"."],
		["render_svg", {filename: 7}, "Error: Say which file to draw, for example \"map.svg\"."],
		["open_library_item", {}, "Error: Say which item to open, by its filename in the catalogue."],
		["reveal_library_item", {item: "1"}, "Error: Say which unlabelled item, by its number: 1 for unlabelled item 1."],
	];
	let results = [];
	let backend = fake_backend((name, req, n) => {
		results.push(...req.messages[req.messages.length - 1].content.filter(b => b.type === "tool_result"));
		if (name === "Opus" && n < 2) return file_step(...calls.slice(n * 7, n * 7 + 7).map(([tool_name, input]) => tool(tool_name, input)));
		return speak(`${name} ${n}`);
	});
	let room = new_room(make_cfg({storage_dir: temp_dir(), library_dir: dir, max_turns: 1, farewell_round: false, first_speaker: "Opus"}), backend, {template: "x", random: () => 0});
	await room.run();
	assert.deepStrictEqual(results.map(r => [r.content, r.is_error]), calls.map(c => [c[2], true]));
	assert.deepStrictEqual(turns(room).map(t => [t.author, t.text]), [["Opus", "Opus 2"]], "and the turn carries on to the message");
	assert.deepStrictEqual([room.envelopes.rounds.length, room.envelopes.list.length, room.image_count], [0, 0, 0], "with nothing half done");
});

// A fake API for the real backend: answers with a canned stream, or rejects strict schemas.

function sse_reply(text) {
	let events = [
		["message_start", {type: "message_start", message: {id: "m", type: "message", role: "assistant", model: "x", content: [], stop_reason: null, stop_sequence: null, usage: {input_tokens: 5, output_tokens: 1}}}],
		["content_block_start", {type: "content_block_start", index: 0, content_block: {type: "text", text: ""}}],
		["content_block_delta", {type: "content_block_delta", index: 0, delta: {type: "text_delta", text}}],
		["content_block_stop", {type: "content_block_stop", index: 0}],
		["message_delta", {type: "message_delta", delta: {stop_reason: "end_turn", stop_sequence: null}, usage: {output_tokens: 3}}],
		["message_stop", {type: "message_stop"}],
	];
	return new Response(events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join(""), {status: 200, headers: {"content-type": "text/event-stream"}});
}

function bad_request(message) {
	return new Response(JSON.stringify({type: "error", error: {type: "invalid_request_error", message}}), {status: 400, headers: {"content-type": "application/json"}});
}

function fake_api_backend(respond) {
	let sdk = require("@anthropic-ai/sdk");
	let {new_anthropic_backend} = require("../src/backend_anthropic");
	let warnings = [];
	let bodies = [];
	let backend = new_anthropic_backend("k", {on_warning: (m) => warnings.push(m)});
	backend.client = new sdk.Anthropic({apiKey: "k", maxRetries: 0, fetch: async (url, init) => {
		let body = JSON.parse(init.body);
		bodies.push(body);
		return respond(body);
	}});
	return {backend, warnings, bodies};
}

function backend_request(tools) {
	return {participant: {model: "claude-opus-5-5", max_tokens: 100, effort: ""}, system: "s", tools, show_thinking: false, cache_ttl: "5m",
		messages: [{role: "user", content: [{type: "text", text: "hi"}]}]};
}

test("backend: if the API rejects strict schemas, it carries on without them and says so once", async () => {
	let {make_file_tools} = require("../src/storage");
	let tools = make_file_tools(true);
	let {backend, warnings, bodies} = fake_api_backend((body) => body.tools.some(t => t.strict)
		? bad_request("tools.3: strict mode is not supported for this schema")
		: sse_reply("fine"));

	let reply = await backend.send(backend_request(tools));
	assert.strictEqual(reply.content[0].text, "fine");
	assert.strictEqual(bodies.length, 2, "one rejected request, one retry");
	assert(bodies[0].tools.some(t => t.strict) && !bodies[1].tools.some(t => t.strict));
	assert.strictEqual(warnings.length, 1);
	assert(warnings[0].includes("strict tool schemas") && warnings[0].includes("strict mode is not supported"));
	assert(tools.some(t => t.strict), "the room's own tool list is left untouched");

	await backend.send(backend_request(tools));
	assert.strictEqual(bodies.length, 3, "later turns go straight to non-strict");
	assert(!bodies[2].tools.some(t => t.strict));
	assert.strictEqual(warnings.length, 1, "and the warning isn't repeated");
});

test("backend: strict schemas are sent normally, and unrelated 400s aren't retried", async () => {
	let {make_file_tools} = require("../src/storage");
	let ok = fake_api_backend(() => sse_reply("hello"));
	await ok.backend.send(backend_request(make_file_tools(true)));
	let sent = ok.bodies[0].tools.find(t => t.name === "append_file");
	assert.strictEqual(sent.strict, true);
	assert.strictEqual(sent.input_schema.additionalProperties, false);
	assert.deepStrictEqual(ok.warnings, []);

	let bad = fake_api_backend(() => bad_request("messages.1: roles must alternate"));
	await assert.rejects(bad.backend.send(backend_request(make_file_tools(true))), /roles must alternate/);
	assert.strictEqual(bad.bodies.length, 1, "no retry");
	assert.deepStrictEqual(bad.warnings, []);
	assert.strictEqual(bad.backend.strict_ok, true, "strict mode stays on");
});

// ------------------------------------------------------------------------------------------------
// Text files the host shares.

const {prepare_text_file, MAX_CHARS} = require("../src/textfile");

test("text files: Windows line endings and BOM cleaned up; binary, empty and huge refused", () => {
	let dir = temp_dir();
	let p = path.join(dir, "reply.md");
	fs.writeFileSync(p, "﻿\r\n\r\nOpus, I've read them.  \r\n\r\n1. **Notes.** One.\r\n2. Two.\r\n\r\n");
	let f = prepare_text_file(p);
	assert.strictEqual(f.name, "reply.md");
	assert.strictEqual(f.text, "Opus, I've read them.\n\n1. **Notes.** One.\n2. Two.");
	assert.strictEqual(f.lines, 4);
	assert.strictEqual(f.tokens, Math.ceil(f.text.length / 4));

	fs.writeFileSync(path.join(dir, "pic.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
	assert.throws(() => prepare_text_file(path.join(dir, "pic.png")), /doesn't look like a text file/);
	fs.writeFileSync(path.join(dir, "blank.txt"), " \r\n\r\n ");
	assert.throws(() => prepare_text_file(path.join(dir, "blank.txt")), /is empty/);
	fs.writeFileSync(path.join(dir, "long.txt"), "x".repeat(MAX_CHARS + 1));
	assert.throws(() => prepare_text_file(path.join(dir, "long.txt")), /too long/);
	fs.writeFileSync(path.join(dir, "huge.txt"), Buffer.alloc(2 * 1024 * 1024, 0x61));
	assert.throws(() => prepare_text_file(path.join(dir, "huge.txt")), /too large/);
	assert.throws(() => prepare_text_file(path.join(dir, "missing.txt")), /File not found/);
	assert.throws(() => prepare_text_file(dir), /Not a file/);
	assert.throws(() => prepare_text_file(""), /No file given/);
});

test("text files in the room: one message for everyone, mentions only from the caption", async () => {
	let dir = temp_dir();
	let p = path.join(dir, "reply.md");
	fs.writeFileSync(p, "Line one, @Sonnet.\n\n/quit\n2. Line three.");
	let file = prepare_text_file(p);
	let backend = fake_backend((name, req, n) => speak(`${name} ${n}`));
	let cfg = make_cfg({max_turns: 3, farewell_round: false, transcript_dir: temp_dir(), opening_message: "Here's my reply, @Haiku.", opening_files: [file]});
	let room = new_room(cfg, backend, {template: "x", random: () => 0});
	let files = require("../src/transcript").attach_transcript(room, cfg);
	await room.run();

	assert.strictEqual(backend.calls[0].name, "Haiku", "the caption's @mention passes the floor");
	assert.notStrictEqual(backend.calls[1].name, "Sonnet", "a mention inside the file doesn't");
	assert.strictEqual(room.log.filter(e => e.kind === "host").length, 1, "one host message, however many lines");
	for (let c of backend.calls) {
		let text = last_user_text(c.req) + c.req.messages.map(m => m.content.filter(b => b.type === "text").map(b => b.text).join("")).join("");
		assert(text.includes("<message from=\"Host (host)\">\nHere's my reply, @Haiku.\n<file name=\"reply.md\">\nLine one, @Sonnet.\n\n/quit\n2. Line three.\n</file>\n</message>"), `${c.name} sees the whole file in the message`);
	}
	assert(!room.closed || room.log.some(e => e.kind === "notice" && e.text === "The room is now closed."), "a /quit line in a file is just text");
	let md = fs.readFileSync(files.md_path, "utf8");
	assert(md.includes("Here's my reply, @Haiku.\n\n<details open><summary>File: reply.md</summary>\n\nLine one, @Sonnet."));
	let meta = JSON.parse(fs.readFileSync(files.jsonl_path, "utf8").split("\n")[0]);
	assert.deepStrictEqual(meta.config.opening_files, ["reply.md"]);
});

test("text files and images together in one message", async () => {
	let dir = temp_dir();
	let image = await prepare_image(await make_image(dir, "a.jpg", 100, 100));
	fs.writeFileSync(path.join(dir, "n.txt"), "notes");
	let file = prepare_text_file(path.join(dir, "n.txt"));
	let backend = fake_backend((name, req, n) => speak(`${name} ${n}`));
	let room = new_room(make_cfg({host_present: true, max_turns: 1, farewell_round: false}), backend, {template: "x", random: () => 0});
	assert.strictEqual(room.host_say("both", [image], [file]), true);
	assert.strictEqual(room.host_say("", [], [file]), true, "a file with no caption is fine");
	await room.run();
	let content = backend.calls[0].req.messages[0].content;
	assert(content[0].text.includes("both\n<file name=\"n.txt\">\nnotes\n</file>\n[shared an image: Image 1]\n</message>"));
	assert.strictEqual(content.filter(b => b.type === "image").length, 1);
	assert(content.map(b => b.text || "").join("").includes("<message from=\"Host (host)\">\n<file name=\"n.txt\">"));
});

test("config: with storage on, folders are named by model, so each model takes one seat", () => {
	let {load_config} = require("../src/config");
	let dir = temp_dir();
	let key = path.join(dir, "key.txt");
	fs.writeFileSync(key, "k");
	let cfg_path = path.join(dir, "config.json");
	let load = (obj) => {
		fs.writeFileSync(cfg_path, JSON.stringify(Object.assign({anthropic_api_key_file: key, budget: 0}, obj)));
		return load_config(cfg_path);
	};
	let opus = {name: "Opus", model: "claude-opus-5-5"};
	let twin = {name: "Twin", model: "Claude-Opus-5-5"};
	assert.throws(() => load({models: as_models([opus, twin])}), /Opus and Twin are both Claude-Opus-5-5/);
	assert.strictEqual(load({storage_dir: "", models: as_models([opus, twin])}).participants.length, 2, "fine with storage off");
	assert.throws(() => load({models: as_models([opus, {name: "X", model: "../escape"}])}), /can't be used as a storage folder name/);
	assert.throws(() => load({models: as_models([opus, {name: "X", model: "shared"}])}), /can't be used as a storage folder name/);
	assert.strictEqual(load({models: as_models([opus, {name: "Shared", model: "claude-haiku-5-5"}])}).participants[1].name, "Shared", "a participant may be called Shared now");

	fs.writeFileSync(cfg_path, JSON.stringify({api_key_file: key, models: as_models([opus, {name: "Haiku", model: "claude-haiku-5-5"}])}));
	assert.throws(() => load_config(cfg_path), /"api_key_file" has been renamed "anthropic_api_key_file"/);
});

test("config: models are keyed by name, and only the active ones are seated", () => {
	let {load_config, read_api_keys} = require("../src/config");
	let dir = temp_dir();
	fs.writeFileSync(path.join(dir, "a.txt"), "akey");
	let file = path.join(dir, "config.json");
	let load = (obj, opts) => {
		fs.writeFileSync(file, JSON.stringify(Object.assign({anthropic_api_key_file: "a.txt"}, obj)));
		return load_config(file, opts);
	};
	let models = {
		Opus: {model: "claude-opus-5-5", full_name: "Claude Opus 5.5"},
		Sonnet: {model: "claude-sonnet-5-5"},
		Haiku: {model: "claude-haiku-5-5"},
		Sol: {model: "gpt-6.1-sol"},				// No OpenAI key file: fine while Sol isn't seated.
		Argon: {model: "gemini-4-argon"},
	};

	let cfg = load({models, active: ["Sonnet", "opus"], first_speaker: "OPUS"});
	assert.deepStrictEqual(cfg.participants.map(p => p.name), ["Sonnet", "Opus"], "in the order listed, names matched case-insensitively");
	assert.deepStrictEqual(cfg.active, ["Sonnet", "Opus"]);
	assert.strictEqual(cfg.first_speaker, "Opus");
	assert.strictEqual(cfg.participants[1].full_name, "Claude Opus 5.5");
	assert.deepStrictEqual(read_api_keys(cfg), {anthropic: "akey"}, "keys are read only for the seated models");

	assert.deepStrictEqual(load({models, active: ["Haiku", "Opus"]}, {active: ["Opus", "Sonnet", "Haiku"]}).participants.map(p => p.name),
		["Opus", "Sonnet", "Haiku"], "the CLI's --active overrides the config's");

	let all_claude = {Opus: models.Opus, Sonnet: models.Sonnet, Haiku: models.Haiku};
	assert.strictEqual(load({models: all_claude}).participants.length, 3, "no active list seats everyone");

	assert.throws(() => load({models, active: ["Opus", "Sol"]}), /Sol is a model from OpenAI, so the config needs "openai_api_key_file"/);
	assert.throws(() => load({models, active: ["Opus", "Nobody"]}), /"Nobody" is in "active" but not in "models"/);
	assert.throws(() => load({models, active: ["Opus"]}), /at least two active models/);
	assert.throws(() => load({models, active: ["Opus", "OPUS"]}), /listed twice/);
	assert.throws(() => load({models, active: ["Opus", "Sonnet"], first_speaker: "Haiku"}), /first_speaker "Haiku" isn't one of the active models/);
	assert.throws(() => load({models: Object.assign({}, models, {Bad: {model: "claude-haiku-5-5", effort: "loud"}}), active: ["Opus", "Sonnet"]}),
		/Bad: effort must be one of/, "inactive models are still checked, so typos show up");
	assert.throws(() => load({models: Object.assign({}, models, {Bad: {model: "x", tokens: 5}}), active: ["Opus", "Sonnet"]}), /Unknown key "tokens" in models.Bad/);
	assert.throws(() => load({models: Object.assign({}, models, {Dup: {model: "x", name: "Dup"}}), active: ["Opus", "Sonnet"]}), /Unknown key "name" in models.Dup/);
	assert.throws(() => load({models: [{name: "Opus", model: "claude-opus-5-5"}]}), /"models" should be an object/);
	fs.writeFileSync(file, JSON.stringify({anthropic_api_key_file: "a.txt", participants: [{name: "Opus", model: "claude-opus-5-5"}]}));
	assert.throws(() => load_config(file), /"participants" has been replaced by "models"/);
});

test("the example config loads, seating only Claude models, so it needs only an Anthropic key", () => {
	let {load_config, read_api_keys} = require("../src/config");
	let cfg = load_config(path.join(__dirname, "..", "config.json.example"));
	assert.deepStrictEqual(cfg.participants.map(p => [p.name, p.provider]), [["Opus", "anthropic"], ["Sonnet", "anthropic"], ["Haiku", "anthropic"]]);
	assert.deepStrictEqual(Object.keys(cfg.models), ["Opus", "Sonnet", "Haiku", "Gemini", "Sol"]);
	assert(cfg.participants.every(p => p.price_tiers), "every seated model has prices");

	let {DEFAULTS, MODEL_DEFAULTS} = require("../src/config");
	let raw = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "config.json.example"), "utf8"));
	assert.deepStrictEqual(Object.keys(DEFAULTS).filter(k => !Object.hasOwn(raw, k)), [], "the example shows every setting");
	for (let [name, m] of Object.entries(raw.models)) {
		assert.deepStrictEqual(Object.keys(MODEL_DEFAULTS).filter(k => !Object.hasOwn(m, k)), [], `${name} shows every model setting`);
	}
});

test("storage: a model keeps its folder under any room name, and the prompt says so", () => {
	let root = temp_dir();
	let system_prompt = path.join(__dirname, "..", "system", "standard.txt");
	let first = new_room(make_cfg({storage_dir: root, system_prompt}), fake_backend(() => speak("x")));
	first.participants[0].storage.write("notes.md", "from Opus", "t");
	assert(fs.existsSync(path.join(root, "claude-opus-5-5", "notes.md")));
	assert(!fs.existsSync(path.join(root, "Opus")));

	let cfg = make_cfg({storage_dir: root, system_prompt});
	cfg.participants[0].name = "Magnus";
	let second = new_room(cfg, fake_backend(() => speak("x")));
	assert.strictEqual(second.participants[0].storage.read("notes.md").text, "from Opus");
	let s = second.participants[0].system;
	assert(s.includes("It belongs to your model, claude-opus-5-5, rather than to your name here"));
	assert(s.includes("- notes.md"));
});

test("storage: a folder replaced by a link after startup is refused", () => {
	let root = temp_dir();
	let st = new_storage(root, "Opus");
	st.write("mine.txt", "hello", "t");

	let outside = path.join(root, "outside");
	fs.mkdirSync(outside);
	fs.writeFileSync(path.join(outside, "secret.txt"), "outside");

	fs.renameSync(st.folder, path.join(root, "Opus-moved"));
	if (!try_symlink(outside, st.folder, "junction")) {
		return "skipped, no permission to create a junction or symlink";
	}

	assert.throws(() => st.read("secret.txt"), /isn't available/);
	assert.throws(() => st.write("secret.txt", "overwritten", "t"), /isn't available/);
	assert.throws(() => st.write("new.txt", "x", "t"), /isn't available/);
	assert.throws(() => st.edit("secret.txt", "outside", "x", "t"), /isn't available/);
	assert.throws(() => st.delete("secret.txt"), /isn't available/);
	assert.throws(() => st.files(), /isn't available/);
	assert.strictEqual(run_file_tool(st, tool("list_files", {}), "t").is_error, true);
	assert.strictEqual(fs.readFileSync(path.join(outside, "secret.txt"), "utf8"), "outside", "the outside file is untouched");
	assert(!fs.existsSync(path.join(outside, "new.txt")), "nothing was created outside");
	assert(!fs.existsSync(path.join(outside, ".meta.json")), "not even metadata");

	// Putting the real folder back makes it usable again.

	try {
		fs.unlinkSync(st.folder);
	} catch (error) {
		fs.rmdirSync(st.folder);					// Windows removes a junction this way.
	}
	fs.renameSync(path.join(root, "Opus-moved"), st.folder);
	assert.strictEqual(st.read("mine.txt").text, "hello");
});

test("storage: write, read, edit, delete, metadata and limits", () => {
	let st = new_storage(temp_dir(), "Opus");
	st.write("notes.md", "one two three", "Claude Opus 5.5 (claude-opus-5-5)");
	assert.strictEqual(st.read("notes.md").text, "one two three");
	st.edit("notes.md", "two", "2", "Claude Opus 6 (claude-opus-6)");
	assert.strictEqual(st.read("notes.md").text, "one 2 three");
	assert.throws(() => st.edit("notes.md", "four", "4", "t"), /wasn't found/);
	st.write("echo.txt", "aa aa", "t");
	assert.throws(() => st.edit("echo.txt", "aa", "b", "t"), /more than one place/);
	let listing = st.listing();
	assert(listing.includes("notes.md (11 bytes"), listing);
	assert(listing.includes("last written by Claude Opus 6 (claude-opus-6)"), "the later version is recorded");
	assert.strictEqual(st.read_meta()["notes.md"].created_by, "Claude Opus 5.5 (claude-opus-5-5)", "and the original author kept");
	assert(!listing.includes(".meta.json"));
	st.delete("echo.txt");
	assert(!st.exists("echo.txt"));
	assert(!("echo.txt" in st.read_meta()));

	assert.throws(() => st.write("big.txt", "x".repeat(LIMITS.file_bytes + 1), "t"), /Too big/);
	let st2 = new_storage(temp_dir(), "Haiku");
	for (let i = 0; i < LIMITS.file_count; i++) {
		st2.write(`f${i}.txt`, "", "t");
	}
	assert.throws(() => st2.write("one-more.txt", "", "t"), /maximum/);
	st2.write("f0.txt", "replacing an existing file is fine", "t");
	let st3 = new_storage(temp_dir(), "Sonnet");
	for (let i = 0; i < 10; i++) {
		st3.write(`chunk${i}.txt`, "x".repeat(LIMITS.file_bytes), "t");
	}
	assert.throws(() => st3.write("chunk10.txt", "x".repeat(LIMITS.file_bytes), "t"), /Not enough space/);
});

test("file tools: results and errors go back to the model as tool results", () => {
	let st = new_storage(temp_dir(), "Opus");
	let r = run_file_tool(st, tool("write_file", {filename: "a.md", content: "hello"}), "t");
	assert.strictEqual(r.is_error, false);
	assert.strictEqual(r.content, "Created a.md (5 bytes).");
	r = run_file_tool(st, tool("read_file", {filename: "a.md"}), "t");
	assert.strictEqual(r.content, "hello");
	r = run_file_tool(st, tool("read_file", {filename: "../a.md"}), "t");
	assert.strictEqual(r.is_error, true);
	assert(r.content.startsWith("Error: Invalid filename"));
	r = run_file_tool(st, tool("write_file", {filename: "b.md"}), "t");
	assert.strictEqual(r.is_error, true, "missing content");
	r = run_file_tool(st, tool("list_files", {}), "t");
	assert(r.content.includes("a.md"));
});

test("a turn can use file tools, then speak; others see only the message", async () => {
	let root = temp_dir();
	let backend = fake_backend((name, req, n) => {
		if (name === "Opus" && n === 0) return file_step(tool("write_file", {filename: "notes.md", content: "Remember the badger."}));
		if (name === "Opus" && n === 1) return speak("I saved a note for next time.");
		return speak(`${name} ${n}`);
	});
	let room = new_room(make_cfg({storage_dir: root, max_turns: 4, farewell_round: false}), backend, {template: "x {{storage_note}}", random: () => 0});
	await room.run();

	let t = turns(room);
	assert.strictEqual(t[0].author, "Opus");
	assert.strictEqual(t[0].steps.length, 2);
	assert.strictEqual(t[0].text, "I saved a note for next time.");
	assert.deepStrictEqual(t[0].tool_ops.map(o => o.summary), ["created notes.md (20 bytes)"]);
	assert.strictEqual(fs.readFileSync(path.join(root, "claude-opus-5-5", "notes.md"), "utf8"), "Remember the badger.");
	assert(fs.existsSync(path.join(root, "claude-sonnet-5-5")) && fs.existsSync(path.join(root, "claude-haiku-5-5")), "every model gets a folder");

	let opus_calls = backend.calls.filter(c => c.name === "Opus");
	let step2 = opus_calls[1].req.messages;
	assert.strictEqual(step2[step2.length - 2].content[0].name, "write_file", "step 2 sees its own tool call");
	assert.strictEqual(step2[step2.length - 1].content[0].content, "Created notes.md (20 bytes).");

	let sonnet_view = last_user_text(backend.calls.find(c => c.name === "Sonnet").req);
	assert(sonnet_view.includes("I saved a note for next time."));
	assert(!sonnet_view.includes("badger") && !sonnet_view.includes("notes.md"), "file activity is private");

	let opus_next = opus_calls[2].req.messages.map(m => m.role);
	assert.deepStrictEqual(opus_next, ["user", "assistant", "user", "assistant", "user"], "both steps replayed in Opus's history");
});

test("text always lands: beside a tool call, before a pass in a later step, or with a pass in the same reply", async () => {
	let root = temp_dir();
	let backend = fake_backend((name, req, n) => {
		if (name === "Opus" && n === 0) return {content: [{type: "text", text: "Saving this first.", citations: null}, tool("write_file", {filename: "a.txt", content: "x"})], stop_reason: "tool_use", usage: usage()};
		if (name === "Opus" && n === 1) return pass();
		if (name === "Sonnet" && n === 0) return {content: [{type: "text", text: "A word, then I pass.", citations: null}, tool("pass", {})], stop_reason: "tool_use", usage: usage()};
		if (name === "Haiku" && n === 0) return {content: [tool("room_status", {}), {type: "text", text: "Text after the tool call.", citations: null}], stop_reason: "tool_use", usage: usage()};
		if (name === "Haiku" && n === 1) return pass();
		return pass();
	});
	let room = new_room(make_cfg({storage_dir: root, max_turns: 3, farewell_round: false, first_speaker: "Opus"}), backend, {template: "x", random: () => 0});
	await room.run();
	assert.deepStrictEqual(turns(room).map(t => [t.author, t.action, t.text]), [["Opus", "speak", "Saving this first."], ["Sonnet", "speak", "A word, then I pass."], ["Haiku", "speak", "Text after the tool call."]]);
	let opus = JSON.stringify(room.build_view(room.get_participant("Opus")).messages);
	assert(opus.includes("<message from=\\\"Sonnet\\\">\\nA word, then I pass.") && opus.includes("<message from=\\\"Haiku\\\">\\nText after the tool call."), "and the others see each of them");
	assert(opus.includes("Your message was posted."), "which the pass's own result confirms");
	assert(require("fs").readFileSync(path.join(__dirname, "..", "system", "standard.txt"), "utf8").includes("Any text you write is posted as your message, whichever tools you call in the same reply"));
});

test("a turn stops after the step limit, and the room carries on", async () => {
	let backend = fake_backend((name, req, n) => {
		if (name === "Opus") return file_step(tool("list_files", {}));
		return speak(`${name} ${n}`);
	});
	let room = new_room(make_cfg({storage_dir: temp_dir(), max_turns: 4, farewell_round: false}), backend, {template: "x", random: () => 0});
	await room.run();
	let t = turns(room);
	assert.strictEqual(t[0].steps.length, 10);
	assert.strictEqual(t[0].limit_note, "stopped after 10 steps");
	assert.strictEqual(t[0].action, "silent");
	assert.deepStrictEqual(t.map(e => e.author), ["Opus", "Sonnet", "Haiku", "Opus"], "the room carried on, in rotation");
	let opus_after = backend.calls.filter(c => c.name === "Opus")[10];
	assert(opus_after, "Opus was asked again, with all 10 steps replayed in a valid request");
	assert.strictEqual(opus_after.req.messages.filter(m => m.role === "assistant").length, 10);
});

test("the system prompt describes the folder and lists its contents at the start", () => {
	let root = temp_dir();
	new_storage(root, "claude-sonnet-5-5").write("diary.md", "Day one.", "Claude Sonnet 5.5 (claude-sonnet-5-5)");
	let cfg = make_cfg({storage_dir: root, system_prompt: path.join(__dirname, "..", "system", "standard.txt")});
	let room = new_room(cfg, fake_backend(() => speak("x")));
	let s = room.participants[1].system;
	assert(s.includes("You have a private folder of your own"));
	assert(s.includes("There is also one shared folder"));
	assert(s.includes("- diary.md (8 bytes"));
	assert(s.includes("last written by Claude Sonnet 5.5 (claude-sonnet-5-5)"));
	assert(room.participants[0].system.includes("(empty)"));
	let without = new_room(make_cfg({system_prompt: cfg.system_prompt}), fake_backend(() => speak("x")));
	assert(!without.participants[0].system.includes("folder of your own"));
	assert(!without.participants[0].system.includes("shared folder"));
	assert(!without.participants[0].system.includes("{{"));
});

// ------------------------------------------------------------------------------------------------
// Gemini, through the Interactions API.

const {new_google_backend, to_steps, to_message} = require("../src/backend_google");
const {new_router} = require("../src/router");

function interaction(steps, opts = {}) {
	return {
		id: `int_${++tool_id_counter}`,
		object: "interaction",
		status: opts.status || "completed",
		model: "gemini-3.8-flash",
		steps: steps,
		usage: opts.usage || {total_input_tokens: 1000, total_cached_tokens: 600, total_output_tokens: 50, total_thought_tokens: 30, total_tokens: 1080},
	};
}

function json_response(body, status = 200, headers = {}) {
	return new Response(JSON.stringify(body), {status, headers: Object.assign({"content-type": "application/json"}, headers)});
}

// A Google backend whose fetch is fake. respond(body, n) returns a Response. Each request the
// room makes is also checked against the Messages API's rules, so a mixed room's views stay valid.

function fake_google(respond, opts = {}) {
	let bodies = [];
	let warnings = [];
	let sleeps = [];
	let backend = new_google_backend("gkey", {
		on_warning: (m) => warnings.push(m),
		sleep: async (ms) => {
			sleeps.push(ms);
		},
		fetch: async (url, init) => {
			assert.strictEqual(url, "https://generativelanguage.googleapis.com/v1beta/interactions");
			assert.strictEqual(init.headers["x-goog-api-key"], "gkey");
			let body = JSON.parse(init.body);
			bodies.push(body);
			return respond(body, bodies.length - 1, init);
		},
	});
	let send = backend.send.bind(backend);
	backend.send = async (req) => {
		if (opts.validate !== false) {
			validate_request(req);
		}
		return send(req);
	};
	return {backend, bodies, warnings, sleeps};
}

function gemini_cfg(overrides = {}) {
	let cfg = make_cfg(overrides);
	cfg.participants[1] = {
		name: "Gemini", model: "gemini-3.8-flash", provider: "google", full_name: "Gemini 3.8 Flash", company: "Google",
		max_tokens: 8000, effort: "low", price_tiers: pricing.tiers_for("gemini-3.8-flash", null, new Date("2026-10-15")),
	};
	cfg.participants[0].provider = "anthropic";
	cfg.participants[2].provider = "anthropic";
	return cfg;
}

test("gemini: room messages become Interactions steps, with images, tool results and native replay", () => {
	let native_thought = {type: "thought", signature: "SIG1", summary: []};
	let native_call = {type: "function_call", id: "fc1", name: "calculate", arguments: {expression: "2+2"}};
	let steps = to_steps([
		{role: "user", content: [
			{type: "text", text: "<message from=\"Host (host)\">\nlook\n</message>"},
			{type: "image", source: {type: "base64", media_type: "image/jpeg", data: "AAAA"}},
		]},
		{role: "assistant", content: [
			{type: "thinking", thinking: "", signature: "SIG1", native: native_thought},
			{type: "tool_use", id: "fc1", name: "calculate", input: {expression: "2+2"}, native: native_call},
		]},
		{role: "user", content: [{type: "tool_result", tool_use_id: "fc1", content: "4"}]},
		{role: "assistant", content: [{type: "text", text: "It's 4."}]},		// No native step: rebuilt.
		{role: "user", content: [
			{type: "tool_result", tool_use_id: "x9", content: "Bad.", is_error: true},
			{type: "text", text: "next"},
		]},
	]);
	assert.deepStrictEqual(steps, [
		{type: "user_input", content: [{type: "text", text: "<message from=\"Host (host)\">\nlook\n</message>"}, {type: "image", data: "AAAA", mime_type: "image/jpeg"}]},
		native_thought,
		native_call,
		{type: "function_result", call_id: "fc1", result: "4", name: "calculate"},
		{type: "model_output", content: [{type: "text", text: "It's 4."}]},
		{type: "function_result", call_id: "x9", result: "Bad.", is_error: true},
		{type: "user_input", content: [{type: "text", text: "next"}]},
	]);
	assert.strictEqual(steps[1], native_thought, "native steps are sent as the very same objects");
});

test("gemini: replies become Anthropic-shaped messages, with usage converted and stop reasons mapped", () => {
	let m = to_message(interaction([
		{type: "thought", signature: "S", summary: [{type: "text", text: "Hmm."}]},
		{type: "model_output", content: [{type: "text", text: "Hello "}, {type: "text", text: "there."}]},
	]));
	assert.strictEqual(m.stop_reason, "end_turn");
	assert.deepStrictEqual(m.content.map(b => [b.type, b.thinking ?? b.text]), [["thinking", "Hmm."], ["text", "Hello there."]]);
	assert.deepStrictEqual(m.usage, {input_tokens: 400, cache_read_input_tokens: 600, cache_creation_input_tokens: 0, output_tokens: 80});

	let calls = to_message(interaction([{type: "function_call", id: "a", name: "pass", arguments: {}}], {status: "requires_action"}));
	assert.strictEqual(calls.stop_reason, "tool_use");
	assert.deepStrictEqual(calls.content[0], {type: "tool_use", id: "a", name: "pass", input: {}, native: {type: "function_call", id: "a", name: "pass", arguments: {}}});

	assert.strictEqual(to_message(interaction([{type: "model_output", content: [{type: "text", text: "Cut o"}]}], {status: "incomplete"})).stop_reason, "max_tokens");
	assert.throws(() => to_message(Object.assign(interaction([]), {status: "failed", errors: [{message: "boom"}]})), /failed: boom/);
	assert.throws(() => to_message(interaction([{type: "model_output", error: {message: "blocked"}}])), /no reply: blocked/);
});

test("gemini in the room: a tool step and a later turn replay Gemini's steps exactly, statelessly", async () => {
	let thought = {type: "thought", signature: "OPAQUE==", summary: [{type: "text", text: "Let me check."}]};
	let call = {type: "function_call", id: "call_1", name: "calculate", arguments: {expression: "6*7"}};
	let answer = {type: "model_output", content: [{type: "text", text: "It's 42, @Opus."}]};
	let later = {type: "model_output", content: [{type: "text", text: "Agreed."}]};

	let google = fake_google((body, n) => json_response(interaction(
		n === 0 ? [thought, call] : (n === 1 ? [answer] : [later]),
		n === 0 ? {status: "requires_action"} : {},
	)));
	let claude = fake_backend((name, req, n) => speak(`${name} ${n}, over to @Gemini`));
	let cfg = gemini_cfg({first_speaker: "Gemini", opening_message: "What's six times seven?", max_turns: 3, farewell_round: false, show_thinking: true, system_prompt: path.join(__dirname, "..", "system", "standard.txt")});
	let room = new_room(cfg, new_router({anthropic: claude, google: google.backend}));
	await room.run();

	let [first, second, third] = google.bodies;
	assert.strictEqual(first.model, "gemini-3.8-flash");
	assert.strictEqual(first.store, false, "nothing is stored at Google");
	assert.strictEqual(first.previous_interaction_id, undefined);
	assert.strictEqual(typeof first.system_instruction, "string");
	assert(first.system_instruction.includes("Gemini 3.8 Flash"));
	assert.deepStrictEqual(first.generation_config, {max_output_tokens: 8000, thinking_level: "low", thinking_summaries: "auto", tool_choice: "validated"});
	let calc = first.tools.find(t => t.name === "calculate");
	assert.strictEqual(calc.type, "function");
	assert.strictEqual(calc.parameters.properties.expression.type, "string");
	assert.strictEqual(calc.strict, undefined, "Anthropic's strict flag isn't sent to Google");
	assert.strictEqual(calc.parameters.additionalProperties, undefined);
	assert.deepStrictEqual(calc.parameters.required, ["expression"]);
	assert.strictEqual(first.tools.find(t => t.name === "pass").parameters, undefined, "a tool that takes nothing has no parameters");
	assert(room.participants[1].tools.find(t => t.name === "calculate").input_schema.additionalProperties === false, "the room's own tools are untouched");
	assert.strictEqual(first.input.length, 1);
	assert.strictEqual(first.input[0].type, "user_input");
	assert(first.input[0].content[0].text.includes("What's six times seven?"));

	assert.deepStrictEqual(second.input.slice(1), [thought, call, {type: "function_result", call_id: "call_1", result: "6*7 = 42", name: "calculate"}]);

	assert.deepStrictEqual(third.input.slice(1, 4), [thought, call, {type: "function_result", call_id: "call_1", result: "6*7 = 42", name: "calculate"}]);
	assert.deepStrictEqual(third.input[4], answer, "the final step's text is replayed as Gemini sent it");
	assert.strictEqual(third.input[5].type, "user_input");
	assert(third.input[5].content[0].text.includes("<message from=\"Opus\">"));

	let t = turns(room);
	assert.deepStrictEqual(t.map(e => e.author), ["Gemini", "Opus", "Gemini"]);
	assert.strictEqual(t[0].text, "It's 42, @Opus.");
	assert.deepStrictEqual(t[0].thinking, ["Let me check."], "thought summaries reach the host's record");
	assert(room.participants[1].cost > 0, "Gemini's usage is priced");
	let groups = room.cost_by_provider();
	assert.deepStrictEqual(groups.map(g => [g.provider, g.company, g.known]), [["anthropic", "Anthropic", true], ["google", "Google", true]]);
	assert.strictEqual(groups[1].cost, room.participants[1].cost);
	assert(Math.abs(groups[0].cost + groups[1].cost - room.total_cost) < 1e-12, "the split adds up to the total");
	let opus_view = claude.calls[0].req.messages;
	assert(!JSON.stringify(opus_view).includes("OPAQUE=="), "Gemini's reasoning never reaches the other models");
	assert(!JSON.stringify(opus_view).includes("native"));
});

test("gemini: rate limits and server errors are retried, then a 400 is reported", async () => {
	let replies = [
		json_response({error: {code: 429, message: "slow down"}}, 429, {"retry-after": "2"}),
		json_response({error: {code: 503, message: "busy"}}, 503),
		json_response(interaction([{type: "model_output", content: [{type: "text", text: "ok"}]}])),
	];
	let g = fake_google((body, n) => replies[n], {validate: false});
	let reply = await g.backend.send(backend_request([]));
	assert.strictEqual(reply.content[0].text, "ok");
	assert.strictEqual(g.bodies.length, 3);
	assert.strictEqual(g.sleeps[0], 2000, "Retry-After is honoured");

	let bad = fake_google(() => json_response({error: {code: 400, message: "input[3]: bad step"}}, 400), {validate: false});
	await assert.rejects(bad.backend.send(backend_request([])), /Gemini API error 400: input\[3\]: bad step/);
	assert.strictEqual(bad.bodies.length, 1, "a 400 isn't retried");
});

test("gemini: if schema-checked tool calls are refused, it carries on without them and says so once", async () => {
	let {make_file_tools} = require("../src/storage");
	let g = fake_google((body) => body.generation_config.tool_choice === "validated"
		? json_response({error: {code: 400, message: "tool_choice 'validated' is not supported for this model"}}, 400)
		: json_response(interaction([{type: "model_output", content: [{type: "text", text: "fine"}]}])), {validate: false});
	let req = backend_request(make_file_tools(true));
	assert.strictEqual((await g.backend.send(req)).content[0].text, "fine");
	await g.backend.send(req);
	assert.deepStrictEqual(g.bodies.map(b => b.generation_config.tool_choice), ["validated", "auto", "auto"]);
	assert.strictEqual(g.warnings.length, 1);
});

test("gemini: /quit aborts a request, even while it waits to retry", async () => {
	let controller = new AbortController();
	let backend = new_google_backend("k", {fetch: async () => json_response({error: {message: "busy"}}, 503)});
	let pending = backend.send(Object.assign(backend_request([]), {signal: controller.signal}));
	setTimeout(() => controller.abort(), 20);
	let error = await pending.catch(e => e);
	assert(backend.is_abort_error(error), `expected an abort, got ${error}`);
});

test("config: providers, key files, efforts and companies per participant", () => {
	let {load_config, read_api_keys} = require("../src/config");
	let dir = temp_dir();
	fs.writeFileSync(path.join(dir, "g.txt"), "gkey\n");
	fs.writeFileSync(path.join(dir, "a.txt"), "akey\n");
	let write = (obj) => {
		let file = path.join(dir, "config.json");
		fs.writeFileSync(file, JSON.stringify(obj));
		return file;
	};
	let gem = {name: "Gemini", model: "gemini-3.8-flash", effort: "minimal"};
	let opus = {name: "Opus", model: "claude-opus-5-5"};

	let cfg = load_config(write({google_api_key_file: "g.txt", budget: 1, models: as_models([gem, Object.assign({}, gem, {name: "Argon", model: "gemini-4-argon", effort: ""})])}));
	assert.deepStrictEqual(cfg.participants.map(p => [p.provider, p.company]), [["google", "Google"], ["google", "Google"]]);
	assert.deepStrictEqual(read_api_keys(cfg), {google: "gkey"}, "no Anthropic key needed for an all-Gemini room");

	cfg = load_config(write({anthropic_api_key_file: "a.txt", google_api_key_file: "g.txt", models: as_models([opus, gem])}));
	assert.deepStrictEqual(read_api_keys(cfg), {anthropic: "akey", google: "gkey"});
	assert.strictEqual(cfg.participants[0].company, "Anthropic");

	assert.throws(() => load_config(write({anthropic_api_key_file: "a.txt", models: as_models([opus, gem])})), /needs "google_api_key_file"/);
	assert.throws(() => load_config(write({google_api_key_file: "g.txt", models: as_models([opus, gem])})), /Opus is a model from Anthropic, so the config needs "anthropic_api_key_file"/);
	assert.throws(() => load_config(write({anthropic_api_key_file: "a.txt", google_api_key_file: "g.txt", models: as_models([Object.assign({}, opus, {effort: "minimal"}), gem])})), /effort must be one of/);
	assert.throws(() => load_config(write({anthropic_api_key_file: "a.txt", google_api_key_file: "g.txt", models: as_models([opus, Object.assign({}, gem, {effort: "max"})])})), /effort must be one of/);
	assert.throws(() => load_config(write({anthropic_api_key_file: "a.txt", models: as_models([opus, {name: "X", model: "claude-haiku-5-5", provider: "mistral"}])})), /provider must be one of/);
});

test("pricing: Gemini prices, including the scheduled rises", () => {
	let usage = {input_tokens: 1000000, cache_read_input_tokens: 1000000, cache_creation_input_tokens: 0, output_tokens: 1000000};
	let at = (model, date) => pricing.cost_of_usage(pricing.tiers_for(model, null, new Date(date)), usage, "5m");
	assert.strictEqual(at("gemini-3.8-flash", "2026-12-31T23:00:00Z").toFixed(3), "4.575");
	assert.strictEqual(at("gemini-3.8-flash", "2027-01-01T00:00:00Z").toFixed(3), "9.150");
	assert.strictEqual(at("gemini-4-argon", "2026-11-30T12:00:00Z").toFixed(2), "12.10");
	assert.strictEqual(at("gemini-4-argon", "2026-12-01T12:00:00Z").toFixed(2), "24.20");
	assert.strictEqual(at("gemini-4-neon", "2026-12-01T12:00:00Z").toFixed(2), "18.15");
	assert.strictEqual(at("gemini-4-hydrogen", "2026-12-01T12:00:00Z").toFixed(3), "9.075");
	let long = {input_tokens: 250000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0};
	assert.strictEqual(pricing.cost_of_usage(pricing.tiers_for("gemini-3.1-pro-preview", null), long, "5m").toFixed(2), "1.00", "over 200k uses the long-prompt tier");
});

test("router: each participant's requests go to its provider's backend", async () => {
	let sent = [];
	let make = (name) => ({send: async (req) => sent.push([name, req.participant.name]), is_abort_error: (e) => e === name});
	let router = new_router({anthropic: make("a"), google: make("g")});
	await router.send({participant: {name: "Opus", provider: "anthropic"}});
	await router.send({participant: {name: "Gem", provider: "google"}});
	await router.send({participant: {name: "Old"}});
	assert.deepStrictEqual(sent, [["a", "Opus"], ["g", "Gem"], ["a", "Old"]]);
	assert(router.is_abort_error("g") && !router.is_abort_error("z"));
	await assert.rejects(new_router({anthropic: make("a")}).send({participant: {name: "Gem", provider: "google"}}), /No backend for provider "google"/);
});

// ------------------------------------------------------------------------------------------------
// OpenAI, through the Responses API.

const backend_openai = require("../src/backend_openai");

function oai_response(output, opts = {}) {
	return {
		id: `resp_${++tool_id_counter}`,
		object: "response",
		status: opts.status || "completed",
		incomplete_details: opts.incomplete_details || null,
		model: "gpt-6.1-sol",
		output: output,
		usage: opts.usage || {input_tokens: 1000, input_tokens_details: {cached_tokens: 700, cache_write_tokens: 200}, output_tokens: 90, output_tokens_details: {reasoning_tokens: 60}, total_tokens: 1090},
	};
}

function fake_openai(respond, opts = {}) {
	let bodies = [];
	let warnings = [];
	let backend = backend_openai.new_openai_backend("okey", {
		on_warning: (m) => warnings.push(m),
		sleep: async () => {},
		fetch: async (url, init) => {
			assert.strictEqual(url, "https://api.openai.com/v1/responses");
			assert.strictEqual(init.headers.authorization, "Bearer okey");
			let body = JSON.parse(init.body);
			bodies.push(body);
			return respond(body, bodies.length - 1);
		},
	});
	let send = backend.send.bind(backend);
	backend.send = async (req) => {
		if (opts.validate !== false) {
			validate_request(req);
		}
		return send(req);
	};
	return {backend, bodies, warnings};
}

test("openai: room messages become Responses input items, and stranded reasoning is dropped", () => {
	let reasoning = {type: "reasoning", id: "rs_1", summary: [], encrypted_content: "ENC1"};
	let call = {type: "function_call", id: "fc_1", call_id: "call_1", name: "calculate", arguments: "{\"expression\":\"2+2\"}", status: "completed"};
	let lonely = {type: "reasoning", id: "rs_2", summary: [], encrypted_content: "ENC2"};
	let items = backend_openai.to_input([
		{role: "user", content: [
			{type: "text", text: "look"},
			{type: "image", source: {type: "base64", media_type: "image/png", data: "AAAA"}},
		]},
		{role: "assistant", content: [
			{type: "thinking", thinking: "", signature: "", native: reasoning},
			{type: "tool_use", id: "call_1", name: "calculate", input: {expression: "2+2"}, native: call},
		]},
		{role: "user", content: [{type: "tool_result", tool_use_id: "call_1", content: "2+2 = 4"}]},
		{role: "assistant", content: [
			{type: "thinking", thinking: "", signature: "", native: lonely},	// Its reply was cut off, so only rebuilt text follows.
		]},
		{role: "assistant", content: [{type: "text", text: "It's 4."}]},
		{role: "user", content: [{type: "text", text: "next"}]},
	]);
	assert.deepStrictEqual(items, [
		{role: "user", content: [{type: "input_text", text: "look"}, {type: "input_image", image_url: "data:image/png;base64,AAAA"}]},
		reasoning,
		call,
		{type: "function_call_output", call_id: "call_1", output: "2+2 = 4"},
		{role: "assistant", content: "It's 4."},
		{role: "user", content: [{type: "input_text", text: "next"}]},
	]);
	assert.strictEqual(items[1], reasoning, "native items are sent as the very same objects");
});

test("openai: replies become Anthropic-shaped messages, with usage converted and strict nulls dropped", () => {
	let m = backend_openai.to_message(oai_response([
		{type: "reasoning", id: "rs_1", summary: [{type: "summary_text", text: "Thinking it over."}], encrypted_content: "E"},
		{type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{type: "output_text", text: "Hello.", annotations: []}]},
		{type: "function_call", id: "fc_1", call_id: "call_9", name: "write_file", arguments: "{\"filename\":\"a.md\",\"content\":\"x\",\"folder\":null,\"overwrite\":null}"},
	]));
	assert.strictEqual(m.stop_reason, "tool_use");
	assert.deepStrictEqual(m.content.map(b => b.type), ["thinking", "text", "tool_use"]);
	assert.strictEqual(m.content[0].thinking, "Thinking it over.");
	assert.deepStrictEqual(m.content[2].input, {filename: "a.md", content: "x"}, "nulls for unused optional fields are dropped");
	assert.strictEqual(m.content[2].id, "call_9", "the call_id is what tool results refer to");
	assert.deepStrictEqual(m.usage, {input_tokens: 100, cache_read_input_tokens: 700, cache_creation_input_tokens: 200, output_tokens: 90});

	assert.deepStrictEqual(backend_openai.to_message(oai_response([{type: "function_call", call_id: "c", name: "read_file", arguments: "{not json"}])).content[0].input, {});
	assert.strictEqual(backend_openai.to_message(oai_response([{type: "message", content: [{type: "output_text", text: "Cut"}]}], {status: "incomplete", incomplete_details: {reason: "max_output_tokens"}})).stop_reason, "max_tokens");
	let refusal = backend_openai.to_message(oai_response([{type: "message", content: [{type: "refusal", refusal: "I can't help with that."}]}]));
	assert.strictEqual(refusal.stop_reason, "refusal");
	assert.strictEqual(refusal.content[0].text, "I can't help with that.");
	assert.throws(() => backend_openai.to_message({status: "failed", error: {message: "server_error"}}), /failed: server_error/);
});

test("openai: strict tools send optional fields as nullable and required; others go non-strict", () => {
	let {make_file_tools} = require("../src/storage");
	let write_file = make_file_tools(true).find(t => t.name === "write_file");
	let sent = backend_openai.to_function_tool(write_file, true);
	assert.strictEqual(sent.strict, true);
	assert.strictEqual(sent.parameters.additionalProperties, false);
	assert.deepStrictEqual(sent.parameters.required.slice().sort(), Object.keys(write_file.input_schema.properties).sort());
	assert.deepStrictEqual(sent.parameters.properties.filename.type, "string", "required fields stay as they were");
	assert.deepStrictEqual(sent.parameters.properties.folder.type, ["string", "null"]);
	assert(sent.parameters.properties.folder.enum.includes(null));
	assert.deepStrictEqual(write_file.input_schema.properties.folder.type, "string", "the room's own tool is untouched");

	let pass_tool = backend_openai.to_function_tool(require("../src/room").TOOLS[0], true);
	assert.strictEqual(pass_tool.strict, false);
	let loose = backend_openai.to_function_tool(write_file, false);
	assert.strictEqual(loose.strict, false);
	assert.strictEqual(loose.parameters.additionalProperties, undefined);
	assert.deepStrictEqual(loose.parameters.properties.folder.type, "string");
});

test("openai in the room: a tool step and a later turn replay OpenAI's items exactly, statelessly", async () => {
	let reasoning = {type: "reasoning", id: "rs_a", summary: [{type: "summary_text", text: "Use the calculator."}], encrypted_content: "SECRET=="};
	let call = {type: "function_call", id: "fc_a", call_id: "call_a", name: "calculate", arguments: "{\"expression\":\"6*7\"}", status: "completed"};
	let answer = {type: "message", id: "msg_a", role: "assistant", status: "completed", phase: "final_answer", content: [{type: "output_text", text: "42, @Opus.", annotations: []}]};
	let later = {type: "message", id: "msg_b", role: "assistant", status: "completed", content: [{type: "output_text", text: "Agreed.", annotations: []}]};

	let oai = fake_openai((body, n) => json_response(oai_response(n === 0 ? [reasoning, call] : (n === 1 ? [answer] : [later]))));
	let claude = fake_backend((name, req, n) => speak(`${name} ${n}, over to @Sol`));
	let cfg = make_cfg({first_speaker: "Sol", opening_message: "Six times seven?", max_turns: 3, farewell_round: false, show_thinking: true,
		system_prompt: path.join(__dirname, "..", "system", "standard.txt")});
	cfg.participants[1] = {name: "Sol", model: "gpt-6.1-sol", provider: "openai", full_name: "GPT-6.1 Sol", company: "OpenAI",
		max_tokens: 8000, effort: "low", price_tiers: pricing.tiers_for("gpt-6.1-sol", null)};
	let room = new_room(cfg, new_router({anthropic: claude, openai: oai.backend}));
	await room.run();

	let [first, second, third] = oai.bodies;
	assert.strictEqual(first.model, "gpt-6.1-sol");
	assert.strictEqual(first.store, false, "nothing is stored at OpenAI");
	assert.deepStrictEqual(first.include, ["reasoning.encrypted_content"]);
	assert.deepStrictEqual(first.reasoning, {effort: "low", summary: "auto"});
	assert.strictEqual(first.max_output_tokens, 8000);
	assert(first.instructions.includes("GPT-6.1 Sol, made by OpenAI"));
	assert.strictEqual(first.previous_response_id, undefined);
	assert.strictEqual(first.prompt_cache_key, "discourse-Sol-gpt-6.1-sol");
	assert.strictEqual(first.tools.find(t => t.name === "calculate").strict, true);

	assert.deepStrictEqual(second.input.slice(1), [reasoning, call, {type: "function_call_output", call_id: "call_a", output: "6*7 = 42"}]);
	assert.deepStrictEqual(third.input.slice(1, 5), [reasoning, call, {type: "function_call_output", call_id: "call_a", output: "6*7 = 42"}, answer]);
	assert.strictEqual(third.input[5].role, "user");
	assert(third.input[5].content[0].text.includes("<message from=\"Opus\">"));

	let t = turns(room);
	assert.deepStrictEqual(t.map(e => e.author), ["Sol", "Opus", "Sol"]);
	assert.strictEqual(t[0].text, "42, @Opus.");
	assert.deepStrictEqual(t[0].thinking, ["Use the calculator."]);
	assert(room.participants[1].cost > 0);
	assert(!JSON.stringify(claude.calls).includes("SECRET=="), "OpenAI's reasoning never reaches the other models");
});

test("openai: if the API rejects strict schemas, it carries on without them and says so once", async () => {
	let {make_file_tools} = require("../src/storage");
	let o = fake_openai((body) => body.tools.some(t => t.strict)
		? json_response({error: {message: "Invalid schema for function 'write_file': strict mode is not supported here", type: "invalid_request_error"}}, 400)
		: json_response(oai_response([{type: "message", content: [{type: "output_text", text: "fine"}]}])), {validate: false});
	let req = backend_request(make_file_tools(true));
	assert.strictEqual((await o.backend.send(req)).content[0].text, "fine");
	await o.backend.send(req);
	assert.deepStrictEqual(o.bodies.map(b => b.tools.some(t => t.strict)), [true, false, false]);
	assert.strictEqual(o.warnings.length, 1);
	assert(o.warnings[0].includes("strict mode is not supported here"));

	let bad = fake_openai(() => json_response({error: {message: "Unsupported value: 'max' for reasoning.effort"}}, 400), {validate: false});
	await assert.rejects(bad.backend.send(backend_request([])), /OpenAI API error 400: Unsupported value/);
	assert.strictEqual(bad.bodies.length, 1);
});

test("pricing and config: OpenAI models", () => {
	let short = {input_tokens: 100000, cache_read_input_tokens: 100000, cache_creation_input_tokens: 0, output_tokens: 10000};
	let long = {input_tokens: 300000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 10000};
	let tiers = pricing.tiers_for("gpt-6.1-sol", null);
	assert.strictEqual(pricing.cost_of_usage(tiers, short, "5m").toFixed(2), "0.31");
	assert.strictEqual(pricing.cost_of_usage(tiers, long, "5m").toFixed(2), "1.35", "over 272K, the whole request is repriced");
	let terra = pricing.tiers_for("gpt-6.1-terra", null);
	assert.strictEqual(pricing.cost_of_usage(terra, short, "5m").toFixed(4), "0.1550");
	assert.strictEqual(pricing.cost_of_usage(terra, long, "5m").toFixed(4), "0.6750", "Terra's long-context rates: 2x input, 1.5x output");

	let {load_config, read_api_keys} = require("../src/config");
	let dir = temp_dir();
	fs.writeFileSync(path.join(dir, "o.txt"), "okey");
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({openai_api_key_file: "o.txt",
		models: as_models([{name: "Sol", model: "gpt-6.1-sol", effort: "xhigh"}, {name: "Luna", model: "gpt-6-luna", effort: "none"}])}));
	let cfg = load_config(path.join(dir, "config.json"));
	assert.deepStrictEqual(cfg.participants.map(p => [p.provider, p.company]), [["openai", "OpenAI"], ["openai", "OpenAI"]]);
	assert.deepStrictEqual(read_api_keys(cfg), {openai: "okey"});
});

test("backend warnings reach the log and transcript, but never the models", async () => {
	let room;
	let gem = fake_google((body, n) => n === 0
		? json_response({error: {code: 400, message: "tool_choice 'validated' is not supported"}}, 400)
		: json_response(interaction([{type: "model_output", content: [{type: "text", text: `Gemini ${n}, @Opus`}]}])));
	gem.backend.on_warning = (m) => room.warn(m);
	let claude = fake_backend((name, req, n) => speak(`${name} ${n}, @Gemini`));
	let cfg = gemini_cfg({first_speaker: "Gemini", opening_message: "Hello", max_turns: 3, farewell_round: false,
		system_prompt: path.join(__dirname, "..", "system", "standard.txt"), transcript_dir: temp_dir()});
	room = new_room(cfg, new_router({anthropic: claude, google: gem.backend}));
	let files = require("../src/transcript").attach_transcript(room, cfg);
	await room.run();

	let warnings = room.log.filter(e => e.kind === "warning");
	assert.strictEqual(warnings.length, 1);
	assert(warnings[0].text.includes("schema-checked tool calls"));
	assert(fs.readFileSync(files.md_path, "utf8").includes("> *Warning: The Gemini API rejected schema-checked tool calls"));
	assert(fs.readFileSync(files.jsonl_path, "utf8").includes("\"kind\":\"warning\""));
	let seen = JSON.stringify(claude.calls) + JSON.stringify(gem.bodies.slice(1));
	assert(!seen.includes("schema-checked"), "no model is told about it");
});

test("shuffle: a fair Fisher-Yates shuffle or draw, announced to everyone, with checked input", () => {
	let {run_utility_tool} = require("../src/utility_tools");
	let r = run_utility_tool({name: "shuffle", input: {items: ["a", "b", "c", "d"]}}, "Argon", {random_int: (lo, hi) => lo});
	assert.strictEqual(r.summary, "shuffled 4 items (a, b, c, d): b, c, d, a");
	assert.strictEqual(r.announce, "Argon shuffled 4 items (a, b, c, d): b, c, d, a.");
	let d = run_utility_tool({name: "shuffle", input: {items: ["a", "b", "c"], draw: 2}}, "Argon", {random_int: (lo, hi) => hi - 1});
	assert.strictEqual(d.summary, "drew 2 of 3 (a, b, c): a, b");
	for (let bad of [{items: ["only"]}, {items: "a,b"}, {items: ["a", ""]}, {items: ["a", "b"], draw: 3}, {items: ["a", "b"], draw: 0}, {}]) {
		assert(run_utility_tool({name: "shuffle", input: bad}, "X").is_error, JSON.stringify(bad));
	}

	let counts = {};								// Every order of three equally likely, with real randomness.
	for (let i = 0; i < 6000; i++) {
		let s = run_utility_tool({name: "shuffle", input: {items: ["a", "b", "c"]}}, "X").summary.split(": ")[1];
		counts[s] = (counts[s] || 0) + 1;
	}
	assert.strictEqual(Object.keys(counts).length, 6);
	assert(Object.values(counts).every(n => n > 800 && n < 1200), JSON.stringify(counts));
});

test("note_to_host: reaches the host's log and transcript without stopping the room; the others aren't told", async () => {
	let room;
	let backend = fake_backend((name, req, n) => {
		if (name === "Opus" && n === 0) {
			return {content: [{type: "tool_use", id: "toolu_note", name: "note_to_host", input: {note: "Could we try a smaller room?", reply: "when you can"}}], stop_reason: "tool_use", usage: usage()};
		}
		if (name === "Opus" && n === 1) {
			return speak("Back to the game, @Sonnet.");
		}
		if (name === "Sonnet" && n === 0) {
			return {content: [{type: "tool_use", id: "toolu_status", name: "room_status", input: {}}], stop_reason: "tool_use", usage: usage()};
		}
		if (name === "Haiku") {
			return leave("Bye.", "Thanks for hosting.");
		}
		return speak(`${name} ${n}`);
	});
	let cfg = make_cfg({first_speaker: "Opus", opening_message: "Hello", max_turns: 4, budget: 2, host_present: true, farewell_round: false, transcript_dir: temp_dir()});
	room = new_room(cfg, backend, {template: "x", random: () => 0});
	let files = require("../src/transcript").attach_transcript(room, cfg);
	room.on("event", (e) => {
		if (e.kind === "turn" && room.turn_count >= 4) {
			room.host_end();
		}
	});
	await room.run();

	let opus_result = backend.calls.filter(c => c.name === "Opus")[1].req.messages.slice(-1)[0].content[0];
	assert.strictEqual(opus_result.type, "tool_result");
	assert(opus_result.content.startsWith("Your note is on its way to Host. The other models aren't told, and the room carries on."));
	assert(opus_result.content.includes("If Host replies, it will be an ordinary message in the room."));
	let t = turns(room);
	assert.strictEqual(t[0].author, "Opus");
	assert.strictEqual(t[0].text, "Back to the game, @Sonnet.", "the same turn went on to speak");
	assert.deepStrictEqual(room.log.filter(e => e.kind === "host_note").map(e => [e.author, e.text, e.reply]), [["Opus", "Could we try a smaller room?", "when you can"]]);

	let status = backend.calls.filter(c => c.name === "Sonnet")[1].req.messages.slice(-1)[0].content[0].content;
	assert(status.includes("Turns: 1 model turn completed so far, of 4. The room starts closing at 4."), status);
	assert(/Budget: about \d+% used\. The room starts closing at 90%\./.test(status), status);
	assert(status.includes("Here: Opus, Sonnet, Haiku, and Host (the host, present"));

	let others = JSON.stringify(backend.calls.filter(c => c.name !== "Opus"));
	assert(!others.includes("smaller room"), "the other models never see the note");
	assert(!JSON.stringify(backend.calls.filter(c => c.name !== "Sonnet")).includes("Turns:"), "nor anyone else's status check");

	assert.deepStrictEqual(room.notes_for_host().map(n => n.author), ["Opus", "Haiku"], "notes from note_to_host and from leaving");
	let md = fs.readFileSync(files.md_path, "utf8");
	assert(md.includes("> *Note to Host from Opus (reply when you can): Could we try a smaller room?*"));
	assert(md.includes("Notes left for Host:\n\n- Opus (reply when you can): Could we try a smaller room?\n- Haiku: Thanks for hosting."));

	let bad = room.take_host_note(room.participants[0], {note: "   "});
	assert(bad.is_error && !bad.entry);
	assert(room.take_host_note(room.participants[0], {note: "x".repeat(4001)}).is_error);
});

test("system prompt: new tools, queued mentions, and that nothing is trimmed", () => {
	let cfg = make_cfg({host_present: true, system_prompt: path.join(__dirname, "..", "system", "standard.txt")});
	let s = build_system_prompt(cfg, cfg.participants[0]);
	assert(s.includes("Nothing is trimmed or summarized"));
	assert(s.includes("they're queued for the floor in the order you mentioned them"));
	assert(s.includes("note_to_host leaves them a note without stopping the room"));
	assert(s.includes("For Host, though, the @ does nothing"));
	assert(s.includes("roll_dice and shuffle give real randomness"));
	assert(s.includes("room_status tells you how much is left"));
	assert(/This session started on \w+day, \w+ \d{1,2}, \d{4}, at \d{1,2}:\d{2} [AP]M \S+ \(the host's local time\)\./.test(s), "the date comes with the clock time");
	let room = new_room(cfg, fake_backend(() => speak("x")), {template: "x"});
	assert(/The time now is \d{1,2}:\d{2} [AP]M \S+\./.test(room.status_for(room.participants[0]).content), "room_status gives the time now");
	let absent = build_system_prompt(make_cfg({host_present: false, system_prompt: cfg.system_prompt}), cfg.participants[0]);
	assert(absent.includes("note_to_host leaves them a note to read afterwards"));
});

test("sit_out: no turns until @mentioned; the others are told; the farewell round still includes them", async () => {
	let backend = fake_backend((name, req, n) => {
		if (name === "Haiku" && n === 0) {
			return {content: [{type: "text", text: "I'll watch this one.", citations: null}, {type: "tool_use", id: "toolu_sit", name: "sit_out", input: {}}], stop_reason: "tool_use", usage: usage()};
		}
		if (name === "Opus" && n === 3) {
			return speak("Haiku, want in? @Haiku");
		}
		return speak(`${name} ${n}`);
	});
	let room = new_room(make_cfg({first_speaker: "Haiku", max_turns: 10, farewell_round: true}), backend, {template: "x", random: () => 0});
	room.host_say("Hello");
	await room.run();

	let order = turns(room).filter(e => !e.closing).map(e => e.author);
	let back = order.indexOf("Haiku", 1);
	assert.deepStrictEqual(order.slice(0, 8), ["Haiku", "Opus", "Sonnet", "Opus", "Sonnet", "Opus", "Sonnet", "Opus"], "no turns for Haiku while sitting out");
	assert.strictEqual(order[8], "Haiku", "the @mention brought Haiku straight back");
	assert(back === 8);
	assert.strictEqual(turns(room)[0].text, "I'll watch this one.", "a message in the same reply is posted");
	assert(room.log.some(e => e.kind === "notice" && e.text === "Haiku is sitting out, and won't take turns until someone @mentions them."));
	let sonnet_view = JSON.stringify(backend.calls.filter(c => c.name === "Sonnet")[0].req.messages);
	assert(sonnet_view.includes("Haiku is sitting out"), "the others are told");
	let haiku_back = backend.calls.filter(c => c.name === "Haiku")[1].req.messages;
	let catch_up = haiku_back[haiku_back.length - 1].content.map(b => b.text || "").join("");
	assert(catch_up.includes("Opus 2") && catch_up.includes("Sonnet 2"), "on return, Haiku sees everything that happened meanwhile");
	assert(turns(room).some(e => e.closing && e.author === "Haiku"), "farewell round includes everyone");

	let r2 = new_room(make_cfg({host_present: true}), fake_backend(() => speak("x")), {template: "x"});
	r2.participants[1].sitting_out = true;
	assert(r2.status_for(r2.participants[0]).content.includes("Sitting out until mentioned: Sonnet."));
	r2.host_give_floor("Sonnet");
	assert.strictEqual(r2.participants[1].sitting_out, false, "/next brings a model back too");
});

test("sit_out: if everyone sits out, the room goes quiet; /resume brings them all back", async () => {
	let backend = fake_backend((name, req, n) => n === 0
		? {content: [{type: "tool_use", id: `toolu_s${name}`, name: "sit_out", input: {}}], stop_reason: "tool_use", usage: usage()}
		: speak(`${name} ${n}`));
	let room = new_room(make_cfg({host_present: true, max_turns: 6, farewell_round: false}), backend, {template: "x", random: () => 0});
	room.host_say("Hello");
	let run = room.run();
	await until(() => room.quiet);
	assert.strictEqual(turns(room).length, 3);
	assert(room.participants.every(p => p.sitting_out));
	room.host_resume();
	await run;
	assert(turns(room).length === 6 && turns(room).slice(3).every(e => e.action === "speak"));
});

test("open_envelope: several at once, with any that can't be opened reported", () => {
	let {run_utility_tool, new_envelopes} = require("../src/utility_tools");
	let envelopes = new_envelopes();
	let run = (who, name, input) => run_utility_tool({name, input}, who, {envelopes});
	run("Sol", "create_envelope", {label: "a", content: "one"});
	run("Sol", "create_envelope", {label: "b", content: "two"});
	run("Luna", "create_envelope", {label: "c", content: "three", sealed: true});
	let r = run("Sol", "open_envelope", {numbers: [1, 2, 3, 1]});
	assert(!r.is_error);
	assert(r.content.includes("envelope #1 (\"a\")") && r.content.includes("(\"b\"): two"));
	assert(r.content.includes("Not opened: Envelope #3 is sealed: only Luna can open it."));
	assert(r.announce.startsWith("Sol opened 2 envelopes: envelope #1"));
	assert.strictEqual(envelopes.unopened("Luna").length, 1);
	assert(run("Sol", "open_envelope", {numbers: [1]}).content.includes("already open"));
	assert(run("Sol", "open_envelope", {numbers: []}).is_error);
	assert(run("Luna", "open_envelope", {number: 3}).content.includes("three"), "the earlier single-number form still works");
});

test("peek_envelope: your own (even sealed) and anyone's unsealed, privately, with the others told", async () => {
	let {run_utility_tool, new_envelopes} = require("../src/utility_tools");
	let envelopes = new_envelopes();
	let run = (who, name, input) => run_utility_tool({name, input}, who, {envelopes});
	run("Luna", "create_envelope", {label: "my bid", content: "seven", sealed: true});
	run("Opus", "create_envelope", {label: "guess", content: "forty"});

	let own = run("Luna", "peek_envelope", {numbers: [1]});
	assert(!own.is_error);
	assert.strictEqual(own.content, "Inside envelope #1 (\"my bid\"): seven. Only you see this; the others are told you looked, and the envelopes stay closed.");
	assert.strictEqual(own.announce, "Luna peeked inside their own envelope #1 (\"my bid\"), without opening it.");
	assert(!own.summary.includes("seven"), "the host's summary leaves the contents out");
	assert.strictEqual(envelopes.unopened().length, 2, "peeking opens nothing");

	let theirs = run("Sol", "peek_envelope", {numbers: [2, 1]});
	assert(!theirs.is_error);
	assert(theirs.content.startsWith("Inside envelope #2 (\"guess\", Opus's): forty."));
	assert(theirs.content.includes("Couldn't look inside: Envelope #1 is sealed: only Luna can look inside."));
	assert(!theirs.content.includes("seven"));
	assert.strictEqual(theirs.announce, "Sol peeked inside Opus's envelope #2 (\"guess\"), without opening it.");

	assert(run("Sol", "peek_envelope", {numbers: [1]}).is_error, "a sealed envelope of someone else's can't be peeked");
	assert(run("Sol", "peek_envelope", {numbers: [9]}).is_error);
	run("Opus", "open_envelope", {numbers: [2]});
	let open = run("Sol", "peek_envelope", {numbers: [2]});
	assert.strictEqual(open.announce, "", "no notice for an envelope that's already open");
	assert(open.content.includes("already open"));

	// In the room: the notice reaches the others, and the contents don't.
	let backend = fake_backend((name, req, n) => {
		if (name === "Opus" && n === 0) return file_step(tool("create_envelope", {label: "secret", content: "hidden words"}));
		if (name === "Sonnet" && n === 0) return file_step(tool("peek_envelope", {numbers: [1]}));
		return speak(`${name} ${n}`);
	});
	let room = new_room(make_cfg({max_turns: 3, farewell_round: false}), backend, {template: "x", random: () => 0});
	await room.run();
	let haiku = JSON.stringify(backend.calls.filter(c => c.name === "Haiku").pop().req.messages);
	assert(haiku.includes("Sonnet peeked inside Opus's envelope #1"));
	assert(!haiku.includes("hidden words"));
});

test("wait_for_host: nobody speaks until the host does, or /resume lets them start", async () => {
	for (let start of ["say", "resume"]) {
		let backend = fake_backend((name, req, n) => speak(`${name} ${n}`));
		let room = new_room(make_cfg({host_present: true, wait_for_host: true, max_turns: 2, farewell_round: false}), backend, {template: "x", random: () => 0});
		let run = room.run();
		await new Promise(r => setTimeout(r, 30));
		assert.strictEqual(backend.calls.length, 0, "nobody has spoken yet");
		assert.strictEqual(room.state().awaiting_start, true);
		if (start === "say") {
			room.host_say("Hello, everyone.");
		} else {
			room.host_resume();
		}
		await run;
		assert.strictEqual(turns(room).length, 2);
		assert.strictEqual(room.state().awaiting_start, false);
		let first_view = last_user_text(backend.calls[0].req);
		assert.strictEqual(first_view.includes("Hello, everyone."), start === "say", "the host's message is the first thing the models answer");
	}

	let opening = new_room(make_cfg({host_present: true, wait_for_host: true, opening_message: "Hi"}), fake_backend(() => speak("x")), {template: "x"});
	opening.open();
	assert.strictEqual(opening.awaiting_start, false, "an opening message already counts as the host going first");

	let {load_config} = require("../src/config");
	let dir = temp_dir();
	fs.writeFileSync(path.join(dir, "a.txt"), "akey");
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({anthropic_api_key_file: "a.txt", host_present: false, wait_for_host: true,
		models: {Opus: {model: "claude-opus-5-5"}, Haiku: {model: "claude-haiku-5-5"}}}));
	assert.throws(() => load_config(path.join(dir, "config.json")), /wait_for_host needs host_present/);
});

test("/status for the host: dollars, who's left, what the room is waiting for, and notes", async () => {
	let backend = fake_backend((name, req, n) => {
		if (name === "Haiku") return leave("Bye.", "Thanks!");
		return speak(`${name} ${n}`);
	});
	let room = new_room(make_cfg({host_present: true, wait_for_host: true, budget: 2, max_turns: 3, farewell_round: false}), backend, {template: "x", random: () => 0});
	let run = room.run();
	await new Promise(r => setTimeout(r, 20));
	let before = room.status_for(null, true).content;
	assert(before.includes("Now: Waiting for you to speak first."), before);
	assert(before.includes("Budget: $0.00 of $2.00, about 0%."));
	assert(before.includes("Notes left for you: 0."));
	room.host_say("Hello");
	await run;
	let after = room.status_for(null, true).content;
	assert(after.includes("Left: Haiku."), after);
	assert(after.includes("Notes left for you: 1 (/notes to read them)."));
	assert(!after.includes("may not read everything"), "the host's version doesn't describe the host to the host");
	let model_view = room.status_for(room.participants[0]).content;
	assert(!model_view.includes("$") && model_view.includes("Budget: about"), "the models' version is unchanged");
});

test("rename_file: renames in place, keeping content and history; won't replace a file unless asked", () => {
	let root = temp_dir();
	let mine = new_storage(root, "gpt-6.1-sol");
	let storages = {private: mine, shared: new_storage(root, "shared")};
	let run = (input) => run_file_tool(storages, {name: "rename_file", input}, {key: "Sol", stamp: "Sol (GPT-6.1 Sol, gpt-6.1-sol)"});

	mine.write("first_session.md", "notes", "Sol (GPT-6.1 Sol, gpt-6.1-sol)");
	let created = mine.read_meta()["first_session.md"];
	let r = run({filename: "first_session.md", new_name: "sol_notes.md"});
	assert(!r.is_error, r.content);
	assert.strictEqual(r.content, "Renamed first_session.md to sol_notes.md.");
	assert.strictEqual(r.announce, "", "private renames aren't announced");
	assert.strictEqual(mine.read("sol_notes.md").text, "notes");
	assert(!mine.exists("first_session.md"));
	assert.deepStrictEqual(mine.read_meta()["sol_notes.md"], created, "the file's history goes with it");
	assert.strictEqual(mine.read_meta()["first_session.md"], undefined);

	mine.write("other.md", "other", "x");
	r = run({filename: "sol_notes.md", new_name: "OTHER.md"});
	assert(r.is_error && r.content.includes("There's already a file called other.md. Choose another name, or set overwrite to true"), r.content);
	assert.strictEqual(mine.read("other.md").text, "other", "nothing was replaced");
	r = run({filename: "sol_notes.md", new_name: "other.md", overwrite: true});
	assert.strictEqual(r.content, "Renamed sol_notes.md to other.md, replacing the file that had that name.");
	assert.strictEqual(mine.read("other.md").text, "notes");
	assert.deepStrictEqual(mine.read_meta()["other.md"], created, "the replaced file's record goes, the moved file's stays");

	r = run({filename: "other.md", new_name: "Other.md"});
	assert.strictEqual(r.content, "Renamed other.md to Other.md.", "a change of case is a rename");
	assert.deepStrictEqual(mine.files().map(f => f.name), ["Other.md"]);
	assert(run({filename: "Other.md", new_name: "Other.md"}).content.includes("already has that name"));
	assert(run({filename: "missing.md", new_name: "x.md"}).content.includes("No file called missing.md"));
	assert(run({filename: "Other.md", new_name: "../escape.md"}).content.includes("Invalid filename"));
	assert(run({filename: "Other.md"}).content.includes("The call was missing new_name (it included filename)"));
	assert(run({filename: "Other.md", new_name: "y.md", to_folder: "attic"}).content.includes("to_folder must be"));

	mine.write("seen.md", "a", "x");
	run_file_tool(storages, {name: "read_file", input: {filename: "seen.md"}}, {key: "Sol", stamp: "Sol"});
	run({filename: "seen.md", new_name: "seen2.md"});
	let w = run_file_tool(storages, {name: "write_file", input: {filename: "seen2.md", content: "b"}}, {key: "Sol", stamp: "Sol"});
	assert(!w.is_error, "having read it before the rename still counts: " + w.content);

	if (try_symlink(path.join(root, "outside.txt"), path.join(mine.folder, "link.md"), "file")) {
		fs.writeFileSync(path.join(root, "outside.txt"), "outside");
		assert(run({filename: "seen2.md", new_name: "link.md", overwrite: true}).is_error, "won't replace a link");
		assert(run({filename: "link.md", new_name: "z.md"}).is_error, "won't rename a link");
		assert.strictEqual(fs.readFileSync(path.join(root, "outside.txt"), "utf8"), "outside");
	}
});

test("rename_file: moves between private and shared, announced to the others, within the shared folder's limits", () => {
	let root = temp_dir();
	let shared = new_storage(root, "shared");
	let sol = {private: new_storage(root, "gpt-6.1-sol"), shared};
	let run = (input) => run_file_tool(sol, {name: "rename_file", input}, {key: "Sol", stamp: "Sol (GPT-6.1 Sol, gpt-6.1-sol)"});

	sol.private.write("draft.md", "a story", "Sol (GPT-6.1 Sol, gpt-6.1-sol)");
	let created = sol.private.read_meta()["draft.md"];
	let r = run({filename: "draft.md", new_name: "story.md", to_folder: "shared"});
	assert.strictEqual(r.content, "Moved draft.md to your shared folder as story.md.");
	assert.strictEqual(r.announce, "Sol moved story.md into the shared folder from their private folder.");
	assert.strictEqual(shared.read("story.md").text, "a story");
	assert(!sol.private.exists("draft.md"));
	assert.deepStrictEqual(shared.read_meta()["story.md"], created);

	r = run({filename: "story.md", new_name: "story.md", folder: "shared", to_folder: "private"});
	assert.strictEqual(r.content, "Moved story.md to your private folder.");
	assert.strictEqual(r.announce, "Sol moved story.md out of the shared folder, into their private folder.");
	assert(sol.private.exists("story.md") && !shared.exists("story.md"));

	shared.write("plan.md", "x", "Opus");
	r = run({filename: "plan.md", new_name: "the_plan.md", folder: "shared"});
	assert.strictEqual(r.announce, "Sol renamed plan.md to the_plan.md in the shared folder.");

	for (let i = shared.files().length; i < LIMITS.file_count; i++) {
		shared.write(`filler${i}.md`, "x", "t");
	}
	r = run({filename: "story.md", new_name: "story.md", to_folder: "shared"});
	assert(r.is_error && r.content.includes("maximum of"), "the shared folder's limits apply: " + r.content);
	assert(sol.private.exists("story.md"), "and the file stays where it was");
});

test("rename_file in the room: a shared rename reaches the others as a notice", async () => {
	let root = temp_dir();
	let backend = fake_backend((name, req, n) => {
		if (name === "Opus" && n === 0) return file_step(tool("write_file", {filename: "draft.md", content: "hello", folder: "shared"}));
		if (name === "Opus" && n === 1) return file_step(tool("rename_file", {filename: "draft.md", new_name: "final.md", folder: "shared"}));
		return speak(`${name} ${n}`);
	});
	let room = new_room(make_cfg({storage_dir: root, max_turns: 2, farewell_round: false, first_speaker: "Opus"}), backend, {template: "x", random: () => 0});
	await room.run();
	let sonnet = JSON.stringify(backend.calls.filter(c => c.name === "Sonnet")[0].req.messages);
	assert(sonnet.includes("Opus renamed draft.md to final.md in the shared folder."), sonnet.slice(-400));
	assert(fs.existsSync(path.join(root, "shared", "final.md")));
});

// ------------------------------------------------------------------------------------------------
// render_svg: drawings the models make.

const {render_svg, RENDER_LONG_EDGE} = require("../src/render");
const {MAX_RENDERS, MAX_IMAGES} = require("../src/room");

const SVG_BOX = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect x="0" y="0" width="100" height="100" fill="#0000ff"/></svg>`;

async function mean_rgb(im) {
	let stats = await sharp(Buffer.from(im.data, "base64")).stats();
	return stats.channels.slice(0, 3).map(c => Math.round(c.mean));
}

test("render_svg: scaled to the long edge, flattened on white, and nothing outside the file is drawn", async () => {
	let im = await render_svg(SVG_BOX);
	assert.deepStrictEqual([im.width, im.height, im.media_type], [RENDER_LONG_EDGE, RENDER_LONG_EDGE / 2, "image/png"]);
	let decoded = await sharp(Buffer.from(im.data, "base64")).metadata();
	assert.deepStrictEqual([decoded.width, decoded.height, decoded.hasAlpha], [im.width, im.height, false], "the data matches, with no transparency");
	assert.deepStrictEqual(await mean_rgb(im), [128, 128, 255], "half blue, half white background");
	assert.strictEqual(im.tokens, Math.ceil(im.width / 28) * Math.ceil(im.height / 28));

	let viewbox = await render_svg(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 400"><rect width="300" height="400" fill="red"/></svg>`);
	assert.deepStrictEqual([viewbox.width, viewbox.height], [768, 1024], "a viewBox alone gives the size");
	let huge = await render_svg(`<svg xmlns="http://www.w3.org/2000/svg" width="100000" height="50000"><rect width="100000" height="50000" fill="red"/></svg>`);
	assert.deepStrictEqual([huge.width, huge.height], [1024, 512], "a huge declared size is drawn small");

	// A link to a real file beside the test's working files: not followed, by path or by URL.

	let dir = temp_dir();
	let red = await make_image(dir, "red.png", 50, 50);
	for (let href of [red, `file://${red}`, "red.png"]) {
		let linked = await render_svg(`<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><image href="${href}" width="100" height="100"/></svg>`);
		assert.deepStrictEqual(await mean_rgb(linked), [255, 255, 255], `${href} isn't drawn`);
	}
	let entity = `<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x SYSTEM "file://${red}">]><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><text>&x;</text></svg>`;
	await assert.rejects(render_svg(entity), /couldn't be read as SVG/);

	await assert.rejects(render_svg(""), /the file is empty/);
	await assert.rejects(render_svg("<svg><rect"), /couldn't be read as SVG \(XML parse error/);
	await assert.rejects(render_svg("just some notes"), /couldn't be read as SVG/);
});

test("render_svg in the room: posted after the message, seen by everyone including its author, and saved for the host", async () => {
	let root = temp_dir();
	let backend = fake_backend((name, req, n) => {
		if (name === "Opus" && n === 0) return file_step(tool("write_file", {filename: "map.svg", content: SVG_BOX, folder: "shared"}), tool("render_svg", {filename: "map.svg", folder: "shared"}));
		if (name === "Opus" && n === 1) return speak("Here's the map.");
		if (name === "Sonnet" && n === 0) return file_step(tool("write_file", {filename: "mine.svg", content: SVG_BOX}), tool("render_svg", {filename: "mine.svg"}));
		if (name === "Sonnet" && n === 1) return pass();
		return speak(`${name} ${n}`);
	});
	let cfg = make_cfg({storage_dir: root, max_turns: 4, farewell_round: false, first_speaker: "Opus", transcript_dir: temp_dir()});
	let room = new_room(cfg, backend, {template: "x", random: () => 0});
	let files = require("../src/transcript").attach_transcript(room, cfg);
	await room.run();

	let opus_steps = backend.calls.filter(c => c.name === "Opus");
	let result = opus_steps[1].req.messages.pop().content.find(b => b.type === "tool_result" && b.content.startsWith("Rendered"));
	assert(result.content.startsWith("Rendered map.svg in the shared folder as Image 1 (1024x512). It will be posted to the room after your message"), result.content);

	let kinds = room.log.map(e => e.kind);
	assert.deepStrictEqual(room.log.filter(e => e.kind === "render").map(e => [e.author, e.images.map(im => im.number)]), [["Opus", [1]], ["Sonnet", [2]]]);
	assert.strictEqual(kinds.indexOf("render"), kinds.indexOf("turn") + 1, "right after the turn that rendered it");

	let blocks = backend.calls.find(c => c.name === "Sonnet").req.messages.flatMap(m => m.content);
	let i = blocks.findIndex(b => b.type === "image");
	assert(i > 0, "Sonnet sees the drawing");
	assert(blocks[i - 1].text.endsWith("<message from=\"Opus\">\nHere's the map.\n</message>\n\n<notice>Image 1, rendered by Opus from map.svg in the shared folder:</notice>"), blocks[i - 1].text);

	let haiku = backend.calls.find(c => c.name === "Haiku").req.messages.flatMap(m => m.content);
	let labels = haiku.filter(b => b.type === "text").map(b => b.text).join("\n");
	assert(labels.includes("<notice>Image 2, rendered by Sonnet from mine.svg in Sonnet's private folder:</notice>"), "a private file is named as such");
	assert(labels.indexOf("Sonnet passed.") < labels.indexOf("Image 2, rendered by Sonnet"), "a render with a pass still follows the turn");
	assert.strictEqual(haiku.filter(b => b.type === "image").length, 2);

	// Opus's own view, at its next turn: its turn as assistant messages, then the drawing.

	let later = opus_steps[2].req.messages;
	let own = later.findIndex(m => m.role === "assistant" && JSON.stringify(m.content).includes("Here's the map."));
	let after = later[own + 1].content;
	assert(after.some(b => b.type === "text" && b.text.includes("<notice>Image 1, rendered by you from map.svg in the shared folder:</notice>")));
	assert(after.some(b => b.type === "image"), "the author sees its own drawing after its turn");

	let status = room.status_for(room.get_participant("Haiku")).content;
	assert(status.includes(`Renders (render_svg): ${MAX_RENDERS - 2} of ${MAX_RENDERS} left this session.`), status);
	assert.strictEqual(room.images_left(), MAX_IMAGES, "renders don't use up the host's images");

	let entry = fs.readFileSync(files.jsonl_path, "utf8").trim().split("\n").map(JSON.parse).find(e => e.kind === "render");
	assert(entry.images[0].file.endsWith("-images/image-1.png") && !entry.images[0].data, "saved as a file, not inline");
	let saved = path.join(path.dirname(files.jsonl_path), entry.images[0].file);
	assert.strictEqual(fs.readFileSync(saved).toString("base64"), room.log.find(e => e.kind === "render").images[0].data);
	let md = fs.readFileSync(files.md_path, "utf8");
	assert(md.includes(`![Image 1: map.svg (shared), rendered by Opus](${entry.images[0].file})`), "the Markdown shows it");
	assert(md.includes("Opus rendered map.svg in the shared folder as Image 1 (1024x512, about 703 tokens)."));
});

test("render_svg: errors, the session limit, numbering shared with the host's images, and nothing after a refusal", async () => {
	let root = temp_dir();
	let dir = temp_dir();
	let photo = await prepare_image(await make_image(dir, "a.jpg", 100, 100));
	let results = [];
	let backend = fake_backend((name, req, n) => {
		let last = req.messages[req.messages.length - 1].content.filter(b => b.type === "tool_result").map(b => b.content);
		results.push(...last);
		if (name === "Opus" && n === 0) return file_step(
			tool("write_file", {filename: "a.svg", content: SVG_BOX}),
			tool("write_file", {filename: "notes.md", content: "not a drawing"}),
			tool("render_svg", {filename: "missing.svg"}),
			tool("render_svg", {filename: "notes.md"}),
			tool("render_svg", {filename: "a.svg", folder: "elsewhere"}),
			tool("render_svg", {filename: "a.svg"}),
			tool("render_svg", {filename: "a.svg"}));
		if (name === "Opus" && n === 1) return speak("Two of the same.");
		if (name === "Sonnet" && n === 0) return file_step(tool("write_file", {filename: "b.svg", content: SVG_BOX}), tool("render_svg", {filename: "b.svg"}));
		if (name === "Sonnet" && n === 1) return {content: [], stop_reason: "refusal", usage: usage()};
		return speak(`${name} ${n}`);
	});
	let room = new_room(make_cfg({storage_dir: root, host_present: true, max_turns: 3, farewell_round: false, first_speaker: "Opus"}), backend, {template: "x", random: () => 0});
	room.host_say("A photo first.", [photo]);
	room.render_count = MAX_RENDERS - 3;				// Three left: two for Opus, one for Sonnet.
	await room.run();

	assert(results.includes("Error: No file called missing.svg."), results.join("\n"));
	assert(results.some(r => /^Error: notes\.md couldn't be drawn: it couldn't be read as SVG/.test(r)));
	assert(results.includes("Error: folder must be \"private\" or \"shared\"."));
	assert(results.some(r => r.startsWith("Rendered a.svg as Image 2 (1024x512).") && r.endsWith("The room has 2 renders left this session.")));
	assert(results.some(r => r.startsWith("Rendered a.svg as Image 3") && r.endsWith("The room has 1 render left this session.")));
	assert(results.some(r => r.startsWith("Rendered b.svg as Image 4") && r.endsWith("That was the room's last render this session.")));

	let renders = room.log.filter(e => e.kind === "render");
	assert.deepStrictEqual(renders.map(e => [e.author, e.images.map(im => im.number)]), [["Opus", [2, 3]]], "the refused turn's drawing is never posted");
	assert(!backend.calls.filter(c => c.name !== "Sonnet").some(c => JSON.stringify(c.req.messages).includes("rendered by Sonnet")));

	let ops = room.log.filter(e => e.kind === "tool_op" && e.tool === "render_svg");
	assert.deepStrictEqual(ops.map(o => o.is_error), [true, true, true, false, false, false]);
	assert.strictEqual(ops[0].summary, "tried render_svg on \"missing.svg\", error: No file called missing.svg.");
	assert(room.log.every(e => e.kind !== "tool_op" || !e.announce || !e.announce.includes("render")), "rendering itself isn't announced: the image is");

	let over = await room.run_render(room.get_participant("Opus"), {filename: "a.svg"}, {renders: []});
	assert.strictEqual(over.content, `Error: The room has already rendered ${MAX_RENDERS} drawings this session, which is its limit.`);
	let no_name = await room.run_render(room.get_participant("Opus"), {}, {renders: []});
	assert.strictEqual(no_name.content, "Error: Say which file to draw, for example \"map.svg\".");

	room.shared_storage.write("chart.svg", SVG_BOX, "Sonnet");
	let elsewhere = await room.run_render(room.get_participant("Opus"), {filename: "chart.svg", preview: true}, {renders: [], previews: []});
	assert.strictEqual(elsewhere.content, "Error: No file called chart.svg in your private folder, but the shared folder has chart.svg. To use that one, set folder to \"shared\".");
	elsewhere = await room.run_render(room.get_participant("Opus"), {filename: "a.svg", folder: "shared", preview: true}, {renders: [], previews: []});
	assert.strictEqual(elsewhere.content, "Error: No file called a.svg in the shared folder, but your private folder has a.svg. To use that one, set folder to \"private\".");
});

// ------------------------------------------------------------------------------------------------
// Private previews of a drawing, and zoom_image.

const {zoom, check_region, describe_region} = require("../src/zoom");
const {MAX_PREVIEWS, MAX_ZOOMS} = require("../src/room");

// Red on the left, blue on the right, and a small green square at (300, 50).

const SVG_DOT = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><rect width="200" height="200" fill="#ff0000"/><rect x="200" width="200" height="200" fill="#0000ff"/><rect x="300" y="50" width="10" height="10" fill="#00ff00"/></svg>`;
const DOT_AREA = {left: 0.75, top: 0.25, right: 0.775, bottom: 0.3};

async function assert_colour(im, expected, message) {
	let actual = await mean_rgb(im);
	assert(actual.every((v, i) => Math.abs(v - expected[i]) <= 16), `${message}: ${actual} isn't near ${expected}`);
}

test("render_svg preview: its author alone sees it, in the same turn, at half size, without using a render; five each", async () => {
	let root = temp_dir();
	let results = [];
	let backend = fake_backend((name, req, n) => {
		results.push(...req.messages[req.messages.length - 1].content.filter(b => b.type === "tool_result").map(b => b.content));
		if (name === "Opus" && n === 0) return file_step(tool("write_file", {filename: "a.svg", content: SVG_BOX}), tool("render_svg", {filename: "a.svg", preview: true}));
		if (name === "Opus" && n === 1) return file_step(tool("edit_file", {filename: "a.svg", old_text: "#0000ff", new_text: "#ff0000"}), tool("render_svg", {filename: "a.svg", preview: true}));
		if (name === "Opus" && n === 2) return speak("Still drawing.");
		if (name === "Sonnet" && n === 0) return {content: [tool("write_file", {filename: "s.svg", content: SVG_BOX, folder: "shared"}), tool("render_svg", {filename: "s.svg", folder: "shared", preview: true}), tool("pass", {})], stop_reason: "tool_use", usage: usage()};
		return speak(`${name} ${n}`);
	});
	let cfg = make_cfg({storage_dir: root, max_turns: 5, farewell_round: false, first_speaker: "Opus", transcript_dir: temp_dir()});
	let room = new_room(cfg, backend, {template: "x {{storage_note}}", random: () => 0});
	let files = require("../src/transcript").attach_transcript(room, cfg);
	await room.run();

	assert(results.includes("Drew a private preview of a.svg (512x256): it's below, after the tool results, as preview 1. Only you see it; nothing is posted to the room, and the others aren't told. To show the room, call render_svg again without preview. You have 4 previews left this session."), results.join("\n"));
	assert(backend.calls[0].req.system.includes("with preview, only you see it"), "the prompt mentions previews");

	// The very next request of the same turn carries it, right after the tool results.

	let opus_calls = backend.calls.filter(c => c.name === "Opus");
	let preview_in = async (content, number, colour) => {
		let i = content.findIndex(b => b.type === "text" && b.text.includes(`<notice>Preview ${number}:`));
		assert(i > 0 && content.slice(0, i).every(b => b.type === "tool_result"), "after the tool results, before anything else");
		assert(content[i].text.startsWith(`<notice>Preview ${number}: a.svg in your private folder, as it is now. Only you see this; nothing was posted to the room:</notice>`), content[i].text);
		let size = await sharp(Buffer.from(content[i + 1].source.data, "base64")).metadata();
		assert.deepStrictEqual([content[i + 1].type, size.width, size.height], ["image", 512, 256]);
		await assert_colour(content[i + 1].source, colour, `preview ${number}`);
	};
	let second = opus_calls[1].req.messages;
	assert.strictEqual(second.length, 3, "still Opus's first turn: what it saw, its tool calls, and their results");
	await preview_in(second[2].content, 1, [128, 128, 255]);
	let third = opus_calls[2].req.messages;
	await preview_in(third[4].content, 2, [255, 128, 128]);
	assert.deepStrictEqual(third.slice(0, 3), second, "and the first preview is still where it was");

	// At Opus's next turn the whole of that turn is replayed exactly as it went.

	let later = opus_calls[3].req.messages;
	assert.deepStrictEqual(later.slice(0, 5), third, "replayed exactly");
	assert.strictEqual(JSON.stringify(later).split("<notice>Preview ").length - 1, 2, "each preview once");

	let kinds = room.log.map(e => e.kind);
	assert.deepStrictEqual(room.log.filter(e => e.kind === "preview").map(e => [e.author, e.images[0].number, e.images[0].source]), [["Opus", 1, "a.svg"], ["Opus", 2, "a.svg"], ["Sonnet", 1, "s.svg"]], "logged for the host as each is drawn");
	assert(kinds.indexOf("preview") < kinds.indexOf("turn"), "before the turn is over");
	assert(!kinds.includes("render"));
	assert.deepStrictEqual([room.render_count, room.image_count], [0, 0], "no render used, and no image number taken");
	assert.deepStrictEqual(turns(room)[0].steps.map(st => st.previews), [[1], [2], undefined], "the turn records which previews followed which step");

	// Nobody else sees any of it; a preview drawn in a turn's last step waits for the next turn.

	let haiku = JSON.stringify(backend.calls.filter(c => c.name === "Haiku").map(c => c.req.messages));
	assert(haiku.includes("s.svg") && !haiku.includes("a.svg"), "a shared file's creation is announced, as ever");
	assert(!haiku.includes("\"image\"") && !haiku.includes("review"), "but Haiku sees nothing of either preview");
	assert(!JSON.stringify(room.build_view(room.get_participant("Opus")).messages).includes("Preview 1: s.svg"), "nor Opus of Sonnet's");
	let sonnet_next = room.build_view(room.get_participant("Sonnet")).messages;
	let own = sonnet_next.findIndex(m => m.role === "assistant");
	assert(sonnet_next[own + 1].content[3].text.startsWith("<notice>Preview 1: s.svg in the shared folder, as it is now."), "after the three tool results");
	assert.strictEqual(sonnet_next[own + 1].content[4].type, "image");

	let opus = room.get_participant("Opus");
	assert(room.status_for(opus).content.includes(`Your private previews (render_svg with preview): ${MAX_PREVIEWS - 2} of ${MAX_PREVIEWS} left this session.`));
	assert(room.status_for(room.get_participant("Haiku")).content.includes(`Your private previews (render_svg with preview): ${MAX_PREVIEWS} of ${MAX_PREVIEWS} left`), "counted per model");
	assert(room.status_for(opus).content.includes(`Renders (render_svg): ${MAX_RENDERS} of ${MAX_RENDERS} left`));
	assert(!room.status_for(null, true).content.includes("Your private previews"));

	while (opus.previews.length < MAX_PREVIEWS) {
		assert(!(await room.run_render(opus, {filename: "a.svg", preview: true}, {renders: [], previews: []})).is_error);
	}
	let over = await room.run_render(opus, {filename: "a.svg", preview: true}, {renders: [], previews: []});
	assert.strictEqual(over.content, `Error: You've already had ${MAX_PREVIEWS} previews this session, which is the limit. Rendering without preview still works, and shows the room.`);
	let shown = await room.run_render(opus, {filename: "a.svg"}, {renders: [], previews: []});
	assert(shown.content.startsWith("Rendered a.svg as Image 1 (1024x512)."), shown.content);
	room.render_count = MAX_RENDERS;
	let spare = await room.run_render(room.get_participant("Haiku"), {filename: "s.svg", folder: "shared", preview: true}, {renders: [], previews: []});
	assert(!spare.is_error, "a preview doesn't need one of the room's renders");

	let lines = fs.readFileSync(files.jsonl_path, "utf8").trim().split("\n");
	let entry = lines.map(JSON.parse).find(e => e.kind === "preview");
	assert(entry.images[0].file.endsWith("-images/preview-Opus-1.png") && !entry.images[0].data, "saved as a file of its own");
	assert(fs.existsSync(path.join(path.dirname(files.jsonl_path), entry.images[0].file)));
	assert(lines.every(l => l.length < 20000), "no image data in the JSONL");
	let md = fs.readFileSync(files.md_path, "utf8");
	assert(md.includes(`![Private preview 1 for Opus: a.svg, seen only by Opus](${entry.images[0].file})`), md);
	assert(md.includes("Opus drew a private preview of a.svg (512x256, about 190 tokens)."));
});

test("zoom: areas are checked, cut upright from the original, and a zoom of a zoom goes back to it", async () => {
	assert.throws(() => check_region({left: 0, top: 0, right: 0.5}), /must all be numbers, as fractions of the image from 0 to 1/);
	assert.throws(() => check_region({left: 25, top: 0, right: 45, bottom: 1}), /left is 25, but the edges are fractions of the image, from 0 to 1/);
	assert.throws(() => check_region({left: 0.5, top: 0, right: 0.5, bottom: 1}), /right must be more than left, and bottom more than top/);
	assert.throws(() => check_region({left: 0.5, top: 0, right: 0.505, bottom: 1}), /the area is too small/);
	assert.throws(() => check_region(null), /must all be numbers/);
	assert.deepStrictEqual(check_region({left: 0, top: 0, right: 1, bottom: 1, extra: 1}), {left: 0, top: 0, right: 1, bottom: 1});
	assert.strictEqual(describe_region({left: 0.25, top: 0.4, right: 0.45, bottom: 0.625}), "from 25% to 45% of the way across, and 40% to 62.5% of the way down");

	let dir = temp_dir();
	let png = await sharp(Buffer.from(SVG_DOT)).png().toBuffer();
	let big = path.join(dir, "big.jpg");
	await sharp(png).resize(4000, 2000, {kernel: "nearest"}).jpeg({quality: 95}).toFile(big);
	let turned = path.join(dir, "turned.jpg");						// Stored on its side, with EXIF saying so.
	await sharp(png).rotate(270).withMetadata({orientation: 6}).jpeg({quality: 95}).toFile(turned);

	let half = await zoom({kind: "file", path: big}, {left: 0, top: 0, right: 0.5, bottom: 1});
	assert.deepStrictEqual([half.image.width, half.image.height, half.image.media_type], [1024, 1024, "image/jpeg"], "a large area is reduced to the long edge");
	assert.strictEqual(half.detail, "cut from the original file, which has 2000x2000 pixels there");
	await assert_colour(half.image, [255, 0, 0], "the left half");
	assert.strictEqual(half.image.tokens, 37 * 37);

	let dot = await zoom({kind: "file", path: big}, DOT_AREA);
	assert.deepStrictEqual([dot.image.width, dot.image.height], [512, 512], "a small one is enlarged");
	assert.strictEqual(dot.detail, "cut from the original file, which has only 100x100 pixels there, so it's enlarged");
	await assert_colour(dot.image, [0, 255, 0], "the dot, whole");

	let upright = await zoom({kind: "file", path: turned}, {left: 0, top: 0, right: 0.5, bottom: 1});
	await assert_colour(upright.image, [255, 0, 0], "the left half as it was shown, not as it was stored");
	let tiny = await zoom({kind: "file", path: turned}, DOT_AREA);
	assert.deepStrictEqual([tiny.image.width, tiny.image.height], [80, 80], "enlarged at most eightfold");

	let drawn = await zoom({kind: "svg", text: SVG_DOT}, {left: 0.5, top: 0, right: 1, bottom: 1});
	assert.deepStrictEqual([drawn.image.width, drawn.image.height, drawn.image.media_type, drawn.detail], [1024, 1024, "image/png", "drawn again from the SVG at this size"]);
	await assert_colour(drawn.image, [0, 0, 254], "the right half, less one small dot");
	let inner = await zoom({kind: "svg", text: SVG_DOT, region: {left: 0.5, top: 0, right: 1, bottom: 1}}, {left: 0.5, top: 0.25, right: 0.55, bottom: 0.3});
	assert.deepStrictEqual(Object.values(inner.region).map(v => Math.round(v * 1000) / 1000), [0.75, 0.25, 0.775, 0.3], "an area of an area is an area of the original");
	await assert_colour(inner.image, [0, 255, 0], "which is the dot again");

	fs.unlinkSync(big);
	await assert.rejects(zoom({kind: "file", path: big}, DOT_AREA), /its original file can no longer be read/);
	await assert.rejects(zoom({kind: "svg", text: "not a drawing"}, DOT_AREA), /its SVG couldn't be read/);
});

test("zoom_image in the room: cut from the host's original, posted for everyone, and only of what the room has seen", async () => {
	let root = temp_dir();
	let dir = temp_dir();
	let big = path.join(dir, "big.jpg");
	await sharp(await sharp(Buffer.from(SVG_DOT)).png().toBuffer()).resize(4000, 2000, {kernel: "nearest"}).jpeg({quality: 95}).toFile(big);
	let photo = await prepare_image(big);
	assert.strictEqual(photo.path, big);

	let results = [];
	let backend = fake_backend((name, req, n) => {
		results.push(...req.messages[req.messages.length - 1].content.filter(b => b.type === "tool_result").map(b => b.content));
		if (name === "Opus" && n === 0) return file_step(
			tool("zoom_image", Object.assign({image: 1}, DOT_AREA)),
			tool("write_file", {filename: "d.svg", content: SVG_DOT}),
			tool("render_svg", {filename: "d.svg"}),
			tool("zoom_image", Object.assign({image: 3}, DOT_AREA)),
			tool("zoom_image", {image: 1, left: 75, top: 25, right: 78, bottom: 30}),
			tool("zoom_image", Object.assign({image: 9}, DOT_AREA)),
			tool("zoom_image", DOT_AREA));
		if (name === "Opus" && n === 1) return speak("A closer look.");
		if (name === "Sonnet" && n === 0) return file_step(
			tool("zoom_image", {image: 2, left: 0, top: 0, right: 0.5, bottom: 0.5}),
			tool("zoom_image", {image: 3, left: 0.5, top: 0, right: 1, bottom: 1}));
		if (name === "Sonnet" && n === 1) return speak("Closer still.");
		if (name === "Haiku" && n === 0) return file_step(tool("write_file", {filename: "e.svg", content: SVG_BOX}), tool("render_svg", {filename: "e.svg"}));
		if (name === "Haiku" && n === 1) return {content: [], stop_reason: "refusal", usage: usage()};
		return speak(`${name} ${n}`);
	});
	let cfg = make_cfg({storage_dir: root, host_present: true, max_turns: 3, farewell_round: false, first_speaker: "Opus", transcript_dir: temp_dir()});
	let room = new_room(cfg, backend, {template: "x", random: () => 0});
	let files = require("../src/transcript").attach_transcript(room, cfg);
	room.host_say("A photo.", [photo]);
	await room.run();

	let area = "the area from 75% to 77.5% of the way across, and 25% to 30% of the way down, cut from the original file, which has only 100x100 pixels there, so it's enlarged";
	assert(results.includes(`Zoomed into Image 1, as Image 2 (512x512): ${area}. It will be posted to the room after your message, and you'll see it then, along with everyone else. The room has ${MAX_ZOOMS - 1} zooms left this session.`), results.join("\n"));
	assert(results.includes("Error: There's no Image 3 in the room yet: it's posted after your message, so you can zoom into it from your next turn on."));
	assert(results.includes("Error: Left is 75, but the edges are fractions of the image, from 0 to 1 (0.5 is the middle), not pixels or percentages."));
	assert(results.includes("Error: There's no Image 9 in the room."));
	assert(results.includes("Error: Say which image, by its number: 3 for Image 3."));

	assert.deepStrictEqual(room.log.filter(e => ["host", "render", "zoom"].includes(e.kind)).map(e => [e.kind, e.author || "", e.images.map(im => im.number)]),
		[["host", "", [1]], ["render", "Opus", [3]], ["zoom", "Opus", [2]], ["zoom", "Sonnet", [4, 5]]], "Haiku's refused drawing was never posted");
	assert(!Object.hasOwn(room.log.find(e => e.kind === "host").images[0], "path"), "the host's path isn't in the log");

	let sonnet = backend.calls.find(c => c.name === "Sonnet").req.messages.flatMap(m => m.content);
	let i = sonnet.findIndex(b => b.type === "text" && b.text.includes("a closer look at Image 1"));
	assert(sonnet[i].text.endsWith(`<notice>Image 2, a closer look at Image 1, asked for by Opus: ${area}:</notice>`), sonnet[i].text);
	await assert_colour(sonnet[i + 1].source, [0, 255, 0], "everyone gets the dot from the original");
	assert.strictEqual(sonnet.filter(b => b.type === "image").length, 3, "the photo, the drawing and the zoom");

	let opus_later = room.build_view(room.get_participant("Opus")).messages.flatMap(m => m.content).filter(b => b.type === "text").map(b => b.text).join("\n");
	assert(opus_later.includes("<notice>Image 2, a closer look at Image 1, asked for by you:"), "its author sees it after the turn, like everyone");
	assert(opus_later.includes("<notice>Image 5, a closer look at Image 3, asked for by Sonnet: the area from 50% to 100% of the way across, and 0% to 100% of the way down, drawn again from the SVG at this size:</notice>"));

	let again = room.log.find(e => e.kind === "zoom" && e.author === "Sonnet").images[0];
	assert.deepStrictEqual([again.number, again.of, again.detail], [4, 2, "cut from the original file, which has only 50x50 pixels there, so it's enlarged"], "a zoom into a zoom goes back to the original");

	let opus = room.get_participant("Opus");
	let refused = await room.run_zoom(opus, Object.assign({image: 6}, DOT_AREA), {zooms: []});
	assert.strictEqual(refused.content, "Error: There's no Image 6 in the room.", "a drawing from a refused turn can't be reached by zooming");
	assert(room.status_for(opus).content.includes(`Zooms (zoom_image): ${MAX_ZOOMS - 3} of ${MAX_ZOOMS} left this session.`));
	assert.strictEqual(room.images_left(), MAX_IMAGES - 1, "zooms don't use up the host's images");

	fs.unlinkSync(big);
	let gone = await room.run_zoom(opus, Object.assign({image: 1}, DOT_AREA), {zooms: []});
	assert.strictEqual(gone.content, "Error: Image 1 couldn't be zoomed into: its original file can no longer be read.");
	assert(room.log.some(e => e.kind === "warning" && e.text.startsWith("zoom_image: Image 1 couldn't be zoomed into")), "the host is told");
	room.zoom_count = MAX_ZOOMS;
	let over = await room.run_zoom(opus, Object.assign({image: 3}, DOT_AREA), {zooms: []});
	assert.strictEqual(over.content, `Error: The room has already zoomed into ${MAX_ZOOMS} images this session, which is its limit.`);

	let jsonl = fs.readFileSync(files.jsonl_path, "utf8");
	assert(!jsonl.includes(dir) && !JSON.stringify(backend.calls).includes(dir), "where the host keeps the photo reaches neither the transcript nor the models");
	let entry = jsonl.trim().split("\n").map(JSON.parse).find(e => e.kind === "zoom");
	assert(entry.images[0].file.endsWith("-images/image-2.jpg") && !entry.images[0].data && entry.images[0].of === 1);
	let md = fs.readFileSync(files.md_path, "utf8");
	assert(md.includes(`![Image 2: a closer look at Image 1, asked for by Opus](${entry.images[0].file})`), "the Markdown shows it");
	assert(md.includes("Opus zoomed into Image 1 as Image 2 (from 75% to 77.5% of the way across, and 25% to 30% of the way down; 512x512, about 361 tokens)."));
});

// ------------------------------------------------------------------------------------------------
// The library: things the host has collected, for the models to open.

const {load_library, catalogue, find_item} = require("../src/library");
const {MAX_LIBRARY_OPENS} = require("../src/room");

async function make_library(entries, files) {
	let dir = temp_dir();
	for (let [name, content] of Object.entries(files)) {
		if (content === "IMAGE") {
			await make_image(dir, name, 300, 200);
		} else {
			fs.writeFileSync(path.join(dir, name), content);
		}
	}
	fs.writeFileSync(path.join(dir, "index.txt"), entries.join("\n"));
	return dir;
}

const PARABLE = "Before the law sits a gatekeeper. " + "word ".repeat(140);

test("library: the index is parsed, every listed file is checked, and problems are reported", async () => {
	let dir = await make_library([
		"# A comment, and a blank line next.",
		"",
		"parable.txt: A parable about a gatekeeper.",
		"lighthouse.jpg: A photograph of a lighthouse.",
		"Parable.txt: The same file, listed twice.",
		"no colon here",
		"../escape.txt: Outside the folder.",
		"missing.txt: Not there.",
		"empty_desc.txt:",
		"long.txt: Too long.",
		"index.txt: The index itself.",
		"linked.txt: A symlink.",
		"notes.md: Spaces after the colon  ",
	], {"parable.txt": PARABLE, "lighthouse.jpg": "IMAGE", "long.txt": "x".repeat(50001), "notes.md": "Some notes.\r\n"});
	fs.symlinkSync(path.join(dir, "parable.txt"), path.join(dir, "linked.txt"));

	let lib = load_library(dir);
	assert.deepStrictEqual(lib.items.map(it => [it.name, it.kind]), [["parable.txt", "text"], ["lighthouse.jpg", "image"], ["notes.md", "text"]]);
	assert.strictEqual(lib.items[2].description, "Spaces after the colon");
	assert.strictEqual(lib.items[2].text, "Some notes.");
	let problems = lib.problems.join("\n");
	for (let expected of ["line 5: Parable.txt is listed twice", "line 6: expected \"filename: description\"", "line 7: \"../escape.txt\" isn't a usable filename",
		"line 8: there's no file called missing.txt", "line 9: empty_desc.txt has no description", "line 10: long.txt is too long (50001 characters; at most 50000)",
		"line 11: \"index.txt\" isn't a usable filename", "line 12: linked.txt isn't a plain file"]) {
		assert(problems.includes(expected), `${expected}\n---\n${problems}`);
	}
	assert(!problems.includes(dir), "messages name files, not the host's paths");

	let opened = new Map([["lighthouse.jpg", "Sol"]]);
	assert.strictEqual(catalogue(lib, opened), [
		"- parable.txt (text, about 150 words): A parable about a gatekeeper.",
		"- lighthouse.jpg (image; opened by Sol this session): A photograph of a lighthouse.",
		"- notes.md (text, about 2 words): Spaces after the colon",
	].join("\n"));
	assert.strictEqual(find_item(lib, "PARABLE.TXT").name, "parable.txt", "names are case-insensitive");

	assert.deepStrictEqual(load_library(path.join(dir, "nowhere")).problems, [`The library folder ${path.join(dir, "nowhere")} doesn't exist.`]);
	let bare = temp_dir();
	assert.deepStrictEqual(load_library(bare).problems, ["The library folder has no index.txt, so it's empty."]);
});

test("library in the room: browsed privately, opened for everyone, and saved for the host", async () => {
	let dir = await make_library(["parable.txt: A parable about a gatekeeper.", "lighthouse.jpg: A photograph of a lighthouse.", "broken.png: Not really an image.", "bad line"],
		{"parable.txt": PARABLE, "lighthouse.jpg": "IMAGE", "broken.png": "not an image"});
	let results = [];
	let backend = fake_backend((name, req, n) => {
		results.push(...req.messages[req.messages.length - 1].content.filter(b => b.type === "tool_result").map(b => b.content));
		if (name === "Opus" && n === 0) return file_step(tool("list_library", {}), tool("open_library_item", {filename: "Parable.txt"}), tool("open_library_item", {filename: "lighthouse.jpg"}), tool("open_library_item", {filename: "broken.png"}));
		if (name === "Opus" && n === 1) return speak("Two things from the shelf.");
		if (name === "Sonnet" && n === 0) return file_step(tool("open_library_item", {filename: "parable.txt"}), tool("open_library_item", {filename: "nothing.txt"}));
		return speak(`${name} ${n}`);
	});
	let cfg = make_cfg({library_dir: dir, max_turns: 4, farewell_round: false, first_speaker: "Opus", transcript_dir: temp_dir()});
	let room = new_room(cfg, backend, {template: "x {{library_note}}", random: () => 0});
	let files = require("../src/transcript").attach_transcript(room, cfg);
	await room.run();

	let system = backend.calls[0].req.system;
	assert(system.includes("Host keeps a small library of things from outside the room, which none of you wrote: 3 items at the moment."), system);
	assert(system.includes(`The room can open ${MAX_LIBRARY_OPENS} items a session between you.`));
	assert(room.log.some(e => e.kind === "warning" && e.text === "Library: index.txt line 4: expected \"filename: description\"."), "index problems are shown to the host");

	assert(results[0].startsWith("The library has 3 items, collected by Host:\n\n- parable.txt (text, about 150 words): A parable about a gatekeeper."), results[0]);
	assert(results[1].startsWith("You opened parable.txt from the library. The others will see it after your message.") && results[1].includes(`<file name="parable.txt">\n${PARABLE.trim()}\n</file>`), "the opener gets the text at once");
	assert(results[2].startsWith("You opened lighthouse.jpg from the library. It will be shown to everyone, you included, after your message, as Image 1."), results[2]);
	assert.strictEqual(results[3], "Error: broken.png couldn't be opened. Host has been told.");
	assert(room.log.some(e => e.kind === "warning" && e.text.startsWith("Library: broken.png couldn't be opened: Couldn't read")));
	assert(results.includes("Error: parable.txt has already been opened this session, by Opus, so it's already in everyone's view, above."));
	assert(results.includes("Error: There's no item called nothing.txt in the library. list_library shows what there is."));

	let kinds = room.log.map(e => e.kind);
	assert.strictEqual(kinds.indexOf("library"), kinds.indexOf("turn") + 1, "posted right after the turn");
	let sonnet = backend.calls.find(c => c.name === "Sonnet").req.messages.flatMap(m => m.content);
	let text = sonnet.filter(b => b.type === "text").map(b => b.text).join("\n");
	assert(text.includes(`<message from="Opus">\nTwo things from the shelf.\n</message>\n\n<notice>Opus opened parable.txt from the library: A parable about a gatekeeper.</notice>\n<file name="parable.txt">\n${PARABLE.trim()}\n</file>`), text.slice(0, 600));
	assert(text.includes("<notice>Image 1, from the library, opened by Opus: lighthouse.jpg, A photograph of a lighthouse.</notice>"));
	assert.strictEqual(sonnet.filter(b => b.type === "image").length, 1);
	assert(!text.includes("The library has 3 items"), "the catalogue stays private");

	let opus_later = backend.calls.filter(c => c.name === "Opus")[2].req.messages;
	let own = opus_later.findIndex(m => m.role === "assistant" && JSON.stringify(m.content).includes("Two things from the shelf."));
	let after = opus_later[own + 1].content;
	assert(after.some(b => b.type === "text" && b.text.includes("Image 1, from the library, opened by you")) && after.some(b => b.type === "image"), "the opener sees the image after its turn");
	assert.strictEqual(JSON.stringify(after).split("Before the law sits").length - 1, 0, "but isn't sent the text a second time");

	assert(room.status_for(room.get_participant("Haiku")).content.includes(`Library: ${MAX_LIBRARY_OPENS - 2} of ${MAX_LIBRARY_OPENS} openings left this session.`));
	assert(room.list_library().content.includes("- parable.txt (text, about 150 words; opened by Opus this session)"));

	let jsonl = fs.readFileSync(files.jsonl_path, "utf8");
	let photo = room.log.find(e => e.kind === "library").images[0].data;
	assert(!jsonl.includes(photo.slice(0, 100)), "no image data in the JSONL");
	let entry = jsonl.trim().split("\n").map(JSON.parse).find(e => e.kind === "library");
	assert(entry.items[1].file.endsWith("-images/image-1.jpg") && entry.items[1].name === "lighthouse.jpg");
	let md = fs.readFileSync(files.md_path, "utf8");
	assert(md.includes("<details><summary>Library: parable.txt, opened by Opus</summary>"));
	assert(md.includes(`![Image 1: lighthouse.jpg (library), opened by Opus](${entry.items[1].file})`));
	assert(md.includes("Opus opened parable.txt from the library (about"));
});

test("library: a refused turn's item is never shown and can still be opened; the session limit; no library, no tools", async () => {
	let dir = await make_library(["parable.txt: A parable.", "other.txt: Another."], {"parable.txt": PARABLE, "other.txt": "Something else."});
	let backend = fake_backend((name, req, n) => {
		if (name === "Opus" && n === 0) return file_step(tool("open_library_item", {filename: "parable.txt"}));
		if (name === "Opus" && n === 1) return {content: [], stop_reason: "refusal", usage: usage()};
		if (name === "Sonnet" && n === 0) return file_step(tool("open_library_item", {filename: "parable.txt"}));
		return speak(`${name} ${n}`);
	});
	let room = new_room(make_cfg({library_dir: dir, max_turns: 3, farewell_round: false, first_speaker: "Opus"}), backend, {template: "x", random: () => 0});
	await room.run();
	let posted = room.log.filter(e => e.kind === "library");
	assert.deepStrictEqual(posted.map(e => [e.author, e.items.map(it => it.name)]), [["Sonnet", ["parable.txt"]]], "Sonnet could open what Opus's refused turn had opened");
	assert(!backend.calls.filter(c => c.name === "Haiku").some(c => JSON.stringify(c.req.messages).includes("Opus opened parable.txt")));

	for (let i = room.library_opened.size; i < MAX_LIBRARY_OPENS; i++) {
		room.library_opened.set(`filler-${i}`, "Haiku");
	}
	let over = await room.open_library_item(room.get_participant("Haiku"), {filename: "other.txt"}, {library: []});
	assert.strictEqual(over.content, `Error: The room has already opened ${MAX_LIBRARY_OPENS} items from the library this session, which is its limit.`);
	assert(room.list_library().content.endsWith("The room has opened as many items as it can this session."));

	let empty = await make_library(["# Nothing yet."], {});
	let none = new_room(make_cfg({library_dir: empty}), fake_backend(() => speak("hi")), {template: "x {{library_note}}", random: () => 0});
	assert(!none.participants[0].tools.some(t => t.name === "list_library"), "an empty library offers no tools");
	assert.strictEqual(none.participants[0].system, "x", "and isn't mentioned");
});

test("library, unlabelled: the others get an item without its name or description until anyone reveals it", async () => {
	let dir = await make_library(["parable.txt: A parable about a gatekeeper.", "lighthouse.jpg: A photograph of a lighthouse.", "other.txt: Another."],
		{"parable.txt": PARABLE, "lighthouse.jpg": "IMAGE", "other.txt": "Something else."});
	let results = [];
	let backend = fake_backend((name, req, n) => {
		results.push(...req.messages[req.messages.length - 1].content.filter(b => b.type === "tool_result").map(b => `${name}: ${b.content}`));
		if (name === "Opus" && n === 0) return file_step(tool("open_library_item", {filename: "lighthouse.jpg", unlabelled: true}), tool("open_library_item", {filename: "parable.txt", unlabelled: true}), tool("reveal_library_item", {item: 1}));
		if (name === "Opus" && n === 1) return speak("What do you make of these?");
		if (name === "Sonnet" && n === 0) return file_step(tool("list_library", {}), tool("open_library_item", {filename: "lighthouse.jpg"}), tool("reveal_library_item", {item: 3}), tool("reveal_library_item", {}));
		if (name === "Sonnet" && n === 1) return speak("A tower, I think.");
		if (name === "Haiku" && n === 0) return file_step(tool("reveal_library_item", {item: 1}), tool("reveal_library_item", {item: 1}));
		if (name === "Haiku" && n === 1) return speak("Now we know.");
		if (name === "Opus" && n === 2) return file_step(tool("list_library", {}));
		return speak(`${name} ${n}`);
	});
	let cfg = make_cfg({library_dir: dir, max_turns: 5, farewell_round: false, first_speaker: "Opus", transcript_dir: temp_dir()});
	let room = new_room(cfg, backend, {template: "x {{library_note}}", random: () => 0});
	let files = require("../src/transcript").attach_transcript(room, cfg);
	await room.run();

	assert(backend.calls[0].req.system.includes("It can show an item unlabelled, without its name or description, until someone calls reveal_library_item."));
	let said = (start) => results.find(r => r.startsWith(start)) || assert.fail(`${start}\n---\n${results.join("\n")}`);
	assert(said("Opus: You opened lighthouse.jpg from the library. It will be shown to everyone, you included, after your message, as Image 1. The others get it without its name or description, as unlabelled item 1, so keep those out of your message too; anyone can show them later with reveal_library_item."));
	assert(said("Opus: You opened parable.txt from the library. The others will see it after your message. The others get it without its name or description, as unlabelled item 2").includes(`<file name="parable.txt">`), "the opener still reads the text at once");
	said("Opus: Error: There's no unlabelled item 1 in the room yet: it's shown after your message.");

	// What Sonnet was sent before anything was revealed: the items, and nothing that names them.

	let sonnet = backend.calls.find(c => c.name === "Sonnet").req.messages.flatMap(m => m.content);
	let text = sonnet.filter(b => b.type === "text").map(b => b.text).join("\n");
	assert(text.includes("<notice>Image 1, from the library, opened by Opus without its name or description, as unlabelled item 1:</notice>"), text);
	assert(text.includes(`<notice>Opus opened an item from the library without its name or description, as unlabelled item 2:</notice>\n<file name="unlabelled item 2">\n${PARABLE.trim()}\n</file>`));
	assert.strictEqual(sonnet.filter(b => b.type === "image").length, 1);
	for (let giveaway of ["lighthouse", "parable.txt", "A parable about", "A photograph"]) {
		assert(!text.includes(giveaway), `Sonnet wasn't told "${giveaway}"`);
	}

	let shelf = said("Sonnet: The library has 3 items");
	assert(shelf.includes("- parable.txt (text, about 150 words): A parable about a gatekeeper.\n- lighthouse.jpg (image): A photograph of a lighthouse."), "the catalogue doesn't say which items they are");
	assert(shelf.includes("2 items above are open in the room unlabelled, and aren't marked as opened until someone reveals them.\n\n8 more can be opened"), shelf);
	said("Sonnet: Error: lighthouse.jpg has already been opened this session, unlabelled, so it's already in everyone's view, above.");
	said("Sonnet: Error: There's no unlabelled item 3 in the room.");
	said("Sonnet: Error: Say which unlabelled item, by its number: 1 for unlabelled item 1.");

	said("Haiku: Revealed to everyone: unlabelled item 1 (Image 1), opened by Opus, is lighthouse.jpg, A photograph of a lighthouse.");
	said("Haiku: Error: Unlabelled item 1 has already been revealed: it's lighthouse.jpg, A photograph of a lighthouse.");

	let opus_later = backend.calls.filter(c => c.name === "Opus").pop().req.messages.flatMap(m => m.content).filter(b => b.type === "text").map(b => b.text).join("\n");
	assert(opus_later.includes("<notice>Image 1, from the library, opened by you as unlabelled item 1 (the others weren't given its name or description): lighthouse.jpg, A photograph of a lighthouse.</notice>"));
	assert(opus_later.includes("<notice>Haiku revealed unlabelled item 1 (Image 1), which Opus opened from the library: it's lighthouse.jpg, A photograph of a lighthouse.</notice>"), "everyone is told");
	let shelf_later = said("Opus: The library has 3 items");
	assert(shelf_later.includes("- parable.txt (text, about 150 words; opened by you, as unlabelled item 2, this session)"), shelf_later);
	assert(shelf_later.includes("- lighthouse.jpg (image; opened by Opus this session)") && !shelf_later.includes("open in the room unlabelled"), "once revealed, it's marked like any other");

	let sonnet_now = room.build_view(room.get_participant("Sonnet")).messages.flatMap(m => m.content).filter(b => b.type === "text").map(b => b.text).join("\n");
	let first = sonnet_now.indexOf("opened by Opus without its name or description, as unlabelled item 1:");
	assert(first > 0 && sonnet_now.indexOf("Haiku revealed unlabelled item 1") > first, "the first notice stays as it was; the reveal is a later one");
	assert(!sonnet_now.includes("opened by Opus: lighthouse.jpg"));

	let again = await room.open_library_item(room.get_participant("Opus"), {filename: "parable.txt"}, {library: []});
	assert.strictEqual(again.content, "Error: parable.txt has already been opened this session, by you, as unlabelled item 2, so it's already in everyone's view, above.");
	assert(room.status_for(room.get_participant("Haiku")).content.includes(`Library: ${MAX_LIBRARY_OPENS - 2} of ${MAX_LIBRARY_OPENS} openings left`));

	// The host's records always name the item.

	let entry = fs.readFileSync(files.jsonl_path, "utf8").trim().split("\n").map(JSON.parse).find(e => e.kind === "library");
	assert.deepStrictEqual(entry.items.map(it => [it.name, it.unlabelled]), [["lighthouse.jpg", 1], ["parable.txt", 2]]);
	let md = fs.readFileSync(files.md_path, "utf8");
	assert(md.includes(`![Image 1: lighthouse.jpg (library), opened by Opus, unlabelled (item 1)](${entry.items[0].file})`), md);
	assert(md.includes("<details><summary>Library: parable.txt, opened by Opus, unlabelled (item 2)</summary>"));
	assert(md.includes("Opus opened lighthouse.jpg from the library, unlabelled (item 1), as Image 1") && md.includes("Haiku revealed unlabelled item 1 (Image 1) as lighthouse.jpg."));
});

test("library, unlabelled: an item from a refused turn is forgotten, and can't be revealed", async () => {
	let dir = await make_library(["parable.txt: A parable.", "lighthouse.jpg: A photograph of a lighthouse."], {"parable.txt": PARABLE, "lighthouse.jpg": "IMAGE"});
	let backend = fake_backend((name, req, n) => {
		if (name === "Opus" && n === 0) return file_step(tool("open_library_item", {filename: "lighthouse.jpg", unlabelled: true}));
		if (name === "Opus" && n === 1) return {content: [], stop_reason: "refusal", usage: usage()};
		return speak(`${name} ${n}`);
	});
	let room = new_room(make_cfg({library_dir: dir, max_turns: 3, farewell_round: false, first_speaker: "Opus"}), backend, {template: "x", random: () => 0});
	await room.run();
	let sonnet = room.get_participant("Sonnet");
	assert.strictEqual(room.reveal_library_item(sonnet, {item: 1}).content, "Error: There's no unlabelled item 1 in the room.");
	assert.strictEqual((await room.run_zoom(sonnet, {image: 1, left: 0, top: 0, right: 1, bottom: 1}, {zooms: []})).content, "Error: There's no Image 1 in the room.", "nor reached by zooming");
	assert(!room.list_library(sonnet).content.includes("unlabelled"), "and the catalogue has nothing to hide");
	let next = await room.open_library_item(sonnet, {filename: "parable.txt", unlabelled: true}, {library: []});
	assert(next.content.includes("as unlabelled item 1,"), "the number is free again");
});

test("library: openings in earlier sessions are counted from the transcripts, and shown in the catalogue", async () => {
	let {opening_history} = require("../src/library");
	let dir = await make_library(["parable.txt: A parable.", "lighthouse.jpg: A photograph of a lighthouse.", "other.txt: Another."], {"parable.txt": PARABLE, "lighthouse.jpg": "IMAGE", "other.txt": "Something else."});
	let past = temp_dir();
	let line = (o) => JSON.stringify(o) + "\n";
	let opening = (...names) => line({kind: "library", author: "Opus", time: "2026-01-01T00:00:00.000Z", items: names.map(name => ({kind: "text", name}))});
	fs.writeFileSync(path.join(past, "2026-11-05_10-00-00.jsonl"), line({kind: "meta"}) + opening("parable.txt") + line({kind: "turn", text: "\"kind\":\"library\" is only talked about here"}));
	fs.writeFileSync(path.join(past, "2026-11-20_10-00-00.jsonl"), opening("Parable.txt", "lighthouse.jpg") + opening("gone_from_the_shelf.txt") + "{\"kind\":\"library\",\"items\":[{\"name\":\"other.txt");
	fs.writeFileSync(path.join(past, "2026-11-10_10-00-00.jsonl"), opening("parable.txt") + line({kind: "tool_op", tool: "open_library_item", summary: "tried to open \"other.txt\" from the library, error"}));
	fs.writeFileSync(path.join(past, "renamed.jsonl"), opening("lighthouse.jpg"));
	fs.writeFileSync(path.join(past, "2026-11-25_10-00-00.md"), opening("other.txt"));

	let history = opening_history(past);
	assert.deepStrictEqual([...history].sort(), [["gone_from_the_shelf.txt", {count: 1, last: "2026-11-20"}], ["lighthouse.jpg", {count: 2, last: "2026-11-20"}], ["parable.txt", {count: 3, last: "2026-11-20"}]],
		"once a session, by name in any case; a line cut short, a failed call, talk about it and other files don't count; a renamed file is dated by its entry");
	assert.strictEqual(opening_history(path.join(past, "nowhere")), null);

	let backend = fake_backend((name, req, n) => {
		if (name === "Opus" && n === 0) return file_step(tool("open_library_item", {filename: "other.txt"}));
		return speak(`${name} ${n}`);
	});
	let cfg = make_cfg({library_dir: dir, max_turns: 1, farewell_round: false, first_speaker: "Opus", transcript_dir: past});
	let room = new_room(cfg, backend, {template: "x {{library_note}}", random: () => 0});
	require("../src/transcript").attach_transcript(room, cfg);
	await room.run();
	assert.strictEqual(room.list_library(room.get_participant("Sonnet")).content, [
		"The library has 3 items, collected by Host:",
		"",
		"- parable.txt (text, about 150 words; opened in 3 earlier sessions, most recently on 2026-11-20): A parable.",
		"- lighthouse.jpg (image; opened in 2 earlier sessions, most recently on 2026-11-20): A photograph of a lighthouse.",
		"- other.txt (text, about 2 words; opened by Opus this session): Another.",
		"",
		"Items opened in earlier sessions say so, going by the room's transcripts; the rest never have been.",
		"",
		"9 more can be opened this session, with open_library_item.",
	].join("\n"));
	assert(backend.calls[0].req.system.includes("and whether it has been opened in an earlier session"));

	let next = new_room(make_cfg({library_dir: dir, transcript_dir: past}), backend, {template: "x", random: () => 0});
	assert(next.list_library().content.includes("- other.txt (text, about 2 words; opened in 1 earlier session, on "), "the session just held is in the next one's count");
	let fresh = new_room(make_cfg({library_dir: dir, transcript_dir: temp_dir()}), backend, {template: "x", random: () => 0});
	assert(fresh.list_library().content.includes("\n\nNothing here has been opened in an earlier session, going by the room's transcripts.\n\n"));
	let unknown = new_room(make_cfg({library_dir: dir}), backend, {template: "x", random: () => 0});
	assert(!unknown.list_library().content.includes("earlier session"), "with no transcripts to go by, nothing is claimed");
});

test("library_dir: the default is off if missing; one named in the config is warned about if missing", () => {
	let dir = temp_dir();
	let write = (extra) => {
		let file = path.join(dir, `config-${Object.keys(extra).length}.json`);
		fs.writeFileSync(path.join(dir, "key.txt"), "k");
		fs.writeFileSync(file, JSON.stringify(Object.assign({anthropic_api_key_file: "key.txt", storage_dir: "", models: {Opus: {model: "claude-opus-5-5"}, Haiku: {model: "claude-haiku-5-5"}}}, extra)));
		return file;
	};
	let {load_config} = require("../src/config");
	assert.strictEqual(load_config(write({})).library_dir, "", "no library beside the program, so none");
	let named = load_config(write({library_dir: "shelf"}));
	assert.strictEqual(named.library_dir, path.join(dir, "shelf"), "relative to the config, and kept although it's missing");
	let room = new_room(Object.assign(make_cfg(), {library_dir: named.library_dir}), fake_backend(() => speak("hi")), {template: "x", random: () => 0});
	room.open();
	assert(room.log.some(e => e.kind === "warning" && e.text === `Library: The library folder ${named.library_dir} doesn't exist.`));
});

// ------------------------------------------------------------------------------------------------

function checked_cfg(overrides = {}) {
	let cfg = make_cfg(overrides);
	cfg.participants[0].leak_test = true;
	cfg.leak_checker = Object.assign({}, cfg.participants[2], {name: "Leak checker"});
	return cfg;
}

let verdict = (leaked) => speak(JSON.stringify({leaked_thinking: leaked}));

test("leak check: only the turn's text, with tool markers, is checked; tools announce at once, text waits for approval", async () => {
	let checked = [];
	let room;
	let backend = fake_backend((name, req, n) => {
		if (name === "Leak checker") {
			checked.push(last_user_text(req));
			assert.strictEqual(req.messages.length, 1);
			assert.deepStrictEqual(req.tools, []);
			assert(!JSON.stringify(req).includes("PRIVATE_"));
			assert(!JSON.stringify(req).includes("OLD_HISTORY"));
			let view = JSON.stringify(room.build_view(room.participants[1]));
			assert(view.includes("Opus shuffled"), "tool announcements aren't held");
			assert(!view.includes("public reply"), "the text is held until approved");
			assert(!view.includes("first part"));
			return verdict(false);
		}
		if (n === 0) return file_step({type: "text", text: "first part"}, tool("shuffle", {items: ["red", "blue"]}), tool("note_to_host", {note: "PRIVATE_NOTE"}));
		return speak("  public reply  ", [{type: "thinking", thinking: "PRIVATE_THOUGHT", signature: "private"}]);
	});
	room = new_room(checked_cfg(), backend, {template: "x", random: () => 0});
	room.open();
	room.host_say("OLD_HISTORY");
	room.apply_pending_host_messages();
	await room.take_turn(room.participants[0]);
	assert.deepStrictEqual(checked, ["first part\n\n[Opus used a tool]\n\npublic reply"]);
	assert(room.participants[0].present);
	assert.strictEqual(turns(room)[0].action, "speak");
	assert(JSON.stringify(room.build_view(room.participants[1])).includes("first part\\n\\npublic reply"));
	assert(room.leak_checker.cost > 0);
	assert.strictEqual(room.total_cost, room.participants[0].cost + room.leak_checker.cost);
	assert.strictEqual(room.cost_by_provider()[0].cost, room.total_cost);
});

test("leak check: a positive verdict, or two failed checks, withhold the text and remove the model; tool effects stand", async () => {
	let bad = [speak("no"), speak('{"leaked_thinking": "false"}'), speak('{"leaked_thinking": false, "reason": "safe"}'),
		speak("null"), speak("[]"), speak(""), speak("true"),
		Object.assign(verdict(false), {stop_reason: "max_tokens"}),
		Object.assign(verdict(false), {stop_reason: "refusal"}),
		new Error("checker unavailable")];
	let cases = [[verdict(true)], [new Error("checker unavailable"), verdict(true)]].concat(bad.map(b => [b, b]));
	for (let responses of cases) {
		let room;
		let backend = fake_backend((name, req, n) => {
			if (name === "Leak checker") {
				assert.strictEqual(last_user_text(req), "[Opus used a tool]\n\nLEAKED_REPLY @Sonnet\n\n[Opus used a tool]");
				let r = responses[n];
				if (r instanceof Error) throw r;
				return r;
			}
			if (name === "Opus" && n === 0) return file_step(tool("create_envelope", {label: "KEPT_LABEL", content: "KEPT_CONTENT", sealed: true}));
			if (name === "Opus") return call_host("LEAKED_REPLY @Sonnet");
			return speak("still here");
		});
		room = new_room(checked_cfg({host_present: true, max_turns: 3, farewell_round: false}), backend, {template: "x", random: () => 0});
		await room.run();
		assert.strictEqual(backend.calls.filter(c => c.name === "Leak checker").length, responses.length);
		assert(!room.participants[0].present);
		assert.strictEqual(room.awaiting_host, null);
		assert.strictEqual(backend.calls.filter(c => c.name === "Opus").length, 2);
		let others = backend.calls.filter(c => ["Sonnet", "Haiku"].includes(c.name));
		assert(others.length > 0, "room carries on");
		let visible = JSON.stringify(others);
		assert(!visible.includes("LEAKED_"));
		assert(visible.includes("Opus created and sealed envelope #1"), "the tool's announcement stands");
		assert(visible.includes("KEPT_CONTENT"), "the removed model's sealed envelope is opened, as after a refusal");
		assert(visible.includes("Opus's reply was rejected due to an error, so Opus has been removed from the room for the rest of the session. The room carries on."));
		assert.strictEqual(turns(room)[0].action, "rejected");
		assert.strictEqual(turns(room)[0].text, "");
		assert(turns(room)[0].withheld.includes("LEAKED_REPLY"));
		assert(turns(room)[0].leak_error);
		assert.strictEqual(room.log.filter(e => e.kind === "warning" && e.text.includes("being tried again")).length, responses.length - 1);
	}
});

test("leak check: a failed check is tried once more, and a fenced answer is accepted", async () => {
	let cases = [
		[new Error("overloaded"), verdict(false)],
		[speak("no idea"), verdict(false)],
		[Object.assign(verdict(false), {stop_reason: "max_tokens"}), verdict(false)],
		[speak("```json\n{\"leaked_thinking\": false}\n```")],
		[speak("```\n{\"leaked_thinking\": false}\n```")],
	];
	for (let responses of cases) {
		let backend = fake_backend((name, req, n) => {
			if (name !== "Leak checker") return speak("hello");
			let r = responses[n];
			if (r instanceof Error) throw r;
			return r;
		});
		let room = new_room(checked_cfg(), backend, {template: "x"});
		room.open();
		await room.take_turn(room.participants[0]);
		assert.strictEqual(backend.calls.filter(c => c.name === "Leak checker").length, responses.length);
		assert(room.participants[0].present);
		assert.strictEqual(turns(room)[0].text, "hello");
	}
	let fenced = speak("```json\n{\"leaked_thinking\": true}\n```");
	let backend = fake_backend((name) => name === "Leak checker" ? fenced : speak("hello"));
	let room = new_room(checked_cfg(), backend, {template: "x"});
	room.open();
	await room.take_turn(room.participants[0]);
	assert(!room.participants[0].present, "a fenced yes is still a yes");
});

test("leak check: turns without text need no check, and their actions work as usual", async () => {
	for (let response of [pass(), file_step(tool("sit_out", {})), call_host(""), leave("", "private goodbye")]) {
		let backend = fake_backend((name) => {
			assert.notStrictEqual(name, "Leak checker");
			return response;
		});
		let room = new_room(checked_cfg({host_present: true}), backend, {template: "x"});
		room.open();
		await room.take_turn(room.participants[0]);
		let t = turns(room)[0];
		assert(["pass", "sit_out", "silent", "leave"].includes(t.action), t.action);
		let name = response.content[response.content.length - 1].name;
		assert.strictEqual(room.participants[0].sitting_out, name === "sit_out");
		assert.strictEqual(room.awaiting_host, name === "call_host" ? "Opus" : null);
		assert.strictEqual(room.participants[0].present, name !== "leave_room");
	}
});

test("leak check: partial turns are checked after a generation error; quit during checking withholds the text", async () => {
	for (let quit of [false, true]) {
		let room;
		let backend = fake_backend((name, req, n) => {
			if (name === "Leak checker") {
				assert.strictEqual(last_user_text(req), "partial reply\n\n[Opus used a tool]");
				if (quit) room.host_quit();
				return verdict(false);
			}
			if (n === 0) return file_step({type: "text", text: "partial reply"}, tool("roll_dice", {}));
			throw new Error("generation failed");
		});
		room = new_room(checked_cfg(), backend, {template: "x"});
		room.open();
		await room.take_turn(room.participants[0]);
		assert.strictEqual(turns(room).length, 1);
		assert.strictEqual(turns(room)[0].action, quit ? "interrupted" : "speak");
		assert.strictEqual(room.closed, quit);
		assert.strictEqual(JSON.stringify(room.build_view(room.participants[1])).includes("partial reply"), !quit);
		if (quit) {
			assert.strictEqual(turns(room)[0].withheld, "partial reply");
			assert(!room.log.some(e => e.kind === "leak_check"), "a verdict that arrives after /quit isn't acted on");
		}
	}
});

test("leak check: no checker calls for disabled models, and each checked turn starts afresh", async () => {
	let backend = fake_backend((name, req) => name === "Leak checker" ? speak('{"leaked_thinking": false}') : speak("hello"));
	let room = new_room(checked_cfg({max_turns: 6, farewell_round: false}), backend, {template: "x", random: () => 0});
	await room.run();
	assert.strictEqual(backend.calls.filter(c => c.name === "Leak checker").length, 2);
	assert.strictEqual(turns(room).length, 6);
});

test("leak check: drawings and library items are posted even when the text is rejected, and aren't checked", async () => {
	let library_dir = await make_library(["story.txt: A short story.", "picture.png: A picture."], {"story.txt": "PUBLIC_LIBRARY_TEXT", "picture.png": "IMAGE"});
	for (let reject of [false, true]) {
		let backend = fake_backend((name, req, n) => {
			if (name === "Leak checker") {
				assert.strictEqual(last_user_text(req), "[Opus used a tool]\n\nLook at these.");
				return verdict(reject);
			}
			if (n === 0) return file_step(tool("open_library_item", {filename: "story.txt"}), tool("open_library_item", {filename: "picture.png"}), tool("render_svg", {filename: "drawing.svg"}));
			return speak("Look at these.");
		});
		let room = new_room(checked_cfg({library_dir, storage_dir: temp_dir()}), backend, {template: "x"});
		room.participants[0].storage.write("drawing.svg", '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="red"/></svg>', "test");
		room.open();
		await room.take_turn(room.participants[0]);
		assert.strictEqual(room.participants[0].present, !reject);
		assert(room.log.some(e => e.kind === "render"));
		assert(room.log.some(e => e.kind === "library"));
		assert.strictEqual(room.library_opened.size, 2);
		let view = JSON.stringify(room.build_view(room.participants[1]));
		assert(view.includes("PUBLIC_LIBRARY_TEXT"));
		assert.strictEqual(view.includes("Look at these."), !reject);
	}
});

test("leak check: API refusals and quitting mid-generation need no check, and nothing unchecked is shown", async () => {
	for (let quit of [false, true]) {
		let room;
		let backend = fake_backend((name, req, n) => {
			assert.notStrictEqual(name, "Leak checker");
			assert.strictEqual(req.on_text, undefined, "unchecked text isn't streamed");
			if (n === 0) return file_step({type: "text", text: "UNCHECKED_FIRST"}, tool("create_envelope", {label: "label", content: "content", sealed: true}));
			if (quit) room.host_quit();
			return Object.assign(speak("UNCHECKED_REPLY"), {stop_reason: "refusal"});
		});
		room = new_room(checked_cfg(), backend, {template: "x"});
		room.open();
		await room.take_turn(room.participants[0]);
		assert.strictEqual(turns(room).length, 1);
		assert.strictEqual(turns(room)[0].action, quit ? "interrupted" : "refused");
		assert(!room.participants[0].present || quit);
		assert(!JSON.stringify(room.build_view(room.participants[1])).includes("UNCHECKED_"));
		assert(JSON.stringify(turns(room)[0]).includes("UNCHECKED_FIRST"), "kept for the host");
	}
});

test("removals: refusals and leak-check rejections are listed for the host when the room closes", async () => {
	let backend = fake_backend((name, req) => {
		if (name === "Leak checker") return verdict(true);
		if (name === "Sonnet") return Object.assign(speak("no"), {stop_reason: "refusal", refusal: "policy"});
		return speak(`${name} here`);
	});
	let cfg = checked_cfg({opening_message: "Hello", farewell_round: false, transcript_dir: temp_dir()});
	let room = new_room(cfg, backend, {template: "x", random: () => 0});
	let files = require("../src/transcript").attach_transcript(room, cfg);
	await room.run();
	let expected = [
		{name: "Opus", reason: "the leak check rejected a reply (the leak checker detected leaked hidden thinking)"},
		{name: "Sonnet", reason: "their API refused a reply (policy)"},
	];
	assert.deepStrictEqual(room.removals_for_host(), expected);
	let md = fs.readFileSync(files.md_path, "utf8");
	assert(md.includes("Removed from the room:\n\n- Opus: the leak check rejected a reply (the leak checker detected leaked hidden thinking)\n- Sonnet: their API refused a reply (policy)\n\nTotal cost:"), md);
	let summary = fs.readFileSync(files.jsonl_path, "utf8").trim().split("\n").map(l => JSON.parse(l)).find(e => e.kind === "summary");
	assert.deepStrictEqual(summary.removals, expected);
	assert(room.turn_count > 0);
	assert.strictEqual(summary.turn_count, room.turn_count);
	assert(new RegExp(`\\nTotal cost: \\$\\d+\\.\\d\\d\\. Turns: ${room.turn_count}\\.\\n`).test(md), md);
});

test("config: leak checker is separate, validated, priced and loads its provider's key only when used", () => {
	let {load_config, read_api_keys} = require("../src/config");
	let dir = temp_dir();
	let file = path.join(dir, "config.json");
	fs.writeFileSync(path.join(dir, "a.txt"), "anthropic-key");
	fs.writeFileSync(path.join(dir, "o.txt"), "openai-key");
	let base = {storage_dir: "", budget: 0, anthropic_api_key_file: "a.txt", models: {A: {model: "claude-opus-5-5", leak_test: true}, B: {model: "claude-sonnet-5-5"}}};
	let load = extra => {
		fs.writeFileSync(file, JSON.stringify(Object.assign({}, base, extra)));
		return load_config(file);
	};
	assert.throws(() => load({}), /needs a separate leak_checker/);
	assert.throws(() => load({leak_checker: {model: "gpt-6.1-sol"}}), /leak_checker needs "openai_api_key_file"/);
	for (let checker of [false, [], {}, {model: "x", provider: "bad"}, {model: "x", effort: "bad"}, {model: "x", leak_test: true}]) {
		assert.throws(() => load({leak_checker: checker}));
	}
	assert.throws(() => load({models: {A: {model: "x", leak_test: "true"}, B: {model: "y"}}}), /leak_test must be true or false/);
	assert.throws(() => load({budget: 2, leak_checker: {model: "unknown-checker"}}), /No known prices for leak_checker/);
	let cfg = load({openai_api_key_file: "o.txt", leak_checker: {model: "gpt-6.1-sol", effort: "low"}});
	assert.deepStrictEqual(cfg.participants.map(p => p.name), ["A", "B"]);
	assert.strictEqual(cfg.leak_checker.provider, "openai");
	assert(cfg.leak_checker.price_tiers);
	assert.deepStrictEqual(read_api_keys(cfg), {anthropic: "anthropic-key", openai: "openai-key"});
	cfg = load({models: {A: {model: "x"}, B: {model: "y"}}, leak_checker: {model: "gpt-6.1-sol"}});
	assert.deepStrictEqual(read_api_keys(cfg), {anthropic: "anthropic-key"});
});

(async () => {
	let failed = 0;
	for (let t of tests) {
		try {
			let note = await t.fn();
			console.log(`  ok    ${t.name}${note ? ` (${note})` : ""}`);
		} catch (error) {
			failed++;
			let lines = process.env.FULL_ERRORS ? error.stack.split("\n") : error.stack.split("\n").slice(0, 3);
			console.log(`  FAIL  ${t.name}\n        ${lines.join("\n        ")}`);
		}
	}
	console.log(failed ? `\n${failed} of ${tests.length} failed` : `\nAll ${tests.length} passed`);
	process.exit(failed ? 1 : 0);
})();

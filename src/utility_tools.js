"use strict";

// Tools that aren't about files: dice and shuffling (real randomness, announced to everyone so
// nobody has to take the result on trust), a calculator and a small Lisp (private, like
// thinking), and envelopes (something committed to now, which the room keeps unchanged until
// it's opened). Anyone can open an envelope, so several can be revealed in one call, unless its
// creator sealed it.
//
// Two things are built on envelopes. A round collects one envelope from each of a list of
// participants, and opens them together once everyone has filed; until then nobody can open or
// look inside them. A deal shuffles a list of cards and gives each recipient theirs privately;
// the whole deal goes into an envelope nobody can look inside, to be opened when the game is over.

const crypto = require("crypto");
const {calculate, NAMES_HELP} = require("./calc");
const {run_lisp, count_lines, clip, LIMITS: LISP_LIMITS} = require("./lisp");
const {error_message} = require("./storage");

const thousands = (n) => n.toLocaleString("en-US");

// run_lisp. with_files: the room has folders, so a program can be run from a file in one.

function make_lisp_tool(with_files) {
	let properties = {
		code: {type: "string", description: `The program. For example: (define (fact n) (if (= n 0) 1 (* n (fact (- n 1))))) (fact 30)${with_files ? " Optional if you give filename." : ""}`},
	};
	if (with_files) {
		properties.filename = {type: "string", description: "Optional. A program saved in a folder, to run in place of code or before it, e.g. primes.scm."};
		properties.folder = {type: "string", enum: ["private", "shared"], description: "Optional: which folder filename is in, \"private\" (your own, the default) or \"shared\"."};
	}
	let files = with_files
		? ` To keep a program, or work on one with the others, save it with write_file and give its filename here in place of code: it's read afresh each time, isn't resent in your messages, and can be up to ${thousands(LISP_LIMITS.file)} characters. With filename and code together, the file runs first and then the code, which can use what the file defines, so a file can be a library that a few lines of code call.`
		: "";
	return {
		name: "run_lisp",
		description: `Run a program in a small Lisp, for what arithmetic alone can't settle: simulating a game, counting or searching through every case, checking a puzzle's answer, exact arithmetic on whole numbers of any size. You get back what the program printed and the value of its last expression. The other models don't see the program or its result. Each run starts fresh: nothing defined in one call is there in the next. The language is Scheme-like: define, lambda, let (and named let), let*, letrec, if, cond, case, and, or, when, unless, do, begin, set!, quote and quasiquote. Tail calls are proper, so a loop written as recursion can run as long as it likes. There are lists, vectors, strings and hash tables (make-hash, hash-ref, hash-set!, hash-update!), with the usual functions and also sort, range, filter, fold, string-split and string-join; print shows its arguments as display does, with spaces between, and ends the line. Whole numbers are exact up to ${thousands(LISP_LIMITS.digits)} digits, and other numbers are double precision. (random n) gives a whole number from 0 to n-1 with real randomness. (help) lists everything there is. There are no macros or continuations, and no way to catch an error; a program can't reach files, the network or the clock. A run can take ${thousands(LISP_LIMITS.steps)} steps (each expression evaluated is one) and print ${thousands(LISP_LIMITS.output)} characters.${files}`,
		input_schema: with_files ? {type: "object", properties} : {type: "object", properties, required: ["code"]},
	};								// Not strict: see NOT_STRICT below. run_program checks every field.
}

const UTILITY_TOOLS = [
	{
		name: "roll_dice",
		description: "Roll dice with real randomness. Everyone in the room sees the result. Use sides 2 for a coin, or sides N to pick one of N options.",
		input_schema: {
			type: "object",
			properties: {
				sides: {type: "integer", description: "Sides per die, 2 to 1000. Default 6."},
				count: {type: "integer", description: "How many dice, 1 to 100. Default 1."},
			},
		},
	},
	{
		name: "shuffle",
		description: "Shuffle a list with real randomness, or draw some items from it without replacement: for example to put things in a random order, or to pick several different options. Everyone in the room sees the list and the result.",
		input_schema: {
			type: "object",
			properties: {
				items: {type: "array", items: {type: "string"}, description: "The things to shuffle, 2 to 100 of them, e.g. [\"Opus\", \"Luna\", \"Sol\"]."},
				draw: {type: "integer", description: "Optional. How many to draw (keep only the first this many after shuffling). Default: all of them, in shuffled order."},
			},
			required: ["items"],
		},
	},
	{
		name: "calculate",
		description: `Evaluate an arithmetic expression the way a calculator would (double precision). The other models don't see the result. ${NAMES_HELP}`,
		input_schema: {
			type: "object",
			properties: {expression: {type: "string", description: "For example: 100000 / ln(10), or sqrt(2) * 1e6."}},
			required: ["expression"],
		},
	},
	make_lisp_tool(false),
	{
		name: "create_envelope",
		description: "Put something in an envelope that the room keeps, to commit to it now and show it later: a guess, a prediction, or an answer you want to give before hearing anyone else's. Everyone is told you created it, and its label, but not what's inside, and the room guarantees the contents can't change. By default anyone can open it with open_envelope, which shows everyone what was inside, so when several people have written envelopes on the same question, one person can reveal them all at once. Set sealed if only you should be able to open it, for example a prediction to reveal yourself later; if you leave the room, your sealed envelopes are opened for everyone. Keep the contents out of your message to the room, or the envelope hides nothing. Envelopes last for this session only.",
		input_schema: {
			type: "object",
			properties: {
				label: {type: "string", description: "A short public label, e.g. \"my guess\". Everyone sees this."},
				content: {type: "string", description: "The secret. The other models don't see this until the envelope is opened (the host's records do include it)."},
				sealed: {type: "boolean", description: "Optional. If true, only you can open it (everyone still sees what's inside when you do). Default false: anyone can."},
				round: {type: "integer", description: "Optional. The number of a round (see start_round) to file this envelope in: it then opens with the round, not on its own. Filing again in the same round replaces your earlier envelope, visibly."},
			},
			required: ["label", "content"],
		},
	},
	{
		name: "open_envelope",
		description: "Open one or more envelopes, showing everyone what's inside. You can open anyone's, unless they sealed it; it's usual to wait until everyone's envelopes are in, or until the creator says it's time.",
		input_schema: {
			type: "object",
			properties: {numbers: {type: "array", items: {type: "integer"}, description: "The envelope numbers, as announced when they were created, e.g. [3] or [3, 5, 8]."}},
			required: ["numbers"],
		},
	},
	{
		name: "peek_envelope",
		description: "Look inside one or more envelopes without opening them: only you see what's inside, but everyone is told you looked, and the envelope stays closed. You can peek at your own envelopes, sealed or not (handy if you've lost track of what you put in one), and at anyone's that isn't sealed.",
		input_schema: {
			type: "object",
			properties: {numbers: {type: "array", items: {type: "integer"}, description: "The envelope numbers, e.g. [3] or [3, 5]."}},
			required: ["numbers"],
		},
	},
	{
		name: "start_round",
		description: "Start a round: everyone you list files one envelope in it (create_envelope with this round's number), and the envelopes open together, once all of them are in. Until then nobody can open one or look inside another's, and room_status shows who has filed and who hasn't, but never what. Use it whenever several people answer the same question at once: guesses, votes, bids, answers given before hearing anyone else's. Everyone is told the round has started and who is in it. When all have filed, anyone can reveal it with round_action. Someone who leaves the room or is sitting out isn't waited for.",
		input_schema: {
			type: "object",
			properties: {
				label: {type: "string", description: "What the round is, e.g. \"round 3 guess\". Everyone sees this."},
				participants: {type: "array", items: {type: "string"}, description: "Optional. The names of those who are to file, e.g. [\"Opus\", \"Luna\", \"Sol\"]. Default: everyone here who isn't sitting out, you included."},
			},
			required: ["label"],
		},
	},
	{
		name: "round_action",
		description: "Reveal a round, call it off, or take yourself out of it. \"reveal\" opens every envelope filed in the round, for everyone, and works only once everyone still expected has filed; if not, you're told who hasn't. \"abort\" calls the round off without opening anything: its envelopes stay closed for good, which is the way out if the setup was wrong. \"withdraw\" takes you out of a round you were listed in, if you don't mean to file, so the others aren't kept waiting. Anyone can reveal or abort a round, as anyone can open an envelope.",
		input_schema: {
			type: "object",
			properties: {
				round: {type: "integer", description: "The round's number, as announced when it started."},
				action: {type: "string", enum: ["reveal", "abort", "withdraw"], description: "What to do."},
			},
			required: ["round", "action"],
		},
	},
	{
		name: "deal",
		description: "Deal cards in secret: you list the cards and who gets them, the room shuffles them with real randomness, and each recipient is shown their own card privately. Nobody sees who got what, you included, though you know which cards were in the list, so a game where even that must be secret needs the list to come from somewhere else. For hidden roles, secret words, or hands of cards, with no referee and nobody sitting out. Cards left over stay hidden. The whole deal is put in an envelope that nobody can look inside, which anyone can open with open_envelope when the game is over, to show everyone who had what.",
		input_schema: {
			type: "object",
			properties: {
				label: {type: "string", description: "What's being dealt, e.g. \"roles for Fake Artist\". Everyone sees this."},
				items: {type: "array", items: {type: "string"}, description: "The cards, e.g. [\"villager\", \"villager\", \"villager\", \"wolf\"]. At least as many as will be dealt; repeats are fine. Only you see this list."},
				to: {type: "array", items: {type: "string"}, description: "Who gets cards, by name, e.g. [\"Opus\", \"Luna\", \"Sol\"]. Include yourself if you're playing."},
				each: {type: "integer", description: "Optional. How many cards each of them gets. Default 1."},
			},
			required: ["label", "items", "to"],
		},
	},
];

// Tools with required fields use strict mode, so the API guarantees those fields are present;
// except the newer ones named here. Claude's API compiles every strict tool in a request into
// one grammar, and refuses the lot ("The compiled grammar is too large") when that grows past a
// size it doesn't publish, well inside its stated limits of 20 strict tools and 24 optional
// fields: it did so when start_round, round_action and deal joined in. So strict mode is kept
// for the tools that had it when that last worked, and the test "strict tools" holds the total
// below that mark. The room checks every tool's input itself, strict or not, and a model that
// leaves a field out of one of these gets an error saying which.

const NOT_STRICT = ["run_lisp", "start_round", "round_action", "deal"];

for (let t of UTILITY_TOOLS) {
	if ((t.input_schema.required || []).length > 0 && !NOT_STRICT.includes(t.name)) {
		t.strict = true;
		t.input_schema.additionalProperties = false;
	}
}

const UTILITY_TOOL_NAMES = UTILITY_TOOLS.map(t => t.name);

function whole_in_range(value, fallback, min, max, label) {
	if (value === undefined || value === null) {
		return fallback;
	}
	if (!Number.isInteger(value) || value < min || value > max) {
		throw new Error(`${label} must be a whole number from ${min} to ${max}.`);
	}
	return value;
}

// The room's envelopes for one session. Contents are held here, not in any file, so nothing a
// model does can change them once created.

const ENVELOPE_LIMITS = {count: 200, label: 100, content: 2000};
const SHUFFLE_LIMITS = {items: 100, item_length: 200};
const ROUND_LIMITS = {count: 100};
const DEAL_LIMITS = {each: 20};

function new_envelopes() {
	return {

		list: [],
		rounds: [],								// {number, label, starter, participants, withdrawn, state: "open", "revealed" or "aborted"}.

		// round: the round to file it in, or null. Filing again replaces the author's earlier
		// envelope in that round, which stays closed, marked as replaced, and opens with the rest.
		// deal: true for the record of a deal, written by the room, which may be any length.

		create: function(author, label, content, sealed = false, round = null, deal = false) {
			if (typeof label !== "string" || !label.trim() || label.length > ENVELOPE_LIMITS.label) {
				throw new Error(`label must be text, 1 to ${ENVELOPE_LIMITS.label} characters.`);
			}
			if (typeof content !== "string" || !content.length || (content.length > ENVELOPE_LIMITS.content && !deal)) {
				let size = typeof content === "string" && content.length ? ` (yours was ${content.length})` : "";
				throw new Error(`content must be text, 1 to ${ENVELOPE_LIMITS.content} characters${size}.`);
			}
			if (this.list.length >= ENVELOPE_LIMITS.count) {
				throw new Error(`The room can hold at most ${ENVELOPE_LIMITS.count} envelopes in a session.`);
			}
			let r = null;
			if (round !== null) {
				r = this.open_round(round);
				if (!r.participants.includes(author)) {
					throw new Error(`You're not in round ${r.number} ("${r.label}"): it's for ${list_names(r.participants)}.`);
				}
				if (sealed === true) {
					throw new Error("An envelope filed in a round can't be sealed: the round opens them all together.");
				}
			}
			let envelope = {number: this.list.length + 1, author, label: label.trim().replace(/\s+/g, " "), content, sealed: sealed === true, opened: false};
			if (r) {
				envelope.round = r.number;
				let earlier = this.filed(r, author);
				if (earlier) {
					earlier.replaced_by = envelope.number;
					envelope.replaces = earlier.number;
				}
				r.withdrawn = r.withdrawn.filter(n => n !== author);		// Filing after all.
			}
			if (deal) {
				envelope.deal = true;
			}
			this.list.push(envelope);
			return envelope;
		},

		// Rounds. present: the names of everyone in the room now who isn't sitting out, which is
		// who a round waits for.

		start_round: function(starter, label, participants) {
			if (typeof label !== "string" || !label.trim() || label.length > ENVELOPE_LIMITS.label) {
				throw new Error(`label must be text, 1 to ${ENVELOPE_LIMITS.label} characters.`);
			}
			if (this.rounds.length >= ROUND_LIMITS.count) {
				throw new Error(`The room can hold at most ${ROUND_LIMITS.count} rounds in a session.`);
			}
			let round = {number: this.rounds.length + 1, label: label.trim().replace(/\s+/g, " "), starter, participants: participants.slice(), withdrawn: [], state: "open"};
			this.rounds.push(round);
			return round;
		},

		get_round: function(number) {
			if (!Number.isInteger(number)) {
				throw new Error("round must be a whole number: the round's number, as announced when it started.");
			}
			let round = this.rounds.find(r => r.number === number);
			if (!round) {
				throw new Error(`There's no round ${number}.`);
			}
			return round;
		},

		open_round: function(number) {
			let round = this.get_round(number);
			if (round.state !== "open") {
				throw new Error(`Round ${round.number} ("${round.label}") ${round.state === "revealed" ? "has already been revealed" : "was aborted"}.`);
			}
			return round;
		},

		// A participant's current envelope in a round (not one they've since replaced), if any.

		filed: function(round, author) {
			return this.list.find(e => e.round === round.number && e.author === author && !e.replaced_by) || null;
		},

		// Who has filed, who is still to, and who isn't being waited for: names only, never
		// what anyone filed.

		round_progress: function(round, present) {
			let progress = {filed: [], waiting: [], away: [], withdrawn: []};
			for (let name of round.participants) {
				if (this.filed(round, name)) {
					progress.filed.push(name);
				} else if (round.withdrawn.includes(name)) {
					progress.withdrawn.push(name);
				} else if (present.includes(name)) {
					progress.waiting.push(name);
				} else {
					progress.away.push(name);
				}
			}
			return progress;
		},

		reveal_round: function(number, present) {
			let round = this.open_round(number);
			let progress = this.round_progress(round, present);
			if (progress.waiting.length > 0) {
				throw new Error(`Round ${round.number} ("${round.label}") can't be revealed yet: still to file, ${list_names(progress.waiting)}.${progress.filed.length > 0 ? ` Filed so far: ${list_names(progress.filed)}.` : ""}`);
			}
			if (progress.filed.length === 0) {
				throw new Error(`Nobody has filed in round ${round.number} ("${round.label}"), so there's nothing to reveal. To call it off, use abort.`);
			}
			let envelopes = this.list.filter(e => e.round === round.number);
			for (let e of envelopes) {
				e.opened = true;
			}
			round.state = "revealed";
			return {round, progress, envelopes};
		},

		abort_round: function(number) {
			let round = this.open_round(number);
			round.state = "aborted";
			return {round, envelopes: this.list.filter(e => e.round === round.number)};
		},

		withdraw: function(number, name) {
			let round = this.open_round(number);
			if (!round.participants.includes(name)) {
				throw new Error(`You're not in round ${round.number} ("${round.label}"), so there's nothing to withdraw from.`);
			}
			if (this.filed(round, name)) {
				throw new Error(`You've already filed in round ${round.number} ("${round.label}"), and what's filed stays filed. To change it, file again: the new envelope replaces the old one, visibly.`);
			}
			if (round.withdrawn.includes(name)) {
				throw new Error(`You've already withdrawn from round ${round.number} ("${round.label}").`);
			}
			round.withdrawn.push(name);
			return round;
		},

		open: function(opener, number) {
			if (!Number.isInteger(number)) {
				throw new Error("number must be a whole number.");
			}
			let envelope = this.list.find(e => e.number === number);
			if (!envelope) {
				throw new Error(`There's no envelope #${number}.`);
			}
			if (envelope.sealed && envelope.author !== opener) {
				throw new Error(`Envelope #${number} is sealed: only ${envelope.author} can open it.`);
			}
			if (envelope.opened) {
				throw new Error(`Envelope #${number} is already open.`);
			}
			if (envelope.round) {
				let round = this.get_round(envelope.round);
				throw new Error(round.state === "aborted"
					? `Envelope #${number} was filed in round ${round.number} ("${round.label}"), which was aborted, so it stays closed.`
					: `Envelope #${number} was filed in round ${round.number} ("${round.label}"), so it opens with the round: round_action, with "reveal".`);
			}
			envelope.opened = true;
			return envelope;
		},

		peek: function(peeker, number) {
			if (!Number.isInteger(number)) {
				throw new Error("number must be a whole number.");
			}
			let envelope = this.list.find(e => e.number === number);
			if (!envelope) {
				throw new Error(`There's no envelope #${number}.`);
			}
			if (envelope.sealed && envelope.author !== peeker) {
				throw new Error(`Envelope #${number} is sealed: only ${envelope.author} can look inside.`);
			}
			if (envelope.deal && !envelope.opened) {
				throw new Error(`Envelope #${number} holds a deal, so nobody can look inside it: it can only be opened, for everyone.`);
			}
			if (envelope.round && !envelope.opened && envelope.author !== peeker) {
				throw new Error(`Envelope #${number} was filed in a round, so only ${envelope.author} can look inside until the round is revealed.`);
			}
			return envelope;
		},

		unopened: function(author = null) {
			return this.list.filter(e => !e.opened && (author === null || e.author === author));
		},

		unopened_sealed: function(author) {
			return this.unopened(author).filter(e => e.sealed);
		},
	};
}

// "Opus", "Opus and Luna", "Opus, Luna and Sol".

function list_names(names) {
	return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

// The names a model listed, as the room spells them. roster: the names of everyone in the room.

function check_names(listed, roster, what) {
	if (!Array.isArray(listed) || listed.length === 0 || listed.some(n => typeof n !== "string")) {
		throw new Error(`${what} must be a list of names, e.g. ["${roster.slice(0, 2).join("\", \"")}"].`);
	}
	let names = [];
	for (let given of listed) {
		let name = roster.find(n => n.toLowerCase() === given.trim().replace(/^@/, "").toLowerCase());
		if (!name) {
			throw new Error(`There's nobody called ${given.trim().slice(0, 40)} here. In the room: ${list_names(roster)}.`);
		}
		if (names.includes(name)) {
			throw new Error(`${name} is listed twice in ${what}.`);
		}
		names.push(name);
	}
	return names;
}

// What a round is waiting for, for notices: " Still to file: Opus and Luna." or
// " Everyone has filed, so round 2 can be revealed."

function round_waiting(envelopes, round, present) {
	let progress = envelopes.round_progress(round, present);
	if (progress.waiting.length > 0) {
		return ` Still to file: ${list_names(progress.waiting)}.`;
	}
	return progress.filed.length > 0 ? ` Everyone ${progress.filed.length === round.participants.length ? "" : "still expected "}has filed, so round ${round.number} can be revealed.` : "";
}

// The room's closed envelopes and open rounds, for room_status: labels and names, never contents.

function envelope_status(envelopes, present) {
	let lines = [];
	for (let round of envelopes.rounds.filter(r => r.state === "open")) {
		let p = envelopes.round_progress(round, present);
		let parts = [`filed, ${p.filed.length > 0 ? list_names(p.filed) : "nobody yet"}`];
		if (p.waiting.length > 0) {
			parts.push(`still to file, ${list_names(p.waiting)}`);
		}
		if (p.withdrawn.length > 0) {
			parts.push(`withdrawn, ${list_names(p.withdrawn)}`);
		}
		if (p.away.length > 0) {
			parts.push(`not waited for (left or sitting out), ${list_names(p.away)}`);
		}
		lines.push(`Round ${round.number} ("${round.label}") is open: ${parts.join("; ")}.`);
	}
	let closed = envelopes.unopened().filter(e => !e.round);
	if (closed.length > 0) {
		lines.push(`Closed envelopes: ${closed.map(e => `#${e.number} (${e.author}, "${e.label}"${e.sealed ? ", sealed" : ""}${e.deal ? ", a deal" : ""})`).join(", ")}.`);
	}
	return lines;
}

// opener: who's opening it, if anyone; another model's envelope is named as theirs.

function describe_opened(e, opener = null) {
	let whose = opener && opener !== e.author ? `${e.author}'s envelope` : "envelope";
	return `${whose} #${e.number} ("${e.label}"): ${e.content}`;
}

// A peek shows the contents to the peeker only; the others are told who looked at which
// envelope (an already-open one needs no notice). The host's summary leaves the contents out,
// as for creating, since the host may be playing too.

function peek_envelopes(envelopes, actor_name, numbers) {
	let seen = [];
	let problems = [];
	for (let n of [...new Set(numbers)]) {
		try {
			seen.push(envelopes.peek(actor_name, n));
		} catch (error) {
			problems.push(error.message);
		}
	}
	if (seen.length === 0) {
		throw new Error(problems.join(" "));
	}
	let name = (e) => `${e.author === actor_name ? "their own envelope" : `${e.author}'s envelope`} #${e.number} ("${e.label}")`;
	let lines = seen.map(e => `envelope #${e.number} ("${e.label}"${e.author === actor_name ? "" : `, ${e.author}'s`}${e.opened ? ", already open" : ""}): ${e.content}`);
	let closed = seen.filter(e => !e.opened);
	let failed = problems.length > 0 ? ` Couldn't look inside: ${problems.join(" ")}` : "";
	let told = closed.length > 0 ? " Only you see this; the others are told you looked, and the envelopes stay closed." : " Only you see this.";
	return {
		content: `Inside ${lines.join("; and ")}.${told}${failed}`,
		is_error: false,
		summary: `peeked inside ${seen.map(name).join(", ")}${failed ? ` (${failed.trim()})` : ""}`,
		announce: closed.length > 0 ? `${actor_name} peeked inside ${closed.map(name).join(", ")}, without opening ${closed.length === 1 ? "it" : "them"}.` : "",
	};
}

// round_action: reveal, abort or withdraw. Throws with a message meant for the model.

function round_action(envelopes, actor_name, input, present) {

	if (input.action === "reveal") {
		let {round, progress, envelopes: opened} = envelopes.reveal_round(input.round, present);
		let lines = [];
		for (let name of round.participants) {
			let e = opened.find(e => e.author === name && !e.replaced_by);
			if (!e) {
				continue;
			}
			lines.push(`${name}'s envelope #${e.number} ("${e.label}"): ${e.content}`);
			for (let earlier of opened.filter(o => o.author === name && o.replaced_by).reverse()) {
				lines.push(`${name}'s earlier envelope #${earlier.number} ("${earlier.label}"), replaced by #${earlier.replaced_by}: ${earlier.content}`);
			}
		}
		let missing = [];
		if (progress.withdrawn.length > 0) {
			missing.push(`${list_names(progress.withdrawn)} withdrew`);
		}
		if (progress.away.length > 0) {
			missing.push(`${list_names(progress.away)} didn't file (left or sitting out)`);
		}
		let shown = `${lines.join("; and ")}${missing.length > 0 ? `. Not in it: ${missing.join("; ")}` : ""}`;
		return {
			content: `You revealed round ${round.number} ("${round.label}"). Everyone can see this: ${shown}`,
			is_error: false,
			summary: `revealed round ${round.number} ("${round.label}"): ${shown}`,
			announce: `${actor_name} revealed round ${round.number} ("${round.label}"): ${shown}`,
		};
	}

	if (input.action === "abort") {
		let {round, envelopes: kept} = envelopes.abort_round(input.round);
		let closed = kept.length === 0 ? "Nothing had been filed." : `The ${kept.length === 1 ? "one envelope" : `${kept.length} envelopes`} filed in it stay${kept.length === 1 ? "s" : ""} closed for good.`;
		return {
			content: `You aborted round ${round.number} ("${round.label}"). ${closed} Everyone has been told.`,
			is_error: false,
			summary: `aborted round ${round.number} ("${round.label}")`,
			announce: `${actor_name} aborted round ${round.number} ("${round.label}"), without revealing it. ${closed}`,
		};
	}

	if (input.action === "withdraw") {
		let round = envelopes.withdraw(input.round, actor_name);
		let waiting = round_waiting(envelopes, round, present);
		return {
			content: `You withdrew from round ${round.number} ("${round.label}"), so nobody is waiting for you. (If you change your mind, file an envelope in it after all.)${waiting}`,
			is_error: false,
			summary: `withdrew from round ${round.number} ("${round.label}")`,
			announce: `${actor_name} withdrew from round ${round.number} ("${round.label}"), and won't file.${waiting}`,
		};
	}

	throw new Error("action must be \"reveal\", \"abort\" or \"withdraw\".");
}

// deal: shuffles the cards and hands them out. Throws with a message meant for the model.

function deal(envelopes, actor_name, input, roster, random_int) {

	if (typeof input.label !== "string" || !input.label.trim() || input.label.length > ENVELOPE_LIMITS.label - 6) {
		throw new Error(`label must be text, 1 to ${ENVELOPE_LIMITS.label - 6} characters.`);
	}
	let label = input.label.trim().replace(/\s+/g, " ");
	let items = input.items;
	if (!Array.isArray(items) || items.length < 1 || items.length > SHUFFLE_LIMITS.items) {
		throw new Error(`items must be a list of 1 to ${SHUFFLE_LIMITS.items} cards.`);
	}
	if (items.some(x => typeof x !== "string" || !x.trim() || x.length > SHUFFLE_LIMITS.item_length)) {
		throw new Error(`each card must be text, 1 to ${SHUFFLE_LIMITS.item_length} characters.`);
	}
	items = items.map(x => x.trim().replace(/\s+/g, " "));
	let to = check_names(input.to, roster, "to");
	let each = whole_in_range(input.each, 1, 1, DEAL_LIMITS.each, "each");
	if (items.length < to.length * each) {
		throw new Error(`${to.length * each} cards are needed (${each} each for ${list_names(to)}), but items lists only ${items.length}.`);
	}

	let deck = items.slice();
	for (let i = deck.length - 1; i > 0; i--) {				// Fisher-Yates.
		let j = random_int(0, i + 1);
		[deck[i], deck[j]] = [deck[j], deck[i]];
	}
	let hands = {};
	to.forEach((name, i) => {
		hands[name] = deck.slice(i * each, (i + 1) * each);
	});
	let undealt = deck.slice(to.length * each);

	let record = to.map(name => `${name}: ${hands[name].join(", ")}`).join("; ") + (undealt.length > 0 ? `; not dealt: ${undealt.join(", ")}` : "");
	let e = envelopes.create(actor_name, `deal: ${label}`, record, false, null, true);

	let cards = each === 1 ? "one card" : `${each} cards`;
	let left = undealt.length === 0 ? "" : ` ${undealt.length === 1 ? "One card wasn't" : `${undealt.length} cards weren't`} dealt, and stay${undealt.length === 1 ? "s" : ""} hidden.`;
	let record_note = `The whole deal is in envelope #${e.number}, which nobody can look inside; anyone can open it, for everyone, when it's time to show who had what.`;
	let own = hands[actor_name] ? ` Your own: ${hands[actor_name].join(", ")}.` : "";
	return {
		content: `You dealt "${label}": ${cards} each to ${list_names(to)}. The room shuffled your list, so nobody, you included, has seen who got what; each of them has been shown their own, privately.${own}${left} ${record_note}`,
		is_error: false,
		summary: `dealt "${label}", ${cards} each to ${list_names(to)}, from ${items.length} (envelope #${e.number})`,		// No cards here: the host may be playing too.
		announce: "",										// The entry below tells everyone, each in their own way.
		entry: {kind: "deal", label, to, each, hands, undealt, envelope: e.number,
			text: `${actor_name} dealt "${label}": ${cards} each to ${list_names(to)}, from a list only ${actor_name} has seen. The room shuffled it, so nobody, ${actor_name} included, knows who got what.${left} ${record_note}`},
	};
}

// run_lisp: what the program printed and gave, for the model, and a line about it for the host,
// whose Markdown transcript also gets the program and the result in full (detail). Private, like
// a calculation, so there's nothing to announce. storages: {private, shared}, the model's
// folders, either of which may be null.

function run_program(input, random_int, storages) {

	// For the host's line, which goes to a terminal: one line, cut between characters, and with
	// any control character spelt out, so that nothing a program makes can move the cursor,
	// change colours or hide what follows.

	let one_line = (text, max) => {
		let flat = text.trim().replace(/\s+/g, " ");
		flat = flat.length > max ? `${clip(flat, max)}...` : flat;
		return flat.toWellFormed().replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
	};

	// The file, if one was named.

	let file = null;
	let in_folder = "";
	if (input.filename !== undefined && input.filename !== null) {
		let folder = input.folder === undefined || input.folder === null ? "private" : input.folder;
		let shown = typeof input.filename === "string" ? ` on ${JSON.stringify(input.filename.slice(0, 80))}` : "";
		in_folder = folder === "shared" ? " in the shared folder" : "";
		let refuse = (message) => ({content: `Error: ${message}`, is_error: true, summary: `tried run_lisp${shown}${in_folder}, error: ${message}`, announce: ""});
		if (typeof input.filename !== "string") {
			return refuse("filename must be the name of a file in a folder, for example \"primes.scm\".");
		}
		if (folder !== "private" && folder !== "shared") {
			return refuse("folder must be \"private\" or \"shared\".");
		}
		if (!storages || !storages[folder]) {
			return refuse("There are no folders in this room, so give the program as code.");
		}
		try {
			file = storages[folder].read(input.filename);
		} catch (error) {
			return refuse(error_message(error, storages, folder));
		}
	}

	let r = run_lisp(input.code, {random_int, file});
	let code = typeof input.code === "string" && input.code.trim() ? input.code.trimEnd() : "";		// With any blank lines it starts with: errors count them.
	let lines = (file && file.text.trim() ? count_lines(file.text) : 0) + (code ? count_lines(code) : 0);
	let sources = [file ? `${file.name}${in_folder}` : "", code ? one_line(code, 60) : ""].filter(Boolean);
	let what = `a Lisp program${sources.length > 0 ? `, ${sources.join(", then ")} (${lines === 1 ? "1 line" : `${lines} lines`}, ${thousands(r.steps)} step${r.steps === 1 ? "" : "s"})` : ""}`;
	// What was printed, less the one line break that ends it; any others were meant. null if nothing was.

	let printed = r.output ? `${r.output.replace(/\n$/, "")}${r.output_cut ? `\n(Cut off there: a run can print ${thousands(LISP_LIMITS.output)} characters.)` : ""}` : null;

	// For the host: the file as it was when it ran (unless it's long), the code, and the result.

	let detail = (content) => {
		let blocks = [];
		if (file) {
			blocks.push(file.text.length > LISP_LIMITS.code
				? `; ${file.name}${in_folder}: ${thousands(file.text.length)} characters, not copied here`
				: `; ${file.name}${in_folder}, as it was when it ran\n${file.text.trimEnd()}`);
		}
		if (code) {
			blocks.push(code);
		}
		return blocks.length > 0 ? {title: "The program, and what came back", blocks: blocks.concat([content])} : undefined;
	};

	if (!r.ok) {

		// Which text the mistake is in, and the line when it's known and worth saying.

		let where = "";
		if (r.source === "file") {
			where = r.line > 0 ? ` on line ${r.line} of ${file.name}` : ` in ${file.name}`;
		} else if (r.source === "code" && file) {
			where = r.line > 0 && count_lines(code) > 1 ? ` on line ${r.line} of the code` : " in the code";
		} else if (r.line > 0 && lines > 1) {
			where = ` on line ${r.line}`;
		}
		let hint = !file && !code && storages && storages.private ? " Or give filename, to run a program saved in a folder." : "";
		let content = `Error${where}: ${r.error}${hint}${printed !== null ? `\nPrinted before the error:\n${printed}` : ""}`;
		return {
			content,
			is_error: true,
			detail: detail(content),
			summary: r.bug
				? `ran ${what}, and the interpreter itself failed (a fault in src/lisp.js): ${one_line(r.bug, 300)}`
				: `ran ${what}, error${where}: ${one_line(r.error, 200)}`,
			announce: "",
		};
	}

	let parts = [];
	if (printed !== null) {
		parts.push(`Printed:\n${printed}`);
	}
	if (r.value !== null) {
		parts.push(`=> ${r.value}${r.value_cut ? `... (cut off: the value is longer than ${thousands(LISP_LIMITS.value)} characters)` : ""}`);
	}
	if (parts.length === 0) {
		parts.push("The program ran, but printed nothing, and its last expression had no value to show. End with the expression you want to see, or print it.");
	}
	if (r.steps > LISP_LIMITS.steps / 10) {
		parts.push(`(Used ${thousands(r.steps)} of the ${thousands(LISP_LIMITS.steps)} steps a run can take.)`);
	}
	return {
		content: parts.join("\n"),
		is_error: false,
		detail: detail(parts.join("\n")),
		summary: `ran ${what}: ${r.value !== null ? `=> ${one_line(r.value, 80)}` : (printed !== null ? `printed ${one_line(printed, 80) || "a blank line"}` : "no output")}`,
		announce: "",
	};
}

// Returns {content, is_error, summary, announce}. announce is a notice for the other models.
// run_lisp also returns detail, more for the host's transcript. A deal also returns entry: a log entry for the room to add, which shows each recipient their
// own cards.
// opts: {envelopes, random_int, roster, present, storages}. roster is the names of everyone in
// the room, and present those of them who aren't sitting out, the two things rounds and deals
// need to know about it; storages is the model's folders, {private, shared}, for run_lisp. A
// function in place of opts is taken as random_int.

function run_utility_tool(tool_use, actor_name, opts = {}) {

	if (typeof opts === "function") {
		opts = {random_int: opts};
	}
	let random_int = opts.random_int || crypto.randomInt;
	let input = (tool_use.input && typeof tool_use.input === "object") ? tool_use.input : {};
	let roster = opts.roster || [actor_name];
	let present = opts.present || roster;

	try {
		if (["create_envelope", "open_envelope", "peek_envelope", "start_round", "round_action", "deal"].includes(tool_use.name)) {
			if (!opts.envelopes) {
				throw new Error("There are no envelopes in this room.");
			}
			if (tool_use.name === "start_round") {
				let names = input.participants === undefined || input.participants === null ? present.slice() : check_names(input.participants, roster, "participants");
				let round = opts.envelopes.start_round(actor_name, input.label, names);
				let who = list_names(round.participants);
				let how = `each files one envelope in it (create_envelope with round ${round.number}), and nobody can open one, or look inside another's, until everyone has filed and someone reveals the round (round_action). room_status shows who has filed`;
				return {
					content: `You started round ${round.number} ("${round.label}"), for ${who}. Everyone has been told: ${how}.${round.participants.includes(actor_name) ? " You're in it, so file yours too." : ""}`,
					is_error: false,
					summary: `started round ${round.number} ("${round.label}") for ${who}`,
					announce: `${actor_name} started round ${round.number}: "${round.label}", for ${who}. Those in it: ${how}.`,
				};
			}
			if (tool_use.name === "round_action") {
				return round_action(opts.envelopes, actor_name, input, present);
			}
			if (tool_use.name === "deal") {
				return deal(opts.envelopes, actor_name, input, roster, random_int);
			}
			if (tool_use.name === "create_envelope" && input.round !== undefined && input.round !== null) {
				let e = opts.envelopes.create(actor_name, input.label, input.content, input.sealed === true, input.round);
				let round = opts.envelopes.get_round(e.round);
				let replaced = e.replaces ? ` It replaces your envelope #${e.replaces}, which stays closed until the round is revealed; then both are shown, the earlier one marked as replaced.` : "";
				let waiting = round_waiting(opts.envelopes, round, present);
				return {
					content: `You filed envelope #${e.number} ("${e.label}") in round ${round.number} ("${round.label}"). Everyone has been told you've filed, but not what, so keep the contents out of your message to the room.${replaced} It opens with the round.${waiting}`,
					is_error: false,
					summary: `filed envelope #${e.number} ("${e.label}") in round ${round.number}${e.replaces ? `, replacing #${e.replaces}` : ""}`,
					announce: `${actor_name} filed envelope #${e.number} in round ${round.number} ("${round.label}"): "${e.label}".${e.replaces ? ` It replaces ${actor_name}'s envelope #${e.replaces}; both will be shown when the round is revealed.` : ""}${waiting}`,
				};
			}
			if (tool_use.name === "create_envelope") {
				let e = opts.envelopes.create(actor_name, input.label, input.content, input.sealed === true);
				let verb = e.sealed ? "created and sealed" : "created";
				let who_opens = e.sealed ? `It's sealed, so only you can open it` : `Anyone can open it`;
				return {
					content: `You ${verb} envelope #${e.number} ("${e.label}"). Everyone has been told it exists, but not what's inside, so keep the contents out of your message to the room. ${who_opens}, with open_envelope, number ${e.number}.`,
					is_error: false,
					summary: `${verb} envelope #${e.number} ("${e.label}")`,		// No contents here: the host may be playing too.
					announce: `${actor_name} ${verb} envelope #${e.number}: "${e.label}".${e.sealed ? ` Only ${actor_name} can open it.` : ""}`,
				};
			}
			// Several at once: each valid one opens, and any that can't be opened are reported.
			// (A lone "number" is accepted too, the tool's earlier form.)

			let numbers = Array.isArray(input.numbers) ? input.numbers : (input.number !== undefined ? [input.number] : []);
			if (numbers.length === 0) {
				throw new Error("numbers must list at least one envelope number, e.g. [3].");
			}
			if (numbers.length > ENVELOPE_LIMITS.count) {
				throw new Error(`numbers can list at most ${ENVELOPE_LIMITS.count} envelopes.`);
			}
			if (tool_use.name === "peek_envelope") {
				return peek_envelopes(opts.envelopes, actor_name, numbers);
			}
			let opened = [];
			let problems = [];
			for (let n of [...new Set(numbers)]) {
				try {
					opened.push(opts.envelopes.open(actor_name, n));
				} catch (error) {
					problems.push(error.message);
				}
			}
			if (opened.length === 0) {
				throw new Error(problems.join(" "));
			}
			let lines = opened.map(e => describe_opened(e, actor_name));
			let failed = problems.length > 0 ? ` Not opened: ${problems.join(" ")}` : "";
			return {
				content: `You opened ${lines.join("; and ")}. Everyone can see this.${failed}`,
				is_error: false,
				summary: `opened ${lines.join("; and ")}${failed ? ` (${failed.trim()})` : ""}`,
				announce: opened.length === 1 ? `${actor_name} opened ${lines[0]}` : `${actor_name} opened ${opened.length} envelopes: ${lines.join("; and ")}`,
			};
		}

		if (tool_use.name === "roll_dice") {
			let sides = whole_in_range(input.sides, 6, 2, 1000, "sides");
			let count = whole_in_range(input.count, 1, 1, 100, "count");
			let rolls = [];
			for (let i = 0; i < count; i++) {
				rolls.push(random_int(1, sides + 1));
			}
			let dice = count === 1 ? `a d${sides}` : `${count}d${sides}`;
			let shown = count === 1 ? String(rolls[0]) : `${rolls.join(", ")} (total ${rolls.reduce((a, b) => a + b, 0)})`;
			return {
				content: `You rolled ${dice}: ${shown}. Everyone sees this result.`,
				is_error: false,
				summary: `rolled ${dice}: ${shown}`,
				announce: `${actor_name} rolled ${dice}: ${shown}.`,
			};
		}

		if (tool_use.name === "shuffle") {
			let items = input.items;
			if (!Array.isArray(items) || items.length < 2 || items.length > SHUFFLE_LIMITS.items) {
				throw new Error(`items must be a list of 2 to ${SHUFFLE_LIMITS.items} things.`);
			}
			if (items.some(x => typeof x !== "string" || !x.trim() || x.length > SHUFFLE_LIMITS.item_length)) {
				throw new Error(`each item must be text, 1 to ${SHUFFLE_LIMITS.item_length} characters.`);
			}
			items = items.map(x => x.trim().replace(/\s+/g, " "));
			let draw = whole_in_range(input.draw, items.length, 1, items.length, "draw");
			let order = items.slice();
			for (let i = order.length - 1; i > 0; i--) {			// Fisher-Yates.
				let j = random_int(0, i + 1);
				[order[i], order[j]] = [order[j], order[i]];
			}
			let result = order.slice(0, draw).join(", ");
			let what = draw === items.length
				? `shuffled ${items.length} items (${items.join(", ")}): ${result}`
				: `drew ${draw} of ${items.length} (${items.join(", ")}): ${result}`;
			return {
				content: `You ${what}. Everyone sees this result.`,
				is_error: false,
				summary: what,
				announce: `${actor_name} ${what}.`,
			};
		}

		if (tool_use.name === "run_lisp") {
			return run_program(input, random_int, opts.storages || null);
		}

		if (tool_use.name === "calculate") {
			let result = calculate(input.expression);
			let expr = input.expression.length > 80 ? input.expression.slice(0, 80) + "..." : input.expression;
			return {content: `${input.expression} = ${result}`, is_error: false, summary: `calculated ${expr} = ${result}`, announce: ""};
		}
	} catch (error) {
		let message = typeof error?.message === "string" ? error.message : "something went wrong.";
		return {content: `Error: ${message}`, is_error: true, summary: `tried ${tool_use.name}, error: ${message}`, announce: ""};
	}

	return {content: `Unknown tool: ${tool_use.name}`, is_error: true, summary: "unknown tool", announce: ""};
}

module.exports = {UTILITY_TOOLS, UTILITY_TOOL_NAMES, make_lisp_tool, run_utility_tool, new_envelopes, describe_opened, envelope_status, ENVELOPE_LIMITS, SHUFFLE_LIMITS};

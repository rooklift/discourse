"use strict";

// A small Lisp for the models: a Scheme-like language, read and evaluated by the code in this
// file, so nothing a model types is ever handed to JavaScript to run. A program can compute,
// print and draw random numbers; it has no way to reach files, the network, the clock, or
// anything else outside itself, and each run starts from nothing.
//
// Evaluation is synchronous, so a program blocks the room while it runs. Three things keep that
// short, whatever the program does:
//   steps   every expression evaluated costs a step, and every built-in that loops costs a step
//           for each item, so the step limit bounds the work;
//   depth   the evaluator keeps its own stack of what's waiting for a value, instead of nesting
//           in JavaScript's, so deep recursion is counted and stopped, never a crash (and a tail
//           call needs no stack at all, so a loop written as one runs as long as it likes);
//   time    the clock is checked every few thousand steps, in case some step is slower than
//           it's charged for; and a built-in that makes or walks something long pays its steps
//           as it goes, not in one sum, so the checks keep coming while it works.
// Memory mostly follows from the step limit, since nothing can be built without paying steps for
// it: a pair, a vector slot or a call costs at least a step, and a string a step per 8
// characters. That still allows a few hundred megabytes at the worst, so the heap is watched
// too, and a run that has grown it too far is stopped.
//
// A program is read into lists, compiled into a tree of nodes (where let, cond, do and the other
// conveniences become calls, ifs and lambdas, and anything malformed is reported before a line
// has run), then evaluated by exec.
//
// Values: numbers and big whole numbers (JS numbers and BigInts), strings (a character is a
// one-character string), booleans, symbols, pairs and the empty list, vectors (JS arrays), hash
// tables, and functions. Whole numbers are exact at any size: arithmetic on them moves to BigInt
// when a result is too big for a double to hold exactly, and back when it fits again. Pairs
// can't be changed once made, so a list can never loop back on itself.

const crypto = require("crypto");
const v8 = require("v8");

const LIMITS = {
	code: 20000,							// Characters in a program given in the call, which stays in the model's context for good.
	file: 100000,							// Characters in a program run from a file, which doesn't.
	steps: 50000000,						// A second or two of work, as a rule.
	seconds: 3,
	megabytes: 256,							// Growth of the heap during a run.
	depth: 100000,							// Expressions waiting on one inside them: about one per call that isn't a tail call.
	callbacks: 200,							// Built-ins calling the program's functions, inside each other (these do nest in JavaScript's stack).
	nesting: 200,							// Brackets inside brackets, when reading.
	string: 100000,							// Characters in one string.
	vector: 100000,							// Items in one vector.
	digits: 10000,							// Decimal digits in a whole number.
	key: 100000,							// Characters a list or vector comes to, written out as a hash key.
	error: 2200,							// Characters in an error's message: a little more than a value, which it may quote.
	output: 4000,							// Characters printed, since the result stays in the model's context for good.
	value: 2000,							// Characters of the final value.
};

const LIMIT_BITS = LIMITS.digits * Math.log2(10);					// The digit limit, in bits.
const TOO_BIG = 10n ** BigInt(LIMITS.digits);						// The first whole number with too many digits.
const BIG_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

const SPECIAL = new Set(["quote", "quasiquote", "unquote", "unquote-splicing", "if", "define", "set!", "lambda", "let", "let*", "letrec", "letrec*",
	"begin", "cond", "case", "and", "or", "when", "unless", "do", "assert", "import", "else", "=>"]);

// Names a model might reach for from another Lisp, with what to use here.

const HINTS = {
	"nil": "the empty list is '(), and false is #f",
	"t": "true is #t",
	"defun": "define a function with (define (name args...) body...)",
	"defn": "define a function with (define (name args...) body...)",
	"fn": "write (lambda (args...) body...)",
	"setq": "use set!, or define for a new name",
	"setf": "use set!, or define for a new name",
	"progn": "use begin",
	"while": "loop with do, a named let, or (for-each f (range n))",
	"for": "loop with do, a named let, or (for-each f (range n))",
	"loop": "loop with do, a named let, or (for-each f (range n))",
	"dotimes": "loop with do, a named let, or (for-each f (range n))",
	"dolist": "use (for-each f list)",
	"set-car!": "pairs can't be changed here; build a new list, or use a vector",
	"set-cdr!": "pairs can't be changed here; build a new list, or use a vector",
	"values": "return a list instead",
	"call-with-values": "return a list instead",
	"let-values": "return a list instead",
	"define-record-type": "use a vector, a list or a hash table",
	"define-syntax": "there are no macros",
	"define-macro": "there are no macros",
	"call/cc": "there are no continuations",
	"call-with-current-continuation": "there are no continuations",
	"guard": "errors can't be caught: the run stops at the first one",
	"with-exception-handler": "errors can't be caught: the run stops at the first one",
	"raise": "use (error \"message\" value...)",
	"load": "to run a program saved in a folder, give run_lisp its filename; code given with it runs afterwards",
};

class LispError extends Error {}			// Its message is meant for the model.

function fail(message) {
	throw new LispError(message);
}

class Sym {
	constructor(name, id = 0) {
		this.name = name;
		this.id = id;						// Its number in this run: what stands for it in a hash key, however long its name.
		this.special = SPECIAL.has(name);
		this.hidden = false;				// One of the compiler's own, which no program can write: see hidden_name.
	}
}

class Pair {
	constructor(car, cdr, line = 0) {
		this.car = car;
		this.cdr = cdr;
		this.line = line;					// Where it was written, for the first pair of each form in the program.
	}
}

class Lambda {
	constructor(node, env) {
		this.node = node;					// The LAMBDA node it was made from: its parameters, body and name.
		this.env = env;
	}
}

class Prim {
	constructor(name, min, max, fn) {
		this.name = name;
		this.min = min;
		this.max = max;
		this.fn = fn;						// Takes the arguments as one array.
	}
}

// A hash table. Each entry is kept under a key of the map's own kind (see hash_key), with the
// key the program gave beside its value.

class Hash {
	constructor() {
		this.map = new Map();
	}
}

const NIL = Object.freeze({nil: true});		// The empty list.
const VOID = Object.freeze({void: true});	// What define, display and the like give back.

// The variables of one call: the function's parameter names (its own list, shared by every call)
// beside this call's values, and a map for anything defined inside. Names are Syms and lookups
// compare them, never use them as property names, so no name can reach anything of JavaScript's.

class Env {

	constructor(names, vals, parent) {
		this.names = names;
		this.vals = vals;
		this.more = null;
		this.parent = parent;
	}

	find(sym) {								// The value, or undefined if nothing has that name.
		for (let e = this; e !== null; e = e.parent) {
			let names = e.names;
			for (let i = 0; i < names.length; i++) {
				if (names[i] === sym) {
					return e.vals[i];
				}
			}
			if (e.more !== null) {
				let v = e.more.get(sym);
				if (v !== undefined) {
					return v;
				}
			}
		}
		return undefined;
	}

	get(sym) {
		let v = this.find(sym);
		return v === undefined ? unknown_name(sym, this) : v;
	}

	has(sym) {								// Whether the name is there at all: one a body defines is, before it has its value.
		for (let e = this; e !== null; e = e.parent) {
			if (e.names.includes(sym) || (e.more !== null && e.more.has(sym))) {
				return true;
			}
		}
		return false;
	}

	set(sym, value) {
		for (let e = this; e !== null; e = e.parent) {
			let i = e.names.indexOf(sym);
			if (i >= 0) {
				e.vals[i] = value;
				return;
			}
			if (e.more !== null && e.more.has(sym)) {
				e.more.set(sym, value);
				return;
			}
		}
		unknown_name(sym, this);
	}

	define(sym, value) {
		let i = this.names.indexOf(sym);
		if (i >= 0) {
			this.vals[i] = value;
			return;
		}
		if (this.more === null) {
			this.more = new Map();
		}
		this.more.set(sym, value);
	}
}

// env: where it was looked for. A name that's there with no value is one that a define further
// on in the same body, or a letrec, has yet to give one: see lambda.

function unknown_name(sym, env) {
	if (env.has(sym)) {
		fail(`"${shorten(sym.name, 80)}" was used before it had its value. A name that a body defines (or a letrec binds) belongs to that body from its start, in place of anything outside with the same name, and gets its value when its define is reached. So it can be used by what comes after, and by any function once it's called, but not read before then.`);
	}
	let hint = Object.hasOwn(HINTS, sym.name) ? ` (${HINTS[sym.name]})` : "";
	fail(sym.special ? `"${sym.name}" can't be used here.` : `Unknown name: ${shorten(sym.name, 80)}${hint}.`);
}

// The run in progress: {steps, check_at, checks, max_steps, deadline, heap_limit, stack, callbacks,
// line, reading, out, out_len, out_cut, symbols, random_int, tail_node, tail_env, sym_*}. There's
// only ever one, since a run never yields.

let S = null;

function tick(n) {
	if (!(n >= 0)) {							// A charge that went negative would switch every limit off.
		throw new Error(`tick(${n})`);
	}
	S.steps += n;
	if (S.steps >= S.check_at) {
		check_limits();
	}
}

// The clock and the memory are looked at here, and nowhere else: every CHECK_EVERY steps, through
// tick, which is why anything that makes or walks a lot at once pays as it goes, a part at a time,
// and not in one sum before or after.

const CHECK_EVERY = 4096;

function check_limits() {
	S.checks++;
	if (S.steps > S.max_steps) {
		fail(`The program used more than ${S.max_steps.toLocaleString("en-US")} steps, which is the limit for one run. If it wasn't looping forever, try a smaller case or a faster method.`);
	}
	if (Date.now() > S.deadline) {
		fail(`The program ran for more than ${LIMITS.seconds} seconds, which is the limit for one run. Try a smaller case or a faster method.`);
	}
	if (v8.getHeapStatistics().used_heap_size > S.heap_limit) {
		fail(`The program used more than about ${LIMITS.megabytes} MB of memory, which is the limit for one run. Try a smaller case, or keep less of what it builds.`);
	}
	S.check_at = Math.min(S.max_steps + 1, S.steps + CHECK_EVERY);
}

// The first max characters of a text, and never half of a character that takes two.

function clip(text, max) {
	if (text.length <= max) {
		return text;
	}
	let last = text.charCodeAt(max - 1);
	return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

function shorten(text, max) {				// For quoting something from the program in a message.
	return text.length > max ? `${clip(text, max)}...` : text;
}

function intern(name) {
	let s = S.symbols.get(name);
	if (!s) {
		s = new Sym(name, S.symbols.size + 1);
		S.symbols.set(name, s);
	}
	return s;
}

// ------------------------------------------------------------------------------------------------
// Reading.

const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;		// Each character can match in one way only, so a long near-number is refused at once.
const CHAR_NAMES = {space: " ", newline: "\n", tab: "\t", nul: "\0", null: "\0", return: "\r", linefeed: "\n"};

// A number as written, or null if the text isn't one.

function parse_number(text) {
	if (!NUMBER.test(text)) {
		if (text === "+inf.0" || text === "-inf.0") {
			return text[0] === "+" ? Infinity : -Infinity;
		}
		return text === "+nan.0" || text === "-nan.0" ? NaN : null;
	}
	if (/^[+-]?\d+$/.test(text) && text.length > 15) {
		let digits = text.replace(/^[+-]?0*/, "");
		if (digits.length > LIMITS.digits) {
			fail(`A whole number can have at most ${LIMITS.digits.toLocaleString("en-US")} digits.`);
		}
		return norm(BigInt(text.replace(/^\+/, "")));
	}
	return Number(text);
}

// Every pair of a list is stamped with the line its item starts on, so that anything in the
// program can be placed, a bare name included (a symbol itself can't hold a place: the same one
// stands for every use of its name). first_line is one less than the number the first line's
// pairs are stamped with, which is how run_lisp tells a file's lines from those of the code that
// follows it. Messages about the text itself count from 1.

function read_program(src, first_line = 0) {

	let pos = 0;
	let line = 1;
	let depth = 0;

	let is_delimiter = (c) => c === undefined || c === "(" || c === ")" || c === "[" || c === "]" || c === "\"" || c === ";" || /\s/.test(c);

	function skip() {						// Blanks and comments.
		for (;;) {
			let c = src[pos];
			if (c === "\n") {
				line++;
				pos++;
			} else if (c !== undefined && /\s/.test(c)) {
				pos++;
			} else if (c === ";") {
				while (pos < src.length && src[pos] !== "\n") {
					pos++;
				}
			} else if (c === "#" && src[pos + 1] === "|") {
				let start = line;
				let open = 1;
				pos += 2;
				while (open > 0) {
					if (pos >= src.length) {
						fail(`The comment opened with #| on line ${start} is never closed.`);
					}
					if (src[pos] === "|" && src[pos + 1] === "#") {
						open--;
						pos += 2;
					} else if (src[pos] === "#" && src[pos + 1] === "|") {
						open++;
						pos += 2;
					} else {
						if (src[pos] === "\n") {
							line++;
						}
						pos++;
					}
				}
			} else if (c === "#" && src[pos + 1] === ";") {
				pos += 2;
				nest();
				read_form();					// Read the form it comments out, and drop it.
				depth--;
			} else {
				return;
			}
		}
	}

	function read_string() {
		let start = line;
		let out = "";
		pos++;
		for (;;) {
			if (pos >= src.length) {
				fail(`The string opened on line ${start} is never closed.`);
			}
			let c = src[pos++];
			if (c === "\"") {
				return out;
			}
			if (c === "\n") {
				line++;
			}
			if (c !== "\\") {
				out += c;
				continue;
			}
			let e = src[pos++];
			if (e === "n") {
				out += "\n";
			} else if (e === "t") {
				out += "\t";
			} else if (e === "r") {
				out += "\r";
			} else if (e === "0") {
				out += "\0";
			} else if (e === "\\" || e === "\"") {
				out += e;
			} else if (e === "x") {
				let m = /^([0-9a-fA-F]{1,6});/.exec(src.slice(pos, pos + 7));
				if (!m || !valid_code_point(parseInt(m[1], 16))) {
					fail(`Bad \\x escape in the string on line ${line}: write it as \\x41; with the character's number in hex.`);
				}
				out += String.fromCodePoint(parseInt(m[1], 16));
				pos += m[0].length;
			} else if (e === "\n") {
				line++;							// A backslash at the end of a line carries the string on.
				while (src[pos] === " " || src[pos] === "\t") {
					pos++;
				}
			} else {
				fail(`Unknown escape \\${e === undefined ? "" : e} in the string on line ${line}. The escapes are \\n, \\t, \\\\ and \\".`);
			}
		}
	}

	function nest() {
		if (++depth > LIMITS.nesting) {
			fail(`The program nests more than ${LIMITS.nesting} deep (line ${line}).`);
		}
	}

	function read_list(close, start) {
		nest();
		let items = [];
		let lines = [];							// Where each item starts.
		let tail = NIL;
		for (;;) {
			skip();
			let c = src[pos];
			if (c === undefined) {
				fail(`The bracket opened on line ${start} is never closed.`);
			}
			if (c === ")" || c === "]") {
				if (c !== close) {
					fail(`A "${close === ")" ? "(" : "["}" opened on line ${start} is closed with "${c}" on line ${line}.`);
				}
				pos++;
				break;
			}
			if (c === "." && is_delimiter(src[pos + 1])) {
				if (items.length === 0) {
					fail(`A lone "." on line ${line} has nothing before it.`);
				}
				pos++;
				skip();
				if (src[pos] === ")" || src[pos] === "]") {
					fail(`A lone "." on line ${line} has nothing after it.`);
				}
				tail = read_form();
				skip();
				if (src[pos] !== close) {
					fail(`After ". x" on line ${line} the list should close.`);
				}
				pos++;
				break;
			}
			lines.push(line);
			items.push(read_form());
		}
		depth--;
		let list = tail;
		for (let i = items.length - 1; i >= 0; i--) {
			list = new Pair(items[i], list, (i === 0 ? start : lines[i]) + first_line);		// The first pair is the whole form's, so it has the bracket's line.
		}
		return list;
	}

	function quoted(name, start) {
		nest();
		let form = read_form();
		depth--;
		return new Pair(intern(name), new Pair(form, NIL, start + first_line), start + first_line);
	}

	function read_form() {
		skip();
		let c = src[pos];
		let start = line;
		if (c === undefined) {
			fail("The program ends in the middle of something.");
		}
		if (c === "(" || c === "[") {
			pos++;
			return read_list(c === "(" ? ")" : "]", start);
		}
		if (c === ")" || c === "]") {
			fail(`There's a "${c}" on line ${line} with no bracket open for it to close.`);
		}
		if (c === "'") {
			pos++;
			return quoted("quote", start);
		}
		if (c === "`") {
			pos++;
			return quoted("quasiquote", start);
		}
		if (c === ",") {
			pos++;
			if (src[pos] === "@") {
				pos++;
				return quoted("unquote-splicing", start);
			}
			return quoted("unquote", start);
		}
		if (c === "\"") {
			return read_string();
		}
		if (c === "#" && src[pos + 1] === "(") {
			pos += 2;
			let items = [];
			let p = read_list(")", start);
			for (; p instanceof Pair; p = p.cdr) {
				items.push(p.car);
			}
			if (p !== NIL) {
				fail(`The vector on line ${start} has a "." in it, which only a list can.`);
			}
			return items;
		}
		if (c === "#" && src[pos + 1] === "\\") {
			pos += 2;
			let from = pos;
			pos += src.codePointAt(pos) > 0xffff ? 2 : 1;		// Any one character, even a bracket.
			while (!is_delimiter(src[pos])) {
				pos++;
			}
			let name = src.slice(from, pos);
			if (name === "") {
				fail(`#\\ on line ${line} has no character after it.`);
			}
			if ([...name].length === 1) {
				return name;
			}
			if (Object.hasOwn(CHAR_NAMES, name)) {
				return CHAR_NAMES[name];
			}
			if (/^x[0-9a-fA-F]{1,6}$/.test(name) && valid_code_point(parseInt(name.slice(1), 16))) {
				return String.fromCodePoint(parseInt(name.slice(1), 16));
			}
			fail(`Unknown character #\\${name.slice(0, 20)} on line ${line}.`);
		}
		let from = pos;
		while (!is_delimiter(src[pos])) {
			pos++;
		}
		let text = src.slice(from, pos);
		if (text === "#t" || text === "#true") {
			return true;
		}
		if (text === "#f" || text === "#false") {
			return false;
		}
		let n = parse_number(text);
		if (n !== null) {
			return n;
		}
		if (/^[+-]?\d+\/\d+$/.test(text)) {
			fail(text.length > 40
				? `There are no fractions here: for the one on line ${line}, write (/ a b).`
				: `There are no fractions here: for ${text} on line ${line}, write (/ ${text.replace("/", " ")}).`);
		}
		if (text[0] === "#" || text === ".") {
			fail(`"${text.slice(0, 20)}" on line ${line} isn't something this Lisp reads.`);
		}
		return intern(text);
	}

	let forms = [];								// {form, line} for each form at the top.
	for (;;) {
		skip();
		if (pos >= src.length) {
			return forms;
		}
		forms.push({line: line + first_line, form: read_form()});
	}
}

function valid_code_point(n) {
	return Number.isInteger(n) && n >= 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff);
}

// ------------------------------------------------------------------------------------------------
// Lists.

function list_from(items, tail = NIL) {
	let list = tail;
	for (let i = items.length - 1; i >= 0; i--) {
		list = new Pair(items[i], list);
		if (i % CHECK_EVERY === 0 && i > 0) {
			check_limits();							// The items are paid for by whoever made them; the pairs are still new memory.
		}
	}
	return list;
}

// The items of a proper list, as an array.

function items_of(list, who) {					// A step for each item, charged as it goes.
	let items = [];
	let p = list;
	for (; p instanceof Pair; p = p.cdr) {
		items.push(p.car);
		if (items.length % CHECK_EVERY === 0) {
			tick(CHECK_EVERY);
		}
	}
	if (p !== NIL) {
		wrong(who, "a list", list);
	}
	tick(items.length % CHECK_EVERY);
	return items;
}

// ------------------------------------------------------------------------------------------------
// Printing. display shows strings bare; write shows them quoted, as they'd be typed.

function fmt_num(v) {
	if (typeof v === "bigint") {
		let h = hex_len(v);
		tick((h * h) >> 12);
		return v.toString();
	}
	if (Number.isNaN(v)) {
		return "+nan.0";
	}
	if (!Number.isFinite(v)) {
		return v > 0 ? "+inf.0" : "-inf.0";
	}
	if (Number.isInteger(v) && !Number.isSafeInteger(v) && Math.abs(v) < 1e21) {
		return `${v}.0`;						// A whole number, but only as near as a double gets: marked, so it isn't taken for exact.
	}
	return String(v);
}

function quote_string(s) {
	return `"${s.replace(/[\\"\n\t\r]/g, c => ({"\\": "\\\\", "\"": "\\\"", "\n": "\\n", "\t": "\\t", "\r": "\\r"})[c])}"`;
}

const QUOTE_MARKS = {"quote": "'", "quasiquote": "`", "unquote": ",", "unquote-splicing": ",@"};

// Returns {text, cut, deep}: at most max characters, whether there was more, and whether anything
// nested too deeply was left as "...". Stops as soon as it has enough, so printing something huge
// (or a vector that holds itself) costs no more. charge: a step for each item of a list, vector
// or hash table it goes through. That's for text a program asks for, which it can ask for as
// often as it likes; what's printed is bounded by the output limit, and a message by its length.

function show(value, write = true, max = LIMITS.value, charge = false) {

	let parts = [];
	let length = 0;
	let cut = false;
	let deep = false;

	function put(s) {
		if (cut) {
			return;
		}
		if (length + s.length > max) {
			parts.push(clip(s, max - length));
			length = max;
			cut = true;
		} else {
			parts.push(s);
			length += s.length;
		}
	}

	function put_all(items, depth) {
		for (let i = 0; i < items.length && !cut; i++) {
			if (i > 0) {
				put(" ");
			}
			if (charge) {
				tick(1);
			}
			go(items[i], depth + 1);
		}
	}

	function go(v, depth) {
		if (cut) {
			return;
		}
		if (typeof v === "number" || typeof v === "bigint") {
			put(fmt_num(v));
		} else if (typeof v === "string") {
			put(write ? quote_string(v.length > max ? v.slice(0, max) : v) : v);
		} else if (typeof v === "boolean") {
			put(v ? "#t" : "#f");
		} else if (v === NIL) {
			put("()");
		} else if (v === VOID) {
			put("#<void>");
		} else if (v instanceof Sym) {
			put(v.name);
		} else if (v instanceof Lambda || v instanceof Prim) {
			let name = v instanceof Prim ? v.name : v.node.name;
			put(name ? `#<function ${name}>` : "#<function>");
		} else if (depth > 50) {
			put("...");
			deep = true;
		} else if (v instanceof Pair) {
			if (v.car instanceof Sym && Object.hasOwn(QUOTE_MARKS, v.car.name) && v.cdr instanceof Pair && v.cdr.cdr === NIL) {
				put(QUOTE_MARKS[v.car.name]);
				go(v.cdr.car, depth + 1);
				return;
			}
			put("(");
			for (;;) {
				if (charge) {
					tick(1);
				}
				go(v.car, depth + 1);
				v = v.cdr;
				if (v === NIL || cut) {
					break;
				}
				if (!(v instanceof Pair)) {
					put(" . ");
					go(v, depth + 1);
					break;
				}
				put(" ");
			}
			put(")");
		} else if (Array.isArray(v)) {
			put("#(");
			put_all(v, depth);
			put(")");
		} else if (v instanceof Hash) {
			put("#hash(");
			let first = true;
			for (let [key, val] of v.map.values()) {
				if (cut) {
					break;
				}
				put(first ? "(" : " (");
				first = false;
				if (charge) {
					tick(1);
				}
				go(key, depth + 1);
				put(" . ");
				go(val, depth + 1);
				put(")");
			}
			put(")");
		} else {
			put("#<unknown>");
		}
	}

	go(value, 0);
	return {text: parts.join(""), cut, deep};
}

function brief(v, max = 60) {				// For error messages.
	let s = show(v, true, max);
	return s.cut ? `${s.text}...` : s.text;
}

function wrong(who, want, got) {
	fail(`${who} needs ${want}, but was given ${brief(got)}.`);
}

// What's kept of the output is always the start of what was printed: once anything has been left
// out, nothing more is added, however short.

function emit(text) {
	if (S.out_cut) {
		return;
	}
	let room = LIMITS.output - S.out_len;
	if (text.length > room) {
		S.out_cut = true;
		text = clip(text, room);
	}
	if (text) {
		S.out.push(text);
		S.out_len += text.length;
	}
}

function emit_value(v, write) {
	if (S.out_cut) {
		return;
	}
	let s = show(v, write, LIMITS.output - S.out_len + 1);		// One more than fits, so emit knows there was more.
	emit(s.text);
	if (s.cut) {									// Said here too: a character of two units, cut in half, leaves nothing for emit to see.
		S.out_cut = true;
	}
}

// ------------------------------------------------------------------------------------------------
// Numbers. "Exact" means a whole number held exactly: a BigInt, or a double within the range
// where every whole number has its own double. Arithmetic on two exact numbers is exact.

function is_number(x) {
	return typeof x === "number" || typeof x === "bigint";
}

function is_exact(x) {
	return typeof x === "bigint" || Number.isSafeInteger(x);
}

function is_integer(x) {
	return typeof x === "bigint" || Number.isInteger(x);
}

function is_odd(x) {							// By the last bit alone, so a big number costs no more to ask than a small one.
	return typeof x === "bigint" ? BigInt.asUintN(1, x) === 1n : x % 2 !== 0;
}

function hex_len(x) {
	return typeof x === "bigint" ? x.toString(16).length : 14;
}

// A BigInt result, as the number it should be kept as: a double if it fits in one exactly.

function norm(b) {
	if (b >= -BIG_SAFE && b <= BIG_SAFE) {
		return Number(b);
	}
	if (b >= TOO_BIG || b <= -TOO_BIG) {
		fail(`A whole number grew past ${LIMITS.digits.toLocaleString("en-US")} digits, which is the limit.`);
	}
	return b;
}

function need_numbers(who, a, b) {
	if (!is_number(a)) {
		wrong(who, "numbers", a);
	}
	if (!is_number(b)) {
		wrong(who, "numbers", b);
	}
}

// Both exact, and either one is a BigInt or the result is too big for a double. Charged by size:
// adding by the digits (the sum is a new number to keep), the rest by the work, about quadratic.

function exact_op(op, a, b) {
	let x = BigInt(a);
	let y = BigInt(b);
	if (op === "+" || op === "-") {
		tick((hex_len(a) + hex_len(b)) >> 5);
		return norm(op === "+" ? x + y : x - y);
	}
	tick((hex_len(a) * hex_len(b)) >> 12);
	if (op === "*") {
		return norm(x * y);
	}
	if (op === "quotient") {
		return norm(x / y);
	}
	let r = x % y;
	if (op === "modulo" && r !== 0n && (r < 0n) !== (y < 0n)) {
		r += y;
	}
	return norm(r);
}

function arith(op, a, b) {
	if (typeof a === "number" && typeof b === "number") {
		let r = op === "+" ? a + b : (op === "-" ? a - b : a * b);
		if (Number.isSafeInteger(r) || !Number.isSafeInteger(a) || !Number.isSafeInteger(b)) {
			return r;
		}
		return exact_op(op, a, b);			// Two whole numbers whose result a double can't hold exactly.
	}
	need_numbers(op, a, b);
	if (is_exact(a) && is_exact(b)) {
		if (op === "*" && (a === 0 || b === 0)) {		// A zero keeps its sign, as it does times a small number: atan can tell -0 from 0.
			return sign_of(a) * sign_of(b);
		}
		return exact_op(op, a, b);
	}
	return mixed(op, a, b);
}

function sign_of(x) {							// 1 or -1 for a BigInt; a double as it is.
	return typeof x === "bigint" ? (x < 0n ? -1 : 1) : x;
}

// A finite double as two whole numbers, [n, d], with the double exactly n / d (d a power of two).

const FLOAT_BITS = new DataView(new ArrayBuffer(8));

function as_ratio(v) {
	if (typeof v === "bigint") {
		return [v, 1n];
	}
	if (Number.isSafeInteger(v)) {
		return [BigInt(v), 1n];
	}
	FLOAT_BITS.setFloat64(0, v);
	let bits = FLOAT_BITS.getBigUint64(0);
	let e = Number((bits >> 52n) & 0x7ffn);
	let m = bits & 0xfffffffffffffn;
	if (e === 0) {
		e = 1;										// Below the smallest ordinary double, there's no hidden leading bit.
	} else {
		m |= 1n << 52n;
	}
	m = v < 0 ? -m : m;
	e -= 1075;
	return e >= 0 ? [m << BigInt(e), 1n] : [m, 1n << BigInt(-e)];
}

// + - * and / where one number is a BigInt and the other a double that isn't exact, so the result
// is a double. Worked out exactly, as a ratio of whole numbers, and only then rounded: turning the
// BigInt into a double first would make it infinite if it's past a double's range, though the
// result may be well within it, as with (* (expt 10 400) 1e-200).

function mixed(op, a, b) {
	if (!Number.isFinite(Number(typeof a === "bigint" ? b : a))) {		// With an infinity or a NaN, the double decides.
		let x = typeof a === "bigint" ? (a < 0n ? -1e308 : 1e308) : a;
		let y = typeof b === "bigint" ? (b < 0n ? -1e308 : 1e308) : b;
		return op === "+" ? x + y : (op === "-" ? x - y : (op === "*" ? x * y : x / y));
	}
	tick(32 + ((hex_len(a) + hex_len(b)) >> 2));		// For the working, which is the same at any size, and then by the digits.
	let [n1, d1] = as_ratio(a);
	let [n2, d2] = as_ratio(b);
	if (op === "*") {
		return big_ratio(n1 * n2, d1 * d2);
	}
	if (op === "/") {
		return big_ratio(n1 * d2, d1 * n2);
	}
	return big_ratio(op === "+" ? n1 * d2 + n2 * d1 : n1 * d2 - n2 * d1, d1 * d2);
}

function divide(a, b) {
	need_numbers("/", a, b);
	if (b == 0) {
		fail("Division by zero.");
	}
	if (typeof a === "number" && typeof b === "number") {
		return a / b;
	}
	if (is_exact(a) && is_exact(b)) {
		if (a === 0) {
			return a / sign_of(b);					// A zero, with its sign.
		}
		let x = BigInt(a);
		let y = BigInt(b);
		let ha = hex_len(a);
		let hb = hex_len(b);
		tick(((ha * hb) >> 12) + ((ha + hb) >> 3));		// The dividing, and going over the digits to get there.
		return x % y === 0n ? norm(x / y) : big_ratio(x, y);
	}
	return mixed("/", a, b);
}

// x / y for BigInts (y not 0), as the nearest double, whatever their sizes. The quotient is worked
// out as a whole number of 64 bits or more, by shifting, with its lowest bit standing for anything
// lost, so that the one rounding, to a double's 53 bits, goes the right way; the shift is undone
// afterwards, which is exact. A result too small for that many bits (below 2 ** -1022, where a
// double's go down to 2 ** -1074 and stop) is instead worked out in whole units of 2 ** -1074,
// and rounded here, to the nearest and to even on a tie, as a double would be.

function big_ratio(x, y) {
	let negative = (x < 0n) !== (y < 0n);
	x = x < 0n ? -x : x;
	y = y < 0n ? -y : y;
	if (x === 0n) {
		return 0;
	}
	let k = (hex_len(x) - hex_len(y)) * 4 - 68;
	let top = k >= 0 ? x >> BigInt(k) : x << BigInt(-k);		// x is cut down to y's size and a little more, not y built up to x's.
	let q = top / y;
	let r;
	if (q.toString(2).length + k > -1022) {
		if (top % y !== 0n || (k > 0 && (top << BigInt(k)) !== x)) {
			q |= 1n;
		}
		r = scale(Number(q), k);
	} else {
		top = x << 1074n;
		q = top / y;
		let twice = (top % y) * 2n;
		if (twice > y || (twice === y && (q & 1n) === 1n)) {
			q += 1n;
		}
		r = Number(q) * 2 ** -1074;
	}
	return negative ? -r : r;
}

// r * 2 ** k, when 2 ** k alone may be out of a double's range.

function scale(r, k) {
	for (; k > 1000 && Number.isFinite(r) && r !== 0; k -= 1000) {
		r *= 2 ** 1000;
	}
	for (; k < -1000 && r !== 0; k += 1000) {
		r *= 2 ** -1000;
	}
	return r * 2 ** Math.max(-1000, Math.min(1000, k));
}

// The natural log of any number, including a whole number too big for a double.

function natural_log(x) {
	if (typeof x !== "bigint" || x <= 0n) {
		return Math.log(Number(x));
	}
	let k = Math.max(0, hex_len(x) * 4 - 64);
	return Math.log(Number(x >> BigInt(k))) + k * Math.LN2;
}

// quotient, remainder and modulo, on whole numbers.

function int_op(op, a, b) {
	if (!is_integer(a)) {
		wrong(op, "whole numbers", a);
	}
	if (!is_integer(b)) {
		wrong(op, "whole numbers", b);
	}
	if (b == 0) {
		fail(`${op}: division by zero.`);
	}
	if (typeof a === "number" && typeof b === "number") {
		let r = a % b;							// Exact, for doubles.
		if (op === "remainder") {
			return r + 0;						// + 0 turns -0 into 0.
		}
		if (op === "modulo") {
			return (r !== 0 && (r < 0) !== (b < 0) ? r + b : r) + 0;
		}
		return (a - r) / b + 0;
	}
	return exact_op(op, a, b);
}

function expt(a, b) {
	need_numbers("expt", a, b);
	if (is_exact(a) && is_exact(b)) {
		if (b == 0 || a == 1) {
			return 1;
		}
		if (a == -1) {								// From the exponent itself: as a double, a big one has lost its last bit.
			return is_odd(b) ? -1 : 1;
		}
		if (a == 0) {
			return b > 0 ? 0 : fail("expt: 0 to a negative power is a division by zero.");
		}
		// How big the power is: at least `least` bits. Past the limit, it's refused before any work
		// (or, for a negative exponent, it's 1 over something too big to be anything but 0). Anything
		// else is worked out, at most a few percent over the limit, and norm decides.
		let n = b < 0 ? -Number(b) : Number(b);
		let hex = typeof a === "bigint" ? hex_len(a < 0n ? -a : a) : 0;
		tick((hex + hex_len(b)) >> 3);				// For looking at them, whatever comes of it.
		let least = (typeof a === "bigint" ? (hex - 1) * 4 : Math.log2(Math.abs(a)) * (1 - 1e-12)) * n;
		if (b < 0 && !(least <= 1100)) {
			return 0;
		}
		if (!(least <= LIMIT_BITS)) {
			fail(`(expt ${brief(a, 30)} ${brief(b, 30)}) would have more than ${LIMITS.digits.toLocaleString("en-US")} digits, which is the limit for a whole number.`);
		}
		let bits = (typeof a === "bigint" ? hex * 4 : Math.log2(Math.abs(a))) * n;
		tick(Math.floor(bits * bits / 65536) + (b < 0 ? 32 : 0));
		let power = BigInt(a) ** BigInt(b < 0 ? -b : b);
		return b < 0 ? big_ratio(1n, power) : norm(power);		// 1 over the exact power: nothing is rounded but the answer.
	}
	if (typeof a === "bigint" && typeof b === "number") {
		return big_power(a, b);
	}
	let x = Number(a);
	if (typeof b === "bigint" && x < 0) {			// Whether it's odd decides the sign, and only the exponent itself can say.
		tick(hex_len(b) >> 3);
		let r = Math.pow(-x, Number(b));
		return is_odd(b) ? -r : r;
	}
	return Math.pow(x, Number(b));
}

// a to the power b, for a BigInt and a b that isn't exact. Where b is a fraction with a small
// power of two beneath it (a half, a quarter, three eighths), that's a root of a whole number,
// and big_root gives the nearest double: making a double of a first would round twice, and the
// square root of a square would miss. Otherwise the exponent is itself only near what was meant,
// and near enough will do: Math.pow, if a is within a double's range; if not, with a as
// m * 2 ** k, it's m ** b * 2 ** (k * b), and k * b is split, exactly, into a whole part, which
// only scales the answer, and a fraction.

function big_power(a, b) {
	if (!Number.isFinite(b)) {
		return Math.pow(Number(a), b);
	}
	if (a < 0n) {									// The sign is lost in the size; a fractional power of a negative number isn't a number here.
		return Number.isInteger(b) ? big_power(-a, b) : NaN;
	}
	let k = a.toString(2).length - 1;
	tick(32 + (k >> 3));
	let [n, d] = as_ratio(b);
	while (d > 1n && (n & 1n) === 0n) {				// In lowest terms.
		n >>= 1n;
		d >>= 1n;
	}
	let whole = n * BigInt(k) / d;					// The result is 2 to this power, at the least.
	if (whole > 1100n || whole < -1100n) {
		return whole > 0n ? Infinity : 0;
	}
	if (d > 1n && d <= 64n) {
		return big_root(a, Number(n), Number(d));
	}
	if (Number.isFinite(Number(a))) {
		return Math.pow(Number(a), b);
	}
	let m = big_ratio(a, 1n << BigInt(k));			// From 1 up to 2.
	n *= BigInt(k);
	whole = n / d;
	if (n < 0n && n % d !== 0n) {
		whole -= 1n;								// Rounded down, so the fraction is from 0 up to 1.
	}
	return scale(Math.pow(m, b) * Math.pow(2, big_ratio(n - whole * d, d)), Number(whole));
}

// x ** (n / d) as the nearest double, for a whole number x above 0, a whole number n other than
// 0, and d a power of two from 2 to 64. It's the d-th root of x ** n, taken as whole numbers: the
// power is shifted to leave a root of about 70 bits, the root is taken by square roots, each
// rounded down (which comes to the d-th root, rounded down), and its lowest bit stands for
// anything lost on the way, so the one rounding, to a double, goes the right way. For a negative
// n, the root is of a big power of two divided by x ** -n. The caller sees that the power isn't
// too big to work out.

function big_root(x, n, d) {
	let p = x ** BigInt(Math.abs(n));
	let bits = p.toString(2).length;
	tick((bits >> 3) + Math.floor(bits * bits / 65536));
	let shift = n > 0 ? 70 - Math.ceil(bits / d) : 70 + Math.ceil(bits / d);		// The root comes out times 2 to this power.
	let by = BigInt(Math.abs(shift) * d);
	let from;
	let lost;
	if (n < 0) {
		from = (1n << by) / p;
		lost = (1n << by) % p !== 0n;
	} else if (shift >= 0) {
		from = p << by;
		lost = false;
	} else {
		from = p >> by;
		lost = (from << by) !== p;
	}
	let root = from;
	for (let i = d; i > 1; i /= 2) {
		root = big_isqrt(root);
	}
	if (lost || root ** BigInt(d) !== from) {
		root |= 1n;
	}
	return shift > 0 ? big_ratio(root, 1n << BigInt(shift)) : scale(Number(root), -shift);		// Dividing rounds once, however small the result; scaling up is exact.
}

function expt_mod(base, exponent, modulus) {
	for (let x of [base, exponent, modulus]) {
		if (!is_exact(x)) {
			wrong("expt-mod", "exact whole numbers", x);
		}
	}
	if (exponent < 0 || modulus <= 0) {
		fail("expt-mod needs an exponent of 0 or more, and a modulus above 0.");
	}
	let m = BigInt(modulus);
	let b = ((BigInt(base) % m) + m) % m;
	let cost = 1 + ((hex_len(modulus) ** 2) >> 11);
	let result = 1n % m;
	for (let bit of BigInt(exponent).toString(2)) {
		tick(cost);
		result = result * result % m;
		if (bit === "1") {
			result = result * b % m;
		}
	}
	return norm(result);
}

function big_isqrt(n) {						// The whole part of the square root, by Newton's method.
	if (n < 2n) {
		return n;
	}
	let h = hex_len(n);
	let cost = 1 + ((h * h) >> 12);
	let x = 1n << BigInt(Math.ceil(h * 2) + 1);
	for (;;) {
		tick(cost);
		let y = (x + n / x) >> 1n;
		if (y >= x) {
			return x;
		}
		x = y;
	}
}

function isqrt(n) {
	if (!is_exact(n) || n < 0) {
		wrong("isqrt", "an exact whole number, 0 or more", n);
	}
	return norm(big_isqrt(BigInt(n)));
}

function square_root(x) {
	if (!is_number(x)) {
		wrong("sqrt", "a number", x);
	}
	if (x < 0) {
		fail(`sqrt needs a number that's 0 or more, but was given ${brief(x)}.`);
	}
	if (typeof x === "number") {
		return Math.sqrt(x);
	}
	let r = big_isqrt(x);
	return r * r === x ? norm(r) : big_root(x, 1, 2);
}

function round_even(x) {
	let r = Math.round(x);
	return (Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r) + 0;
}

function gcd(a, b) {
	for (let x of [a, b]) {
		if (!is_exact(x)) {
			wrong("gcd", "exact whole numbers", x);
		}
	}
	if (typeof a === "number" && typeof b === "number") {
		a = Math.abs(a);
		b = Math.abs(b);
		while (b) {
			[a, b] = [b, a % b];
		}
		return a;
	}
	let cost = 1 + ((hex_len(a) * hex_len(b)) >> 12);
	let x = BigInt(a);
	let y = BigInt(b);
	x = x < 0n ? -x : x;
	y = y < 0n ? -y : y;
	while (y) {
		tick(cost);
		[x, y] = [y, x % y];
	}
	return norm(x);
}

// A whole number as written in another base, or null.

function parse_radix(text, radix) {
	let m = /^([+-]?)([0-9a-zA-Z]+)$/.exec(text);
	if (!m) {
		return null;
	}
	let digits = m[2].replace(/^0+(?=.)/, "");
	if ((digits.length - 1) * Math.log2(radix) > LIMIT_BITS) {		// Certain not to fit; otherwise norm decides.
		fail(`A whole number can have at most ${LIMITS.digits.toLocaleString("en-US")} digits.`);
	}
	let big = BigInt(radix);
	let n = 0n;
	tick(m[2].length + Math.floor(digits.length ** 2 / 256));		// Each digit multiplies everything so far.
	for (let c of digits.toLowerCase()) {
		let d = c >= "a" ? c.charCodeAt(0) - 87 : c.charCodeAt(0) - 48;
		if (d >= radix) {
			return null;
		}
		n = n * big + BigInt(d);
	}
	return norm(m[1] === "-" ? -n : n);
}

function need_radix(who, r) {
	if (!Number.isInteger(r) || r < 2 || r > 36) {
		wrong(who, "a base from 2 to 36", r);
	}
	return r;
}

// ------------------------------------------------------------------------------------------------
// Comparing.

// Works through a list of what's left to compare, so nothing nests, and something that holds
// itself (a vector can) runs out of steps instead of running forever. The list holds threes:
// two values and -1, or two vectors and how far along them the comparing has got, so a vector
// costs one entry however long it is.

// The same thing: what eq? and eqv? ask, and where equal? ends up for anything that isn't a
// list or a vector. A NaN is the same as a NaN here, as it is for a hash key, for case, and for
// delete-duplicates, which goes by keys; only = says a NaN isn't equal to itself. 0 and -0 are
// the same everywhere.

function same(a, b) {
	if (typeof a === "string" && typeof b === "string") {
		if (a.length !== b.length) {
			return false;
		}
		tick(a.length >> 10);						// Two long strings of one length are gone through to the end, or to where they differ.
		return a === b;
	}
	return a === b || (a !== a && b !== b);
}

function is_equal(a, b) {
	let todo = [a, b, -1];
	while (todo.length > 0) {
		let i = todo.pop();
		b = todo.pop();
		a = todo.pop();
		if (i >= 0) {
			if (i + 1 < a.length) {
				todo.push(a, b, i + 1);
			}
			a = a[i];
			b = b[i];
		}
		for (;;) {
			tick(1);
			if (same(a, b)) {
				break;
			}
			if (a instanceof Pair && b instanceof Pair) {
				if (typeof a.car === "string" || a.car !== b.car) {		// Strings go round, to be compared where that's paid for.
					todo.push(a.car, b.car, -1);
				}
				a = a.cdr;
				b = b.cdr;
				continue;
			}
			if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
				if (a.length > 0) {
					todo.push(a, b, 0);
				}
				break;
			}
			return false;
		}
		if (todo.length > 3000000) {
			fail("These are nested too deeply, or hold too many lists, to compare.");
		}
	}
	return true;
}

// What a hash table keeps an entry under. Numbers, booleans and symbols are their own keys, and
// a string is marked as one. A list or vector is written out in full, so two that are equal?
// find the same entry: each part with a mark for its kind, so that nothing of one kind can pass
// for another (a big whole number and a double print alike, but aren't equal), a string with its
// length, and a symbol as its number in this run, which is short whatever its name. The whole
// has a limit, checked as it grows, so no key is ever built that's too big to keep.

function hash_key(key) {
	if (typeof key === "string") {
		tick(key.length >> 3);
		return `s${key}`;
	}
	if (typeof key === "number" || typeof key === "bigint" || typeof key === "boolean" || key instanceof Sym) {
		return key;
	}
	if (key instanceof Pair || key === NIL || Array.isArray(key)) {
		let out = {parts: [], length: 0};
		key_part(key, out, 0);
		return out.parts.join("");
	}
	fail(`A hash key must be a number, string, symbol or boolean, or a list or vector of those, but was given ${brief(key)}.`);
}

function key_put(out, text) {
	out.length += text.length;
	if (out.length > LIMITS.key) {
		fail(`A list or vector used as a hash key comes to more than ${LIMITS.key.toLocaleString("en-US")} characters written out, which is the limit.`);
	}
	out.parts.push(text);
}

function key_part(k, out, depth) {
	tick(1);
	if (typeof k === "number") {
		key_put(out, `n${k} `);
	} else if (typeof k === "bigint") {
		key_put(out, `b${fmt_num(k)} `);
	} else if (typeof k === "string") {
		tick(k.length >> 3);
		key_put(out, `s${k.length}:`);				// With its length, so no string can pass for anything else.
		key_put(out, k);
	} else if (typeof k === "boolean") {
		key_put(out, k ? "t" : "f");
	} else if (k instanceof Sym) {
		key_put(out, `y${k.id} `);
	} else if (k === NIL) {
		key_put(out, "()");
	} else if (depth >= 50) {
		fail("A list or vector nested more than 50 deep can't be a hash key.");
	} else if (k instanceof Pair) {
		key_put(out, "(");
		for (; k instanceof Pair; k = k.cdr) {
			key_part(k.car, out, depth + 1);
		}
		if (k !== NIL) {
			key_put(out, ".");
			key_part(k, out, depth + 1);
		}
		key_put(out, ")");
	} else if (Array.isArray(k)) {
		key_put(out, "[");
		for (let item of k) {
			key_part(item, out, depth + 1);
		}
		key_put(out, "]");
	} else {
		fail(`A hash key must be a number, string, symbol or boolean, or a list or vector of those, but one held ${brief(k)}.`);
	}
}

// A key as the table keeps it: with a copy in place of any vector, so that changing the vector
// afterwards doesn't change the key, which would then no longer find its own entry. It's copied
// again whenever the table hands it out (hash-keys and the like), for the same reason. A list
// with no vector in it can't change, so it stands as its own copy. Only for a key that hash_key
// has taken, so it's neither too big nor too deep. A step for each part.

function key_copy(k) {
	tick(1);
	if (Array.isArray(k)) {
		return k.map(key_copy);
	}
	if (!(k instanceof Pair)) {
		return k;
	}
	let items = [];
	let same = true;
	let p = k;
	for (; p instanceof Pair; p = p.cdr) {
		let item = key_copy(p.car);
		same = same && item === p.car;
		items.push(item);
	}
	let tail = key_copy(p);
	return same && tail === p ? k : list_from(items, tail);
}

// ------------------------------------------------------------------------------------------------
// Compiling: lists, as read, into a tree of nodes for exec. Only a few kinds of node are left
// afterwards; everything else in the language is written in terms of them here.
//
//   CONST    a: the value
//   REF      a: the name
//   IF       a: test, b: then, c: else or null
//   DEFINE   a: the name, b: the value's node
//   SET      a: the name, b: the value's node
//   LAMBDA   a: parameter names (the rest name last, if there is one), then the names its body
//            defines; params: how many are parameters; b: whether there's a rest name; c: the
//            body; name, for messages; self, for a function that can call itself by a name nothing
//            else sees (a named let, a do loop)
//   SEQ      a: two or more nodes; the value is the last one's
//   AND, OR  a: two or more nodes
//   CALL     a: the function's node, b: the arguments' nodes; src, the call as written

const CONST = 0, REF = 1, IF = 2, DEFINE = 3, SET = 4, LAMBDA = 5, SEQ = 6, AND = 7, OR = 8, CALL = 9;

class Node {
	constructor(op, a = null, b = null, c = null) {
		this.op = op;
		this.a = a;
		this.b = b;
		this.c = c;
		this.line = S.line;						// Of the form being compiled, which is where anything made for it belongs.
		this.name = "";
		this.self = null;
		this.src = null;
		this.params = 0;
	}
}

function malformed(x) {
	fail(`This ${x.car instanceof Sym ? `"${x.car.name}"` : "form"} isn't written the way it should be: ${brief(x, 120)}`);
}

function check_name(sym, x) {
	if (!(sym instanceof Sym)) {
		malformed(x);
	}
	if (sym.special) {
		fail(`"${sym.name}" is part of the language, so it can't be used as a name: ${brief(x, 120)}`);
	}
	return sym;
}

function constant(value) {
	let n = new Node(CONST);
	n.a = value;									// Set here, since it may be NO_VALUE, which as an argument would mean "not given".
	return n;
}

// What a name holds before it has its value: one a body defines, or a letrec binds. It's what a
// lookup gives for a name that isn't there at all, so reading one fails as that does, at no cost
// to any other lookup, and unknown_name then tells the two apart.

const NO_VALUE = undefined;

function seq(nodes) {
	return nodes.length === 0 ? constant(VOID) : (nodes.length === 1 ? nodes[0] : new Node(SEQ, nodes));
}

function call(fn, args) {
	return new Node(CALL, fn, args);
}

// A function. locals: the names its body defines, which are its own from the start of each call,
// beside its parameters, with no value until their defines are reached (see NO_VALUE). So a
// body's names are settled by how it's written, as in Scheme: one never means something outside
// for a while and then the body's own, and reading one too soon is an error, not a look outside.

function lambda(names, body, name = "", self = null, locals = []) {
	locals = locals.filter((sym, i) => !names.includes(sym) && locals.indexOf(sym) === i);
	let n = new Node(LAMBDA, locals.length > 0 ? names.concat(locals) : names, false, body);
	n.params = names.length;
	n.name = name;
	n.self = self ? [self] : null;
	return n;
}

// The names a body defines: by the forms of the body itself, as written, and of any begin among
// them, which are part of it. A define inside anything else (an if, a cond, a when) is made when
// it's reached, as every define at the top level is. Going by what's written, and not by what it
// compiles to, keeps that true of a form that happens to compile to nothing but its one define,
// as (cond (else (define x 1))) does.

function body_names(list, out = []) {
	for (let p = list; p instanceof Pair; p = p.cdr) {
		let form = p.car;
		if (!(form instanceof Pair) || !(form.car instanceof Sym) || !form.car.special || !(form.cdr instanceof Pair)) {
			continue;
		}
		if (form.car.name === "define") {
			let target = form.cdr.car instanceof Pair ? form.cdr.car.car : form.cdr.car;
			if (target instanceof Sym && !target.special) {
				out.push(target);
			}
		} else if (form.car.name === "begin") {
			body_names(form.cdr, out);
		}
	}
	return out;
}

function hidden_name(name) {					// A name no program can write, for a value the compiler needs to hold on to.
	let sym = new Sym(name);
	sym.special = false;
	sym.hidden = true;
	return sym;
}

// The same name twice among a function's parameters, or the bindings of one let, would leave it
// unclear which value it has.

function no_repeats(names, x) {
	for (let i = 1; i < names.length; i++) {
		if (names.indexOf(names[i]) < i) {
			fail(`"${shorten(names[i].name, 60)}" is named twice: ${brief(x, 120)}`);
		}
	}
	return names;
}

function compile_each(list, x) {
	let nodes = [];
	let p = list;
	for (; p instanceof Pair; p = p.cdr) {
		nodes.push(compile(p.car, p.line));
	}
	if (p !== NIL) {
		malformed(x);
	}
	return nodes;
}

function compile_body(list, x) {				// One or more forms.
	if (!(list instanceof Pair)) {
		malformed(x);
	}
	return seq(compile_each(list, x));
}

// params: a list of names, perhaps ending ". rest", or one name that takes all the arguments.

function compile_lambda(name, params, body, x) {
	let names = [];
	let p = params;
	for (; p instanceof Pair; p = p.cdr) {
		names.push(check_name(p.car, x));
	}
	if (p !== NIL) {
		names.push(check_name(p, x));
	}
	if (!(body instanceof Pair)) {
		fail(`A function needs a body: ${brief(x, 120)}`);
	}
	let n = lambda(no_repeats(names, x), seq(compile_each(body, x)), name, null, body_names(body));
	n.b = p !== NIL;
	return n;
}

// The bindings of a let or a do: ((name init) ...), or ((name init step) ...) for a do. A let*
// may bind a name again, each binding being a let of its own; the others may not.

function compile_bindings(list, x, with_steps = false, repeats = false) {
	let names = [];
	let inits = [];
	let steps = [];
	let b = list;
	for (; b instanceof Pair; b = b.cdr) {
		let parts = [];								// The pair holding each part, which knows its line.
		let q = b.car;
		for (; q instanceof Pair; q = q.cdr) {
			parts.push(q);
		}
		if (q !== NIL || parts.length < 1 || parts.length > (with_steps ? 3 : 2)) {
			malformed(x);
		}
		let name = check_name(parts[0].car, x);
		names.push(name);
		inits.push(parts.length > 1 ? named(compile(parts[1].car, parts[1].line), name) : constant(VOID));
		steps.push(parts.length > 2 ? compile(parts[2].car, parts[2].line) : new Node(REF, name));
	}
	if (b !== NIL) {
		malformed(x);
	}
	if (!repeats) {
		no_repeats(names, x);
	}
	return {names, inits, steps};
}

function named(node, name) {					// A function takes the name it's first given, for messages.
	if (node.op === LAMBDA && !node.name) {
		node.name = name.name;
	}
	return node;
}

// line: where x is in the program, from the pair that holds it; a list knows its own. S.line is
// that line while x is compiled, and every node made meanwhile takes it: the ones a form is
// written in terms of as much as its own, so that whatever goes wrong at one of them is reported
// where the form is written, and a name that turns out to be unknown where the name is.

function compile(x, line = 0) {
	let outer = S.line;
	if (x instanceof Pair ? x.line !== 0 : line !== 0) {
		S.line = x instanceof Pair ? x.line : line;
	}
	let n;
	if (!(x instanceof Pair)) {
		if (x instanceof Sym) {
			if (x.special) {
				fail(`"${x.name}" can't be used here.`);
			}
			n = new Node(REF, x);
		} else if (x === NIL) {
			fail("() isn't an expression. For the empty list, write '().");
		} else {
			n = constant(x);						// Numbers, strings, booleans and vectors are their own values.
		}
	} else if (x.car instanceof Sym && x.car.special) {
		n = compile_special(x.car.name, x, x.cdr);
	} else {
		n = call(compile(x.car, x.line), compile_each(x.cdr, x));
		n.src = x;
	}
	S.line = outer;
	return n;
}

// p: what follows the form's name.
//
// A cond with a => clause, and a case, each hold a value in a function of their own, under a
// hidden name. A define inside one skips that scope for the one the form is written in (see exec),
// so what a define does never depends on how the form around it happens to be compiled.

function compile_special(name, x, p) {

	switch (name) {

		case "quote":
			if (!(p instanceof Pair) || p.cdr !== NIL) {
				malformed(x);
			}
			return constant(p.car);

		case "quasiquote":
			if (!(p instanceof Pair) || p.cdr !== NIL) {
				malformed(x);
			}
			return compile_quasi(p.car, 1);

		case "if": {
			let parts = compile_each(p, x);
			if (parts.length < 2 || parts.length > 3) {
				malformed(x);
			}
			return new Node(IF, parts[0], parts[1], parts.length > 2 ? parts[2] : null);
		}

		case "define": {
			if (!(p instanceof Pair)) {
				malformed(x);
			}
			if (p.car instanceof Pair) {				// (define (name args...) body...)
				let sym = check_name(p.car.car, x);
				return new Node(DEFINE, sym, compile_lambda(sym.name, p.car.cdr, p.cdr, x));
			}
			let sym = check_name(p.car, x);
			if (p.cdr === NIL) {
				return new Node(DEFINE, sym, constant(VOID));
			}
			if (!(p.cdr instanceof Pair) || p.cdr.cdr !== NIL) {
				malformed(x);
			}
			return new Node(DEFINE, sym, named(compile(p.cdr.car, p.cdr.line), sym));
		}

		case "set!":
			if (!(p instanceof Pair) || !(p.cdr instanceof Pair) || p.cdr.cdr !== NIL) {
				malformed(x);
			}
			return new Node(SET, check_name(p.car, x), compile(p.cdr.car, p.cdr.line));

		case "lambda":
			if (!(p instanceof Pair)) {
				malformed(x);
			}
			return compile_lambda("", p.car, p.cdr, x);

		case "begin":
			return seq(compile_each(p, x));

		case "let": {
			if (!(p instanceof Pair)) {
				malformed(x);
			}
			if (p.car instanceof Sym) {					// A named let: a loop, called like a function.
				let self = check_name(p.car, x);
				if (!(p.cdr instanceof Pair)) {
					malformed(x);
				}
				let {names, inits} = compile_bindings(p.cdr.car, x);
				return call(lambda(names, compile_body(p.cdr.cdr, x), self.name, self, body_names(p.cdr.cdr)), inits);
			}
			let {names, inits} = compile_bindings(p.car, x);
			return call(lambda(names, compile_body(p.cdr, x), "", null, body_names(p.cdr)), inits);
		}

		case "let*": {									// One let inside another, so each binding sees those before it.
			if (!(p instanceof Pair)) {
				malformed(x);
			}
			let {names, inits} = compile_bindings(p.car, x, false, true);
			let n = compile_body(p.cdr, x);
			let locals = body_names(p.cdr).filter(sym => !names.includes(sym));		// The body is the innermost let's; a name any of them binds is already there.
			for (let i = names.length - 1; i >= 0; i--) {
				n = call(lambda([names[i]], n, "", null, i === names.length - 1 ? locals : []), [inits[i]]);
			}
			return names.length > 0 ? n : call(lambda([], n, "", null, locals), []);
		}

		// Every name is there from the start, with no value, and is then given its value, in order,
		// just as if the body began by defining each. So a value can use the names before it, a
		// function among them can call any of the others (by the time it's called they all have
		// theirs), and reading one that comes later is an error, not a look at whatever has that name
		// outside. letrec and letrec* are the same here: Scheme lets a letrec be this generous.

		case "letrec":
		case "letrec*": {
			if (!(p instanceof Pair)) {
				malformed(x);
			}
			// The body is a scope of its own inside that one, as a let's is: what it defines is the body's,
			// and no value outside it, nor any function made there, sees those names.
			let {names, inits} = compile_bindings(p.car, x);
			let steps = names.map((sym, i) => new Node(SET, sym, inits[i]));
			let locals = body_names(p.cdr).filter(sym => !names.includes(sym));
			steps.push(call(lambda([], compile_body(p.cdr, x), "", null, locals), []));
			return call(lambda(names, seq(steps)), names.map(() => constant(NO_VALUE)));
		}

		case "cond": {									// Built from the last clause back, so a long cond is a chain of ifs.
			let clauses = [];
			let c = p;
			for (; c instanceof Pair; c = c.cdr) {
				clauses.push(c.car);
			}
			if (c !== NIL || clauses.some(clause => !(clause instanceof Pair))) {
				malformed(x);
			}
			let n = null;
			for (let i = clauses.length - 1; i >= 0; i--) {
				let test = clauses[i].car;
				let body = clauses[i].cdr;
				if (test === S.sym_else) {
					if (i !== clauses.length - 1) {
						fail(`In a cond, else has to come last: ${brief(x, 120)}`);
					}
					n = compile_body(body, x);
				} else if (body === NIL) {				// (test): the test's own value, if it's true.
					n = new Node(OR, [compile(test, clauses[i].line), n || constant(VOID)]);
				} else if (body.car === S.sym_arrow) {	// (test => f): f is called with the test's value.
					if (!(body.cdr instanceof Pair) || body.cdr.cdr !== NIL) {
						malformed(x);
					}
					let held = hidden_name("cond");
					let ref = () => new Node(REF, held);
					n = call(lambda([held], new Node(IF, ref(), call(compile(body.cdr.car, body.cdr.line), [ref()]), n)), [compile(test, clauses[i].line)]);
				} else {
					n = new Node(IF, compile(test, clauses[i].line), compile_body(body, x), n);
				}
			}
			return n || constant(VOID);
		}

		case "case": {
			if (!(p instanceof Pair)) {
				malformed(x);
			}
			let clauses = [];
			let c = p.cdr;
			for (; c instanceof Pair; c = c.cdr) {
				clauses.push(c.car);
			}
			if (c !== NIL || clauses.some(clause => !(clause instanceof Pair))) {
				malformed(x);
			}
			let held = hidden_name("case");
			let n = null;
			for (let i = clauses.length - 1; i >= 0; i--) {
				if (clauses[i].car === S.sym_else) {
					if (i !== clauses.length - 1) {
						fail(`In a case, else has to come last: ${brief(x, 120)}`);
					}
					n = compile_body(clauses[i].cdr, x);
					continue;
				}
				let choices = [];
				let d = clauses[i].car;
				for (; d instanceof Pair; d = d.cdr) {
					choices.push(d.car);
				}
				if (d !== NIL) {
					fail(`In a case, each clause starts with a list of the values it's for, like ((1 2 3) ...): ${brief(clauses[i], 120)}`);
				}
				n = new Node(IF, call(constant(CASE_MATCH), [new Node(REF, held), constant(choices)]), compile_body(clauses[i].cdr, x), n);
			}
			return call(lambda([held], n || constant(VOID)), [compile(p.car, p.line)]);
		}

		case "and":
		case "or": {
			let parts = compile_each(p, x);
			return parts.length === 0 ? constant(name === "and") : (parts.length === 1 ? parts[0] : new Node(name === "and" ? AND : OR, parts));
		}

		case "when":
		case "unless": {
			if (!(p instanceof Pair)) {
				malformed(x);
			}
			let test = compile(p.car, p.line);
			let body = seq(compile_each(p.cdr, x));
			return name === "when" ? new Node(IF, test, body, null) : new Node(IF, test, constant(VOID), body);
		}

		case "do": {									// (do ((name init step)...) (test result...) body...), as a function that calls itself.
			if (!(p instanceof Pair) || !(p.cdr instanceof Pair) || !(p.cdr.car instanceof Pair)) {
				malformed(x);
			}
			let {names, inits, steps} = compile_bindings(p.car, x, true);
			let self = hidden_name("do");
			let body = compile_each(p.cdr.cdr, x);
			body.push(call(new Node(REF, self), steps));
			let end = p.cdr.car;
			return call(lambda(names, new Node(IF, compile(end.car, end.line), seq(compile_each(end.cdr, x)), seq(body)), "do", self), inits);
		}

		case "assert": {
			let parts = compile_each(p, x);
			if (parts.length < 1 || parts.length > 2) {
				malformed(x);
			}
			return new Node(IF, parts[0], constant(VOID), call(constant(ASSERT_FAILED), [constant(p.car)].concat(parts.slice(1))));
		}

		case "import":
			return constant(VOID);						// Everything is already there, so a program that starts with one still runs.

		default:
			fail(`"${name}" can't be used here: ${brief(x, 120)}`);
	}
}

// `(a ,b ,@c): the list is built by calls to cons, except for the parts with nothing unquoted in
// them, which stay as they are.

function compile_quasi(x, level) {
	if (Array.isArray(x)) {							// Its items, as a list, then made a vector again: now, if nothing in it needs working out.
		let n = quasi_items(x, constant(NIL), level);
		return n.op === CONST ? constant(TO_VECTOR.fn([n.a])) : call(constant(TO_VECTOR), [n]);
	}
	if (!(x instanceof Pair)) {
		return constant(x);
	}
	if (x.car === S.sym_unquote || x.car === S.sym_quasiquote || x.car === S.sym_splice) {
		if (!quasi_form(x)) {
			malformed(x);
		}
		if (level === 1 && x.car === S.sym_unquote) {
			return compile(x.cdr.car, x.cdr.line);
		}
		if (level === 1 && x.car === S.sym_splice) {		// One that's an item of a list or a vector never gets here: see quasi_items.
			fail(`,@ puts the items of a list into the list or vector around it, so it can't stand alone or come after a dot: ${brief(x, 80)}`);
		}
		// Kept as written, with what's inside it one level further in or out. That's one item of
		// the list (unquote x) is, so at the level where it counts it can be a splice: `(a `(b ,,@c))
		let inside = level + (x.car === S.sym_quasiquote ? 1 : -1);
		return quasi_cons(constant(x.car), quasi_items([x.cdr.car], constant(NIL), inside));
	}
	let items = [];
	let p = x;
	let n;
	for (;; p = p.cdr) {
		if (!(p instanceof Pair) || (p !== x && quasi_form(p))) {		// The end; or a dotted tail, as (a . ,b) is (a unquote b). A vector there is gone into too.
			n = compile_quasi(p, level);
			break;
		}
		items.push(p.car);
	}
	return quasi_items(items, n, level);
}

function quasi_form(p) {						// (unquote x), (unquote-splicing x) or (quasiquote x): what ,x ,@x and `x are read as.
	return (p.car === S.sym_unquote || p.car === S.sym_splice || p.car === S.sym_quasiquote) && p.cdr instanceof Pair && p.cdr.cdr === NIL;
}

// The items of a list or a vector, in front of a tail. Only a list can be an unquote, being
// written (unquote x): in a vector, #(unquote x), those are two items like any others.

function quasi_items(items, n, level) {
	for (let i = items.length - 1; i >= 0; i--) {
		let item = items[i];
		if (level === 1 && item instanceof Pair && item.car === S.sym_splice) {
			if (!(item.cdr instanceof Pair) || item.cdr.cdr !== NIL) {
				malformed(item);
			}
			n = call(constant(SPLICE), [compile(item.cdr.car, item.cdr.line), n]);
		} else {
			n = quasi_cons(compile_quasi(item, level), n);
		}
	}
	return n;
}

function quasi_cons(a, b) {
	return a.op === CONST && b.op === CONST ? constant(new Pair(a.a, b.a)) : call(constant(CONS), [a, b]);
}

// ------------------------------------------------------------------------------------------------
// Evaluating.

// Something waiting for a value: an if for its test, a call for its next argument, and so on.

class Frame {
	constructor(node, env) {
		this.node = node;
		this.env = env;
		this.i = 0;								// How far along it is: which operand of a call, which node of a sequence.
		this.fn = null;							// For a call: the function, and the arguments so far.
		this.vals = null;
	}
}

const TAIL = Object.freeze({tail: true});		// From invoke: no value yet, carry on with S.tail_node in S.tail_env.

function push(stack, frame) {
	stack.push(frame);
	if (stack.length > LIMITS.depth) {
		fail(`Calls nested more than ${LIMITS.depth.toLocaleString("en-US")} deep, which is the limit. If the recursion wasn't endless, write the loop as a tail call (a named let or do, carrying the result along in an argument): that can run as long as it likes.`);
	}
}

function close(node, env) {
	if (node.self === null) {
		return new Lambda(node, env);
	}
	let inner = new Env(node.self, [null], env);
	let f = new Lambda(node, inner);
	inner.vals[0] = f;
	return f;
}

// The environment for a call. Takes the array of arguments as its own.

function bind(f, args) {
	let node = f.node;
	let n = node.b ? node.params - 1 : node.params;
	if (args.length < n || (args.length > n && !node.b)) {
		fail(`${node.name || "The function"} takes ${node.b ? "at least " : ""}${n} argument${n === 1 ? "" : "s"}, but was given ${args.length}.`);
	}
	if (node.b) {
		let rest = list_from(args.slice(n));
		args.length = n;
		args.push(rest);
	}
	if (node.a.length > node.params) {
		tick(node.a.length - node.params);			// The names the body defines: a slot each, made on every call.
		for (let i = node.params; i < node.a.length; i++) {
			args.push(NO_VALUE);
		}
	}
	return new Env(node.a, args, f.env);
}

function call_prim(f, args) {
	if (args.length < f.min || args.length > f.max) {
		let takes = f.min === f.max ? `${f.min}` : (f.max === Infinity ? `at least ${f.min}` : `${f.min} to ${f.max}`);
		fail(`${f.name} takes ${takes} argument${takes === "1" ? "" : "s"}, but was given ${args.length}.`);
	}
	return f.fn(args);
}

// Works through a call's operands, the function first, taking the simple ones (names and
// constants) as it goes. Returns the next one that needs evaluating, or null when all are in.
// Each argument costs a step, charged through tick whenever it stops, so that a call can't hold
// thousands of values it hasn't paid for while something inside it is evaluated.

function next_operand(f) {
	let node = f.node;
	let env = f.env;
	let args = node.b;
	let i = f.i;
	if (i === 0) {
		let fn = node.a;
		if (fn.op === REF) {
			f.fn = lookup(env, fn);
		} else if (fn.op === CONST) {
			f.fn = fn.a;
		} else {
			return fn;
		}
		i = 1;
	}
	let from = i;
	for (; i <= args.length; i++) {
		let a = args[i - 1];
		if (a.op === REF) {
			f.vals.push(lookup(env, a));
		} else if (a.op === CONST) {
			f.vals.push(a.a);
		} else {
			f.i = i;
			tick(i - from + 1);						// Those taken, and this one: paid before anything more is evaluated or kept.
			return a;
		}
	}
	f.i = i;
	tick(i - from);
	return null;
}

function lookup(env, ref) {
	let v = env.find(ref.a);
	if (v === undefined) {
		S.line = ref.line;
		unknown_name(ref.a, env);
	}
	return v;
}

// Makes a call. A built-in's value comes straight back; for one of the program's own functions,
// what comes back is TAIL, and exec carries on with its body, which is what makes a tail call cost
// no depth.

function invoke(fn, args, node) {
	while (fn === APPLY) {							// (apply f a b '(c d)) is made here too, so it's as good a tail call as any.
		if (args.length < 2) {
			fail(`apply takes at least 2 arguments, but was given ${args.length}.`);
		}
		tick(args.length);							// For the copy, which the list's own items don't cover.
		fn = args[0];
		args = args.slice(1, -1).concat(items_of(args[args.length - 1], "apply"));
	}
	if (fn instanceof Prim) {
		return call_prim(fn, args);
	}
	if (fn instanceof Lambda) {
		S.tail_env = bind(fn, args);
		S.tail_node = fn.node.c;
		return TAIL;
	}
	fail(`${brief(fn)} isn't a function, so it can't be called${node.src ? `: ${brief(node.src, 120)}` : "."}`);
}

// For built-ins that call a function they were given. This does nest in JavaScript's stack, once
// for each built-in inside another, so it has a limit of its own.

function apply_fn(f, args) {
	tick(1);
	if (!(f instanceof Lambda) && !(f instanceof Prim)) {
		fail(`${brief(f)} isn't a function, so it can't be called.`);
	}
	if (++S.callbacks > LIMITS.callbacks) {
		fail(`Built-in functions that call your functions (map, for-each, sort and the like) were nested more than ${LIMITS.callbacks} deep, which is the limit. Recursion through your own functions can go much deeper.`);
	}
	let line = S.line;
	let value = f instanceof Prim ? call_prim(f, args) : exec(f.node.c, bind(f, args));
	S.line = line;									// Back in the built-in, and so on its call's line, for anything it finds wrong from here.
	S.callbacks--;
	return value;
}

// Evaluates a node. Two loops take turns: the first works down into the node until something has
// a value, and the second hands that value up to whatever is waiting for it, which may then need
// another node evaluated. Frames it pushes sit above those of any exec this one is running inside
// (see apply_fn), and it returns when its own are all gone.

function exec(node, env) {

	let stack = S.stack;
	let base = stack.length;
	let value = VOID;

	for (;;) {

		down: for (;;) {
			tick(1);
			S.line = node.line;
			switch (node.op) {
				case CONST:
					value = node.a;
					break down;
				case REF:
					value = env.get(node.a);
					break down;
				case LAMBDA:
					value = close(node, env);
					break down;
				case CALL: {
					let f = new Frame(node, env);
					f.vals = [];
					let operand = next_operand(f);
					if (operand !== null) {
						push(stack, f);
						node = operand;
						continue down;
					}
					let result = invoke(f.fn, f.vals, node);
					if (result !== TAIL) {
						value = result;
						break down;
					}
					node = S.tail_node;
					env = S.tail_env;
					continue down;
				}
				case IF:
					push(stack, new Frame(node, env));
					node = node.a;
					continue down;
				case DEFINE:
				case SET:
					push(stack, new Frame(node, env));
					node = node.b;
					continue down;
				default: {								// SEQ, AND, OR
					let f = new Frame(node, env);
					f.i = 1;
					push(stack, f);
					node = node.a[0];
					continue down;
				}
			}
		}

		up: for (;;) {
			if (stack.length === base) {
				return value;
			}
			let f = stack[stack.length - 1];
			switch (f.node.op) {
				case IF:
					stack.pop();
					env = f.env;
					if (value !== false) {
						node = f.node.b;
						break up;
					}
					if (f.node.c !== null) {
						node = f.node.c;
						break up;
					}
					value = VOID;
					continue up;
				case DEFINE: {
					stack.pop();
					let scope = f.env;
					while (scope.names.length === 1 && scope.names[0].hidden) {
						scope = scope.parent;				// Past any scope the compiler made for itself: see compile_special.
					}
					scope.define(f.node.a, value);
					value = VOID;
					continue up;
				}
				case SET:
					stack.pop();
					S.line = f.node.line;				// Back at the set!, from wherever its value was worked out.
					f.env.set(f.node.a, value);
					value = VOID;
					continue up;
				case AND:
				case OR:
					if ((value === false) === (f.node.op === AND)) {	// Settled: and has met a false, or has met a true.
						stack.pop();
						continue up;
					}
					// Falls through: on to the next one.
				case SEQ:
					env = f.env;
					node = f.node.a[f.i++];
					if (f.i === f.node.a.length) {
						stack.pop();						// The last one takes this frame's place: a tail call, if it's a call.
					}
					break up;
				case CALL: {
					if (f.i === 0) {
						f.fn = value;
					} else {
						f.vals.push(value);
					}
					f.i++;
					S.line = f.node.line;
					let operand = next_operand(f);
					if (operand !== null) {
						node = operand;
						env = f.env;
						break up;
					}
					stack.pop();
					let result = invoke(f.fn, f.vals, f.node);
					if (result !== TAIL) {
						value = result;
						continue up;
					}
					node = S.tail_node;
					env = S.tail_env;
					break up;
				}
			}
		}
	}
}

// ------------------------------------------------------------------------------------------------
// Built-in functions. Each takes its arguments as one array (never spread, so no number of them
// can overflow anything), checks what it was given, and charges a step for each item it handles.

const PRIMS = new Map();

// What the compiler calls on: these can't be reached or redefined by name.

const CONS = new Prim("cons", 2, 2, (a) => new Pair(a[0], a[1]));
const SPLICE = new Prim(",@", 2, 2, (a) => list_from(items_of(a[0], ",@"), a[1]));
const TO_VECTOR = new Prim("vector", 1, 1, (a) => {
	let items = items_of(a[0], "vector");
	new_vector_size("A vector", items.length);
	return items;
});
const CASE_MATCH = new Prim("case", 2, 2, (a) => {
	tick(a[1].length);
	return a[1].includes(a[0]);
});
const ASSERT_FAILED = new Prim("assert", 1, 2, (a) => fail(`Assertion failed${a.length > 1 ? ` (${show(a[1], false, 200).text})` : ""}: ${brief(a[0], 200)}`));

function def(names, min, max, fn) {
	for (let name of names.split(" ")) {
		PRIMS.set(name, new Prim(name, min, max, fn));
	}
}

function need_string(who, x) {
	if (typeof x !== "string") {
		wrong(who, "a string", x);
	}
	return x;
}

function need_fn(who, x) {
	if (!(x instanceof Lambda) && !(x instanceof Prim)) {
		wrong(who, "a function", x);
	}
	return x;
}

function need_vector(who, x) {
	if (!Array.isArray(x)) {
		wrong(who, "a vector", x);
	}
	return x;
}

function need_hash(who, x) {
	if (!(x instanceof Hash)) {
		wrong(who, "a hash table", x);
	}
	return x;
}

function need_pair(who, x) {
	if (!(x instanceof Pair)) {
		wrong(who, x === NIL ? "a list with something in it" : "a pair", x);
	}
	return x;
}

// A whole number from min to max, for a count or a position.

function need_index(who, x, min, max, what = "a whole number") {
	if (!Number.isInteger(x) || x < min || x > max) {
		fail(max < min
			? `${who} was given ${brief(x)}, but there's nothing there to index.`
			: `${who} needs ${what} from ${min} to ${max}, but was given ${brief(x)}.`);
	}
	return x;
}

function check_length(n) {
	if (n > LIMITS.string) {
		fail(`A string grew past ${LIMITS.string.toLocaleString("en-US")} characters, which is the limit.`);
	}
}

function new_string(s) {
	check_length(s.length);
	tick(s.length >> 3);
	return s;
}

function join(parts, sep = "") {				// Checked before joining, so nothing over the limit is ever built.
	let n = Math.max(0, parts.length - 1) * sep.length;
	for (let s of parts) {
		n += s.length;
	}
	check_length(n);
	return new_string(parts.join(sep));
}

function new_vector_size(who, n) {
	if (!Number.isInteger(n) || n < 0 || n > LIMITS.vector) {
		fail(`${who} needs a size from 0 to ${LIMITS.vector.toLocaleString("en-US")}, but was given ${brief(n)}.`);
	}
	tick(n);
	return n;
}

// A value as display shows it (or as write does), to go into a string, which has to be all of
// it: if that's longer than a string can be, or nested deeper than the printer goes (where what's
// printed says "..."), it's an error, and never part of the value passed off as the whole. With a
// max, the first max characters are all that's wanted, and all that's worked out.

function display_text(v, write = false, max = null) {
	if (typeof v === "string" && !write) {
		return max === null ? v : v.slice(0, max);
	}
	let s = show(v, write, max === null ? LIMITS.string : max, true);
	if (s.deep) {
		fail(`${brief(v, 40)} is nested more than 50 deep, which is too deep to write out as a string.`);
	}
	if (s.cut && max === null) {
		fail(`${brief(v, 40)} comes to more than ${LIMITS.string.toLocaleString("en-US")} characters written out, which is the limit for a string.`);
	}
	return s.text;
}

// Numbers.

function fold_numbers(name, op, unit) {
	def(name, 0, Infinity, (a) => {
		if (a.length === 0) {
			return unit;
		}
		if (a.length === 1) {
			return name === "-" ? arith("-", 0, a[0]) : arith(op, unit, a[0]);
		}
		let r = a[0];
		for (let i = 1; i < a.length; i++) {
			r = arith(op, r, a[i]);
		}
		return r;
	});
}

fold_numbers("+", "+", 0);
fold_numbers("*", "*", 1);
fold_numbers("-", "-", 0);

def("/", 1, Infinity, (a) => {
	if (a.length === 1) {
		return divide(1, a[0]);
	}
	let r = a[0];
	for (let i = 1; i < a.length; i++) {
		r = divide(r, a[i]);
	}
	return r;
});

for (let [name, test] of [["=", (x, y) => x == y], ["<", (x, y) => x < y], [">", (x, y) => x > y], ["<=", (x, y) => x <= y], [">=", (x, y) => x >= y]]) {
	def(name, 1, Infinity, (a) => {
		for (let x of a) {
			if (!is_number(x)) {
				wrong(name, "numbers", x);
			}
		}
		for (let i = 0; i + 1 < a.length; i++) {
			if (!test(a[i], a[i + 1])) {
				return false;
			}
		}
		return true;
	});
}

def("quotient", 2, 2, (a) => int_op("quotient", a[0], a[1]));
def("remainder", 2, 2, (a) => int_op("remainder", a[0], a[1]));
def("modulo mod", 2, 2, (a) => int_op("modulo", a[0], a[1]));
def("expt", 2, 2, (a) => expt(a[0], a[1]));
def("expt-mod", 3, 3, (a) => expt_mod(a[0], a[1], a[2]));
def("sqrt", 1, 1, (a) => square_root(a[0]));
def("isqrt", 1, 1, (a) => isqrt(a[0]));
def("square", 1, 1, (a) => arith("*", a[0], a[0]));
def("gcd", 0, Infinity, (a) => a.reduce((x, y) => gcd(x, y), 0));
def("lcm", 0, Infinity, (a) => a.reduce((x, y) => {
	let g = gcd(x, y);
	let m = g == 0 ? 0 : arith("*", int_op("quotient", x, g), y);		// Divided first, so nothing on the way is bigger than the answer.
	return m < 0 ? arith("-", 0, m) : m;
}, 1));

def("abs", 1, 1, (a) => {
	if (!is_number(a[0])) {
		wrong("abs", "a number", a[0]);
	}
	return a[0] < 0 ? arith("-", 0, a[0]) : a[0];
});

for (let [name, pick] of [["min", (x, y) => x < y], ["max", (x, y) => x > y]]) {
	def(name, 1, Infinity, (a) => {
		let best = a[0];
		for (let x of a) {
			if (!is_number(x)) {
				wrong(name, "numbers", x);
			}
			if (pick(x, best)) {
				best = x;
			}
		}
		return best;
	});
}

for (let [names, fn] of [["floor", Math.floor], ["ceiling", Math.ceil], ["truncate", Math.trunc], ["round", round_even]]) {
	def(names, 1, 1, (a) => {
		if (!is_number(a[0])) {
			wrong(names, "a number", a[0]);
		}
		return typeof a[0] === "bigint" ? a[0] : fn(a[0]) + 0;
	});
}

function math_fn(name, fn, min = 1, max = 1) {
	def(name, min, max, (a) => {
		for (let x of a) {
			if (!is_number(x)) {
				wrong(name, "a number", x);
			}
		}
		return fn(...a.map(Number));
	});
}

math_fn("exp", Math.exp);
def("log", 1, 2, (a) => {
	for (let x of a) {
		if (!is_number(x)) {
			wrong("log", "a number", x);
		}
	}
	return a.length === 1 ? natural_log(a[0]) : natural_log(a[0]) / natural_log(a[1]);
});
math_fn("sin", Math.sin);
math_fn("cos", Math.cos);
math_fn("tan", Math.tan);
math_fn("asin", Math.asin);
math_fn("acos", Math.acos);
def("atan", 1, 2, (a) => {
	for (let v of a) {
		if (!is_number(v)) {
			wrong("atan", "a number", v);
		}
	}
	if (a.length === 1) {
		return Math.atan(Number(a[0]));
	}
	let [y, x] = a;
	if (typeof y !== "bigint" && typeof x !== "bigint") {
		return Math.atan2(y, x);
	}
	let past = (v) => typeof v === "bigint" && !Number.isFinite(Number(v));		// Too big to be a double.
	if ((past(y) || past(x)) && x != 0 && (typeof y === "bigint" || Number.isFinite(y)) && (typeof x === "bigint" || Number.isFinite(x))) {
		let angle = Math.atan(Number(divide(y, x)));		// From their ratio, which is an ordinary number even when they aren't.
		return x > 0 ? angle : angle + (y < 0 || Object.is(y, -0) ? -Math.PI : Math.PI);
	}
	let within = (v) => typeof v !== "bigint" ? v : (past(v) ? (v < 0n ? -1e308 : 1e308) : Number(v));		// One past a double's range is here beside an infinity or a NaN, where only its sign matters.
	return Math.atan2(within(y), within(x));
});
math_fn("exact->inexact inexact", (x) => x);

def("exact inexact->exact", 1, 1, (a) => {
	let x = a[0];
	if (typeof x === "bigint" || Number.isSafeInteger(x)) {
		return x;
	}
	if (!Number.isInteger(x)) {
		wrong("exact", "a whole number (there are no fractions here; round it first)", x);
	}
	return norm(BigInt(x));
});

def("number?", 1, 1, (a) => is_number(a[0]));
def("real? rational?", 1, 1, (a) => is_number(a[0]));
def("integer?", 1, 1, (a) => is_integer(a[0]));
def("exact?", 1, 1, (a) => is_exact(a[0]));
def("inexact?", 1, 1, (a) => is_number(a[0]) && !is_exact(a[0]));
def("nan?", 1, 1, (a) => Number.isNaN(a[0]));

for (let [name, test, want] of [
	["zero?", (x) => x == 0, "a number"], ["positive?", (x) => x > 0, "a number"], ["negative?", (x) => x < 0, "a number"],
	["even?", (x) => !is_odd(x), "a whole number"],
	["odd?", is_odd, "a whole number"],
]) {
	def(name, 1, 1, (a) => {
		if (want === "a number" ? !is_number(a[0]) : !is_integer(a[0])) {
			wrong(name, want, a[0]);
		}
		return test(a[0]);
	});
}

def("number->string", 1, 2, (a) => {
	if (!is_number(a[0])) {
		wrong("number->string", "a number", a[0]);
	}
	let radix = a.length > 1 ? need_radix("number->string", a[1]) : 10;
	if (radix === 10) {
		return fmt_num(a[0]);
	}
	if (!is_exact(a[0])) {
		wrong("number->string", "an exact whole number, for a base other than 10", a[0]);
	}
	let h = hex_len(a[0]);
	tick((h * h) >> 12);
	return a[0].toString(radix);
});

def("string->number", 1, 2, (a) => {
	let text = need_string("string->number", a[0]);
	let radix = a.length > 1 ? need_radix("string->number", a[1]) : 10;
	tick(Math.floor(text.length ** 2 / 4096) + (text.length >> 3));		// Not >>, which works in 32 bits: a long string's square doesn't fit.
	let n = radix === 10 ? parse_number(text) : parse_radix(text, radix);
	return n === null ? false : n;
});

def("random", 0, 1, (a) => {								// crypto.randomInt takes a range of up to 2^48 - 1.
	tick(2);
	if (a.length === 0) {
		return S.random_int(0, 2 ** 47) / 2 ** 47;
	}
	if (!Number.isInteger(a[0]) || a[0] < 1 || a[0] > 2 ** 47) {
		fail(`random needs a whole number from 1 to 2^47, but was given ${brief(a[0])}: (random 6) gives 0 to 5, and (random) gives a number from 0 up to 1.`);
	}
	return S.random_int(0, a[0]);
});

// Booleans, symbols and comparing.

def("not", 1, 1, (a) => a[0] === false);
def("eq? eqv?", 2, 2, (a) => same(a[0], a[1]));
def("equal?", 2, 2, (a) => is_equal(a[0], a[1]));
def("boolean?", 1, 1, (a) => typeof a[0] === "boolean");
def("symbol?", 1, 1, (a) => a[0] instanceof Sym);
def("procedure?", 1, 1, (a) => a[0] instanceof Lambda || a[0] instanceof Prim);
def("void", 0, Infinity, () => VOID);
def("identity", 1, 1, (a) => a[0]);
def("symbol->string", 1, 1, (a) => a[0] instanceof Sym ? a[0].name : wrong("symbol->string", "a symbol", a[0]));
def("string->symbol", 1, 1, (a) => intern(need_string("string->symbol", a[0])));

// Pairs and lists.

def("cons", 2, 2, (a) => new Pair(a[0], a[1]));
def("car first", 1, 1, (a) => need_pair("car", a[0]).car);
def("cdr rest", 1, 1, (a) => need_pair("cdr", a[0]).cdr);

for (let path of ["aa", "ad", "da", "dd", "aaa", "aad", "ada", "add", "daa", "dad", "dda", "ddd", "addd", "dddd"]) {
	let name = `c${path}r`;
	def(name, 1, 1, (a) => {
		let v = a[0];
		for (let i = path.length - 1; i >= 0; i--) {
			v = path[i] === "a" ? need_pair(name, v).car : need_pair(name, v).cdr;
		}
		return v;
	});
}

def("list", 0, Infinity, (a) => list_from(a));
def("pair?", 1, 1, (a) => a[0] instanceof Pair);
def("null? empty?", 1, 1, (a) => a[0] === NIL);

def("list?", 1, 1, (a) => {
	let p = a[0];
	let n = 0;
	for (; p instanceof Pair; p = p.cdr) {
		if (++n % CHECK_EVERY === 0) {
			tick(CHECK_EVERY);
		}
	}
	tick(n % CHECK_EVERY);
	return p === NIL;
});

def("length", 1, 1, (a) => items_of(a[0], "length").length);
def("reverse", 1, 1, (a) => list_from(items_of(a[0], "reverse").reverse()));
def("list-copy", 1, 1, (a) => list_from(items_of(a[0], "list-copy")));
def("last", 1, 1, (a) => {
	let items = items_of(need_pair("last", a[0]), "last");
	return items[items.length - 1];
});

def("append", 0, Infinity, (a) => {
	if (a.length === 0) {
		return NIL;
	}
	let result = a[a.length - 1];					// The last one is shared, not copied.
	for (let i = a.length - 2; i >= 0; i--) {
		result = list_from(items_of(a[i], "append"), result);
	}
	return result;
});

function drop(who, list, n) {
	let p = list;
	for (let i = 0; i < n; i++) {
		if (!(p instanceof Pair)) {
			fail(`${who} was asked for position ${n}, but the list has only ${i} item${i === 1 ? "" : "s"}.`);
		}
		p = p.cdr;
		if ((i + 1) % CHECK_EVERY === 0) {
			tick(CHECK_EVERY);
		}
	}
	tick(n % CHECK_EVERY);
	return p;
}

def("list-tail drop", 2, 2, (a) => drop("list-tail", a[0], need_index("list-tail", a[1], 0, Number.MAX_SAFE_INTEGER)));
def("list-ref", 2, 2, (a) => {
	let p = drop("list-ref", a[0], need_index("list-ref", a[1], 0, Number.MAX_SAFE_INTEGER));
	return p instanceof Pair ? p.car : fail(`list-ref was asked for position ${a[1]}, but the list has only ${a[1]} item${a[1] === 1 ? "" : "s"} (the first is position 0).`);
});
def("second", 1, 1, (a) => need_pair("second", drop("second", a[0], 1)).car);
def("third", 1, 1, (a) => need_pair("third", drop("third", a[0], 2)).car);

def("take", 2, 2, (a) => {
	let n = need_index("take", a[1], 0, Number.MAX_SAFE_INTEGER);
	let items = [];
	let p = a[0];
	for (let i = 0; i < n; i++, p = p.cdr) {
		if (!(p instanceof Pair)) {
			fail(`take was asked for ${n} items, but the list has only ${i}.`);
		}
		items.push(p.car);
		if (items.length % CHECK_EVERY === 0) {
			tick(CHECK_EVERY);
		}
	}
	tick(n % CHECK_EVERY);
	return list_from(items);
});

for (let [name, test] of [["memq memv", same], ["member", is_equal]]) {
	def(name, 2, 2, (a) => {
		for (let p = a[1]; p instanceof Pair; p = p.cdr) {
			tick(1);
			if (test(a[0], p.car)) {
				return p;
			}
		}
		return false;
	});
}

for (let [name, test] of [["assq assv", same], ["assoc", is_equal]]) {
	def(name, 2, 2, (a) => {
		for (let p = a[1]; p instanceof Pair; p = p.cdr) {
			tick(1);
			if (p.car instanceof Pair && test(a[0], p.car.car)) {
				return p.car;
			}
		}
		return false;
	});
}

// The lists a function is to go along together, as arrays, cut to the shortest.

function columns(who, lists) {
	let cols = lists.map(l => Array.isArray(l) ? l : items_of(l, who));
	tick(cols.length);
	let n = cols[0].length;
	for (let c of cols) {
		n = Math.min(n, c.length);
	}
	return {cols, n};
}

def("map", 2, Infinity, (a) => {
	let f = need_fn("map", a[0]);
	let {cols, n} = columns("map", a.slice(1));
	let out = [];
	for (let i = 0; i < n; i++) {
		tick(cols.length);
		out.push(apply_fn(f, cols.map(c => c[i])));
	}
	return list_from(out);
});

def("for-each", 2, Infinity, (a) => {
	let f = need_fn("for-each", a[0]);
	let {cols, n} = columns("for-each", a.slice(1));
	for (let i = 0; i < n; i++) {
		tick(cols.length);
		apply_fn(f, cols.map(c => c[i]));
	}
	return VOID;
});

def("append-map", 2, 2, (a) => {
	let f = need_fn("append-map", a[0]);
	let out = [];
	for (let x of items_of(a[1], "append-map")) {
		for (let y of items_of(apply_fn(f, [x]), "append-map")) {
			out.push(y);
		}
	}
	return list_from(out);
});

def("filter", 2, 2, (a) => {
	let f = need_fn("filter", a[0]);
	return list_from(items_of(a[1], "filter").filter(x => apply_fn(f, [x]) !== false));
});

def("remove", 2, 2, (a) => {
	let f = need_fn("remove", a[0]);
	return list_from(items_of(a[1], "remove").filter(x => apply_fn(f, [x]) === false));
});

def("delete", 2, 2, (a) => list_from(items_of(a[1], "delete").filter(x => !is_equal(a[0], x))));

def("delete-duplicates", 1, 1, (a) => {
	let seen = new Hash();
	let out = [];
	for (let x of items_of(a[0], "delete-duplicates")) {
		let key = hash_key(x);
		if (!seen.map.has(key)) {
			seen.map.set(key, true);
			out.push(x);
		}
	}
	return list_from(out);
});

// fold, fold-right and reduce call (f item so-far); fold-left calls (f so-far item). reduce
// starts from the first item, and gives its second argument only for an empty list.

def("fold foldl", 3, 3, (a) => {
	let f = need_fn("fold", a[0]);
	let acc = a[1];
	for (let x of items_of(a[2], "fold")) {
		acc = apply_fn(f, [x, acc]);
	}
	return acc;
});

def("fold-right foldr", 3, 3, (a) => {
	let f = need_fn("fold-right", a[0]);
	let acc = a[1];
	let items = items_of(a[2], "fold-right");
	for (let i = items.length - 1; i >= 0; i--) {
		acc = apply_fn(f, [items[i], acc]);
	}
	return acc;
});

def("fold-left", 3, 3, (a) => {
	let f = need_fn("fold-left", a[0]);
	let acc = a[1];
	for (let x of items_of(a[2], "fold-left")) {
		acc = apply_fn(f, [acc, x]);
	}
	return acc;
});

def("reduce", 3, 3, (a) => {
	let f = need_fn("reduce", a[0]);
	let items = items_of(a[2], "reduce");
	if (items.length === 0) {
		return a[1];
	}
	let acc = items[0];
	for (let i = 1; i < items.length; i++) {
		acc = apply_fn(f, [items[i], acc]);
	}
	return acc;
});

def("apply", 2, Infinity, (a) => {						// Reached only when apply is itself handed to a built-in: see invoke.
	let f = need_fn("apply", a[0]);
	tick(a.length);
	return apply_fn(f, a.slice(1, -1).concat(items_of(a[a.length - 1], "apply")));
});

const APPLY = PRIMS.get("apply");

def("any", 2, 2, (a) => {
	let f = need_fn("any", a[0]);
	for (let x of items_of(a[1], "any")) {
		let v = apply_fn(f, [x]);
		if (v !== false) {
			return v;
		}
	}
	return false;
});

def("every", 2, 2, (a) => {
	let f = need_fn("every", a[0]);
	let v = true;
	for (let x of items_of(a[1], "every")) {
		v = apply_fn(f, [x]);
		if (v === false) {
			return false;
		}
	}
	return v;
});

def("count", 2, 2, (a) => {
	let f = need_fn("count", a[0]);
	return items_of(a[1], "count").filter(x => apply_fn(f, [x]) !== false).length;
});

def("find", 2, 2, (a) => {
	let f = need_fn("find", a[0]);
	for (let x of items_of(a[1], "find")) {
		if (apply_fn(f, [x]) !== false) {
			return x;
		}
	}
	return false;
});

def("list-index", 2, 2, (a) => {
	let f = need_fn("list-index", a[0]);
	let i = items_of(a[1], "list-index").findIndex(x => apply_fn(f, [x]) !== false);
	return i < 0 ? false : i;
});

// (range n) is 0 to n-1; (range a b) is a to b-1; (range a b step) goes by step. Each term is
// (+ start (* i step)), as the program would work it out, and they're all of a kind: exact, at
// any size, when the start and the step are; otherwise every one a double, so that a sum which
// happens to come out whole is made the double nearest it. Left exact, it could sit out of order
// among its rounded neighbours, near a big number, and so on the wrong side of a range's end;
// as doubles, the terms never go back on themselves. Returns a function from i to the term.

function run_terms(start, step) {
	if (is_exact(start) && is_exact(step)) {
		return (i) => {
			if (i === 0) {
				return start;
			}
			let t = arith("+", start, arith("*", i, step));
			if (typeof t === "bigint") {
				tick(4);							// A big one is more work than the step each term costs.
			}
			return t;
		};
	}
	return (i) => {
		let t = i === 0 ? start : arith("+", start, arith("*", i, step));		// The first is the start itself, whatever the step: 0 times an infinite one isn't a number.
		return typeof t === "bigint" ? Number(t) : t;
	};
}

function number_run(who, start, count, step) {
	if (!Number.isInteger(count) || count < 0 || count > LIMITS.vector * 10) {
		fail(`${who} would make ${brief(count)} numbers; it can make from 0 to ${(LIMITS.vector * 10).toLocaleString("en-US")}.`);
	}
	let term = run_terms(start, step);
	let out = [];
	for (let i = 0; i < count; i++) {
		out.push(term(i));
		if (out.length % CHECK_EVERY === 0) {
			tick(CHECK_EVERY);						// A step for each, charged as it goes.
		}
	}
	tick(count % CHECK_EVERY);
	return list_from(out);
}

// How many terms a range has: those whose exact values are before the end, less any at the top
// that, as doubles, aren't. The first is worked out from all three as ratios of whole numbers,
// and is the answer when the terms are exact. Rounding can put a double on the other side of
// the end from its exact value (7 times 0.01 comes to 0.07, to the bit), and since the terms never
// go back, it's only the last ones that need asking. With an infinite step there's no ratio to
// take, and the terms are asked from the start.

function range_count(start, end, step) {
	let finite = (v) => typeof v === "bigint" || Number.isFinite(v);
	let term = run_terms(start, step);
	let before = (i) => step > 0 ? term(i) < end : term(i) > end;
	let n;
	if (finite(start) && finite(end) && finite(step)) {
		let size = (v) => typeof v === "bigint" ? hex_len(v) : (Number.isSafeInteger(v) ? 0 : 128);		// Nothing for small whole numbers, which is nearly every range.
		tick((size(start) + size(end) + size(step)) >> 3);
		let [sn, sd] = as_ratio(start);
		let [en, ed] = as_ratio(end);
		let [pn, pd] = as_ratio(step);
		let distance = (en * sd - sn * ed) * pd;		// (end - start) / step is distance / by.
		let by = ed * sd * pn;
		if (distance === 0n || (distance > 0n) !== (by > 0n)) {
			return 0;
		}
		let count = distance / by + (distance % by === 0n ? 0n : 1n);
		if (count > BigInt(LIMITS.vector * 10)) {
			return Number(count);					// Too many: number_run says so.
		}
		n = Number(count);
		if (is_exact(start) && is_exact(step)) {
			return n;								// The terms are exact, so that's how many.
		}
	} else {
		n = Math.max(0, Math.ceil((Number(end) - Number(start)) / Number(step)));
		if (!(n <= LIMITS.vector * 10)) {
			return n;								// Too many, or not a number: number_run says so.
		}
		while (n <= LIMITS.vector * 10 && before(n)) {
			n++;
		}
	}
	while (n > 0 && !before(n - 1)) {
		n--;
	}
	return n;
}

def("range", 1, 3, (a) => {
	for (let x of a) {
		if (!is_number(x)) {
			wrong("range", "numbers", x);
		}
	}
	let [start, end] = a.length === 1 ? [0, a[0]] : [a[0], a[1]];
	let step = a.length === 3 ? a[2] : 1;
	if (step == 0) {
		fail("range needs a step other than 0.");
	}
	return number_run("range", start, range_count(start, end, step), step);
});

def("iota", 1, 3, (a) => {
	for (let x of a) {
		if (!is_number(x)) {
			wrong("iota", "numbers", x);
		}
	}
	return number_run("iota", a.length > 1 ? a[1] : 0, a[0], a.length > 2 ? a[2] : 1);
});

// Stable, and written here so that a comparison that contradicts itself can't upset it.

function merge_sort(items, less) {
	let n = items.length;
	let src = items.slice();
	let dst = new Array(n);
	for (let width = 1; width < n; width *= 2) {
		for (let lo = 0; lo < n; lo += 2 * width) {
			let mid = Math.min(lo + width, n);
			let hi = Math.min(lo + 2 * width, n);
			let i = lo;
			let j = mid;
			let k = lo;
			while (i < mid && j < hi) {
				dst[k++] = less(src[j], src[i]) ? src[j++] : src[i++];
			}
			while (i < mid) {
				dst[k++] = src[i++];
			}
			while (j < hi) {
				dst[k++] = src[j++];
			}
		}
		[src, dst] = [dst, src];
	}
	return src;
}

function default_less(x, y) {
	tick(1);
	if (is_number(x) && is_number(y)) {
		return x < y;
	}
	if (typeof x === "string" && typeof y === "string") {
		tick(Math.min(x.length, y.length) >> 8);		// As far as they're alike, which may be all the way.
		return x < y;
	}
	fail(`sort can order numbers or strings by itself; for ${brief(x, 30)} and ${brief(y, 30)}, give it a function that says which comes first: (sort items less?).`);
}

def("sort list-sort", 1, 2, (a) => {
	let [seq, f] = a.length === 2 && (a[0] instanceof Lambda || a[0] instanceof Prim) ? [a[1], a[0]] : [a[0], a[1]];
	let less = f === undefined ? default_less : (need_fn("sort", f), (x, y) => apply_fn(f, [x, y]) !== false);
	if (Array.isArray(seq)) {
		tick(seq.length);
		return merge_sort(seq, less);
	}
	return list_from(merge_sort(items_of(seq, "sort"), less));
});

def("shuffle", 1, 1, (a) => {
	let items = items_of(a[0], "shuffle");
	tick(items.length * 2);
	for (let i = items.length - 1; i > 0; i--) {				// Fisher-Yates.
		let j = S.random_int(0, i + 1);
		[items[i], items[j]] = [items[j], items[i]];
	}
	return list_from(items);
});

// Vectors.

def("vector", 0, Infinity, (a) => a.slice(0, new_vector_size("vector", a.length)));
def("make-vector", 1, 2, (a) => new Array(new_vector_size("make-vector", a[0])).fill(a.length > 1 ? a[1] : 0));
def("vector?", 1, 1, (a) => Array.isArray(a[0]));
def("vector-length", 1, 1, (a) => need_vector("vector-length", a[0]).length);
def("vector-ref", 2, 2, (a) => need_vector("vector-ref", a[0])[need_index("vector-ref", a[1], 0, a[0].length - 1, "a position")]);
def("vector-set!", 3, 3, (a) => {
	need_vector("vector-set!", a[0])[need_index("vector-set!", a[1], 0, a[0].length - 1, "a position")] = a[2];
	return VOID;
});
def("vector-fill!", 2, 2, (a) => {
	tick(need_vector("vector-fill!", a[0]).length);
	a[0].fill(a[1]);
	return VOID;
});
def("vector->list", 1, 1, (a) => {
	tick(need_vector("vector->list", a[0]).length);
	return list_from(a[0]);
});
def("list->vector", 1, 1, (a) => {
	let items = items_of(a[0], "list->vector");
	new_vector_size("list->vector", items.length);
	return items;
});
def("vector-copy", 1, 3, (a) => {
	let v = need_vector("vector-copy", a[0]);
	let start = a.length > 1 ? need_index("vector-copy", a[1], 0, v.length) : 0;
	let end = a.length > 2 ? need_index("vector-copy", a[2], start, v.length) : v.length;
	tick(end - start);
	return v.slice(start, end);
});
def("vector-map", 2, 2, (a) => {
	let f = need_fn("vector-map", a[0]);
	let v = need_vector("vector-map", a[1]).slice();
	tick(v.length);
	return v.map(x => apply_fn(f, [x]));
});
def("vector-for-each", 2, 2, (a) => {
	let f = need_fn("vector-for-each", a[0]);
	for (let x of need_vector("vector-for-each", a[1]).slice()) {
		apply_fn(f, [x]);
	}
	return VOID;
});

// Strings. Positions and lengths count UTF-16 units, as JavaScript does, so they cost nothing to
// find: a character outside the basic plane (most emoji) takes two positions, and string-ref
// gives the whole character at either. string->list and string-for-each go by whole characters.
// substring can still cut one in half; whatever leaves a run is made well-formed (see run_lisp).

function is_char(x) {
	return typeof x === "string" && (x.length === 1 || (x.length === 2 && x.codePointAt(0) > 0xffff));
}

function need_char(who, x) {
	if (!is_char(x)) {
		wrong(who, "a single character", x);
	}
	return x;
}

def("string?", 1, 1, (a) => typeof a[0] === "string");
def("char?", 1, 1, (a) => is_char(a[0]));
def("string-length", 1, 1, (a) => need_string("string-length", a[0]).length);
def("string-ref", 2, 2, (a) => {
	let s = need_string("string-ref", a[0]);
	let i = need_index("string-ref", a[1], 0, s.length - 1, "a position");
	let c = s.charCodeAt(i);
	if (c >= 0xdc00 && c <= 0xdfff && i > 0 && s.codePointAt(i - 1) > 0xffff) {
		i--;										// The second position of a character that takes two: the same character.
	}
	return String.fromCodePoint(s.codePointAt(i));
});
def("substring", 2, 3, (a) => {
	let s = need_string("substring", a[0]);
	let start = need_index("substring", a[1], 0, s.length, "a start");
	let end = a.length > 2 ? need_index("substring", a[2], start, s.length, "an end") : s.length;
	return new_string(s.slice(start, end));
});
def("string-append", 0, Infinity, (a) => join(a.map(s => need_string("string-append", s))));
def("string", 0, Infinity, (a) => {						// Anything, joined as display would show it: (string "n = " 5).
	let parts = [];
	let length = 0;
	for (let v of a) {
		let text = display_text(v);
		length += text.length;
		check_length(length);
		tick(text.length >> 3);
		parts.push(text);
	}
	return new_string(parts.join(""));
});
def("make-string", 1, 2, (a) => {
	let ch = a.length > 1 ? need_char("make-string", a[1]) : " ";
	let n = need_index("make-string", a[0], 0, Math.floor(LIMITS.string / ch.length), "a length");
	return new_string(ch.repeat(n));
});
def("string-copy", 1, 1, (a) => need_string("string-copy", a[0]));
def("string-upcase char-upcase", 1, 1, (a) => new_string(need_string("string-upcase", a[0]).toUpperCase()));
def("string-downcase char-downcase", 1, 1, (a) => new_string(need_string("string-downcase", a[0]).toLowerCase()));
def("string-trim", 1, 1, (a) => new_string(need_string("string-trim", a[0]).trim()));
def("string-reverse", 1, 1, (a) => {
	tick(need_string("string-reverse", a[0]).length);
	return new_string([...a[0]].reverse().join(""));
});

for (let [suffix, test] of [["=?", (x, y) => x === y], ["<?", (x, y) => x < y], [">?", (x, y) => x > y], ["<=?", (x, y) => x <= y], [">=?", (x, y) => x >= y]]) {
	for (let [prefix, fold] of [["", false], ["-ci", true]]) {
		let name = `string${prefix}${suffix}`;
		def(`${name} char${prefix}${suffix}`, 1, Infinity, (a) => {
			let items = a.map(s => {
				tick(need_string(name, s).length >> 3);
				return fold ? s.toLowerCase() : s;
			});
			for (let i = 0; i + 1 < items.length; i++) {
				if (!test(items[i], items[i + 1])) {
					return false;
				}
			}
			return true;
		});
	}
}

def("string->list", 1, 1, (a) => {
	tick(need_string("string->list", a[0]).length);
	return list_from([...a[0]]);
});
def("list->string", 1, 1, (a) => {
	return join(items_of(a[0], "list->string").map(s => need_string("list->string", s)));
});
def("string-for-each", 2, 2, (a) => {
	let f = need_fn("string-for-each", a[0]);
	for (let c of need_string("string-for-each", a[1])) {
		apply_fn(f, [c]);
	}
	return VOID;
});
def("string-index", 2, 2, (a) => {
	let s = need_string("string-index", a[0]);
	tick(s.length >> 3);
	let i = s.indexOf(need_string("string-index", a[1]));
	return i < 0 ? false : i;
});
def("string-contains", 2, 2, (a) => {
	let s = need_string("string-contains", a[0]);
	tick(s.length >> 3);
	let i = s.indexOf(need_string("string-contains", a[1]));
	return i < 0 ? false : i;
});
def("string-prefix?", 2, 2, (a) => {
	let s = need_string("string-prefix?", a[1]);
	tick(need_string("string-prefix?", a[0]).length >> 5);
	return s.startsWith(a[0]);
});
def("string-suffix?", 2, 2, (a) => {
	let s = need_string("string-suffix?", a[1]);
	tick(need_string("string-suffix?", a[0]).length >> 5);
	return s.endsWith(a[0]);
});
def("string-split", 1, 2, (a) => {
	let s = need_string("string-split", a[0]);
	tick(s.length >> 3);
	let parts;
	if (a.length === 1) {
		parts = s.trim() === "" ? [] : s.trim().split(/\s+/);
	} else {
		let sep = need_string("string-split", a[1]);
		parts = sep === "" ? [...s] : s.split(sep);
	}
	tick(parts.length);
	return list_from(parts);
});
def("string-join", 1, 2, (a) => {
	let sep = a.length > 1 ? need_string("string-join", a[1]) : " ";
	return join(items_of(a[0], "string-join").map(s => need_string("string-join", s)), sep);
});
def("string-replace", 3, 3, (a) => {
	let s = need_string("string-replace", a[0]);
	let from = need_string("string-replace", a[1]);
	let to = need_string("string-replace", a[2]);
	if (from === "") {
		fail("string-replace needs something to look for: its second argument was the empty string.");
	}
	tick(s.length >> 3);
	let parts = s.split(from);
	tick(parts.length);
	return join(parts, to);
});
for (let [name, left] of [["string-pad-left", true], ["string-pad-right", false]]) {
	def(name, 2, 3, (a) => {
		let n = need_index(name, a[1], 0, LIMITS.string, "a width");
		let ch = a.length > 2 ? need_char(name, a[2]) : " ";
		let s = left ? display_text(a[0]) : display_text(a[0], false, n);		// The end of it needs the whole; the start doesn't.
		return new_string(left ? s.slice(Math.max(0, s.length - n)).padStart(n, ch) : s.padEnd(n, ch));
	});
}
def("char->integer", 1, 1, (a) => need_char("char->integer", a[0]).codePointAt(0));
def("integer->char", 1, 1, (a) => valid_code_point(a[0]) ? String.fromCodePoint(a[0]) : wrong("integer->char", "a character's number", a[0]));
for (let [name, re] of [["char-alphabetic?", /^\p{L}$/u], ["char-numeric?", /^\p{Nd}$/u], ["char-whitespace?", /^\s$/u], ["char-upper-case?", /^\p{Lu}$/u], ["char-lower-case?", /^\p{Ll}$/u]]) {
	def(name, 1, 1, (a) => re.test(need_char(name, a[0])));
}

// Hash tables, under Racket's names and SRFI 69's.

def("make-hash make-hash-table make-equal-hashtable", 0, 0, () => new Hash());
def("hash? hash-table?", 1, 1, (a) => a[0] instanceof Hash);
def("hash-set! hash-table-set!", 3, 3, (a) => {
	let map = need_hash("hash-set!", a[0]).map;
	let key = hash_key(a[1]);
	let entry = map.get(key);
	if (entry) {
		entry[1] = a[2];
	} else {
		map.set(key, [key_copy(a[1]), a[2]]);
	}
	return VOID;
});

// With no entry: the default. Under Racket's names, and SRFI 69's hash-table-ref and
// hash-table-update!, a default that's a function is called for the value, as theirs is, if it
// can be called with no arguments, whether it's one of the program's or a built-in, like list;
// one that needs arguments is the default itself. Under SRFI 69's /default names the default is
// always the value itself, as it is there: the way to have a function for a default.

function hash_default(who, a, at, call) {
	if (a.length <= at) {
		fail(`${who}: there's no entry for ${brief(a[1])}. Give a default as a last argument to get that back instead.`);
	}
	let d = a[at];
	let callable = call && (d instanceof Lambda ? d.node.params === (d.node.b ? 1 : 0) : d instanceof Prim && d.min === 0);
	return callable ? apply_fn(d, []) : d;
}

for (let [names, call] of [["hash-ref hash-table-ref", true], ["hash-table-ref/default", false]]) {
	def(names, 2, 3, (a) => {
		let entry = need_hash("hash-ref", a[0]).map.get(hash_key(a[1]));
		return entry ? entry[1] : hash_default("hash-ref", a, 2, call);
	});
}
for (let [names, call] of [["hash-update! hash-table-update!", true], ["hash-table-update!/default", false]]) {
	def(names, 3, 4, (a) => {
		let h = need_hash("hash-update!", a[0]);
		let f = need_fn("hash-update!", a[2]);
		let key = hash_key(a[1]);
		let entry = h.map.get(key);
		let kept = entry ? entry[0] : key_copy(a[1]);		// Now, as hash_key saw it: the functions about to be called could change it.
		let value = apply_fn(f, [entry ? entry[1] : hash_default("hash-update!", a, 3, call)]);
		h.map.set(key, [kept, value]);
		return VOID;
	});
}
def("hash-has-key? hash-table-exists? hash-table-contains?", 2, 2, (a) => need_hash("hash-has-key?", a[0]).map.has(hash_key(a[1])));
def("hash-remove! hash-table-delete!", 2, 2, (a) => {
	need_hash("hash-remove!", a[0]).map.delete(hash_key(a[1]));
	return VOID;
});
def("hash-clear! hash-table-clear!", 1, 1, (a) => {
	need_hash("hash-clear!", a[0]).map.clear();
	return VOID;
});
def("hash-count hash-table-count hash-table-size", 1, 1, (a) => need_hash("hash-count", a[0]).map.size);

function hash_entries(who, h) {
	tick(need_hash(who, h).map.size);
	return [...h.map.values()];
}

// A key is handed out as a copy, like the one kept: a vector in it is the program's to change,
// and the table's own must stay as it was filed.

def("hash-keys hash-table-keys", 1, 1, (a) => list_from(hash_entries("hash-keys", a[0]).map(e => key_copy(e[0]))));
def("hash-values hash-table-values", 1, 1, (a) => list_from(hash_entries("hash-values", a[0]).map(e => e[1])));
def("hash->list hash-table->alist", 1, 1, (a) => list_from(hash_entries("hash->list", a[0]).map(e => new Pair(key_copy(e[0]), e[1]))));
def("hash-for-each hash-table-walk", 2, 2, (a) => {
	let f = need_fn("hash-for-each", a[1]);
	for (let [key, value] of hash_entries("hash-for-each", a[0])) {
		apply_fn(f, [key_copy(key), value]);
	}
	return VOID;
});

// Printing and errors.

def("display", 1, 1, (a) => {
	emit_value(a[0], false);
	return VOID;
});
def("write", 1, 1, (a) => {
	emit_value(a[0], true);
	return VOID;
});
def("newline", 0, 0, () => {
	emit("\n");
	return VOID;
});
def("print displayln println", 0, Infinity, (a) => {		// Each argument as display shows it, with spaces between, then a new line.
	a.forEach((v, i) => {
		if (i > 0) {
			emit(" ");
		}
		emit_value(v, false);
	});
	emit("\n");
	return VOID;
});

// ~a as display shows it, ~s as write does, ~% or ~n a new line, ~~ a tilde.

function format(who, a) {
	if (a.length === 0) {
		fail(`${who} needs a template: a string, with ~a where each value goes.`);
	}
	let template = need_string(who, a[0]);
	let next = 1;
	let out = [];
	let length = 0;
	let i = 0;
	while (i < template.length) {
		let c = template[i++];
		let piece = c;
		if (c === "~") {
			let d = (template[i++] || "").toLowerCase();
			if (d === "a" || d === "s" || d === "d") {
				if (next >= a.length) {
					fail(`${who}: "${template.slice(0, 60)}" asks for more values than it was given.`);
				}
				piece = display_text(a[next++], d === "s");
			} else if (d === "%" || d === "n") {
				piece = "\n";
			} else if (d === "~") {
				piece = "~";
			} else {
				fail(`${who}: unknown directive ~${d}. There are ~a (as display shows it), ~s (as write does), ~% (a new line) and ~~.`);
			}
		}
		length += piece.length;
		check_length(length);
		out.push(piece);
	}
	if (next < a.length) {
		fail(`${who}: "${template.slice(0, 60)}" was given more values than it asks for.`);
	}
	tick(out.length);
	return new_string(out.join(""));
}

def("format", 1, Infinity, (a) => {						// (format "~a" x) gives a string, as (format #f ...) does; (format #t ...) prints.
	if (typeof a[0] !== "boolean") {
		return format("format", a);
	}
	let text = format("format", a.slice(1));
	if (a[0] === false) {
		return text;
	}
	emit(text);
	return VOID;
});
def("printf", 1, Infinity, (a) => {
	emit(format("printf", a));
	return VOID;
});

def("error", 0, Infinity, (a) => {
	let parts = [];
	let length = 0;
	for (let i = 0; i < a.length && length < LIMITS.value; i++) {
		let text = show(a[i], i > 0, 300).text;
		length += text.length + 1;
		parts.push(text);
	}
	fail(`The program raised an error: ${clip(parts.join(" "), LIMITS.value) || "(no message)"}`);
});

def("help", 0, 0, () => {
	emit(`Special forms: ${[...SPECIAL].filter(n => !["unquote", "unquote-splicing", "else", "=>", "import"].includes(n)).join(" ")}\nFunctions: ${[...PRIMS.keys()].join(" ")}\nAlso: pi.\n`);
	return VOID;
});

// ------------------------------------------------------------------------------------------------

function count_lines(code) {					// From the first line, blank or not, to the last with anything on it: as errors number them.
	return code.trimEnd().split("\n").length;
}

// Runs a program. Never throws: returns
//   {ok: true, output, output_cut, value, value_cut, steps, checks}		value is null if the last expression gave none
//   {ok: false, error, line, source, output, output_cut, steps, checks, bug}
// line is 0 if unknown, and source says which text it's a line of: "file" or "code". bug means
// the fault was the interpreter's own.
//
// opts.file, {name, text}, is a program to run first, in the same run: what it defines is there
// for the code, which is then optional. opts.random_int, max_steps and seconds are for tests.

// Text on its way out of a run, well-formed: half of a two-unit character (which substring can
// make) becomes the replacement character, since such text can't be sent to an API.

function sound(text) {
	return text.isWellFormed() ? text : text.toWellFormed();
}

const CODE_LINES = 1000000;					// With a file, the code's lines are numbered from here: more than any file has.

function run_lisp(code, opts = {}) {

	let file = opts.file || null;
	let no_run = (error) => ({ok: false, error, line: 0, source: null, output: "", output_cut: false, steps: 0, checks: 0, bug: false});
	let too_long = (what, n, max) => no_run(`${what} is too long (${n.toLocaleString("en-US")} characters; at most ${max.toLocaleString("en-US")}).`);

	if (file && (code === undefined || code === null || (typeof code === "string" && !code.trim()))) {
		code = null;
	} else if (typeof code !== "string" || !code.trim()) {
		return no_run(file ? "code must be a string: what to run after the file." : "code must be a non-empty string: the program to run.");
	}
	if (code !== null && code.length > LIMITS.code) {
		return too_long(file ? "The code" : "The program", code.length, LIMITS.code);
	}
	if (file && file.text.length > LIMITS.file) {
		return too_long(file.name, file.text.length, LIMITS.file);
	}

	let outer = S;
	let max_steps = opts.max_steps || LIMITS.steps;
	let run = {
		steps: 0,
		max_steps: max_steps,
		check_at: Math.min(max_steps + 1, CHECK_EVERY),
		checks: 0,								// How many times the clock and the memory have been looked at, for tests.
		deadline: Date.now() + (opts.seconds || LIMITS.seconds) * 1000,
		heap_limit: v8.getHeapStatistics().used_heap_size + LIMITS.megabytes * 1024 * 1024,
		stack: [],
		callbacks: 0,
		line: 0,
		reading: null,							// "file" or "code" while that text is being read, for an error in it.
		out: [],
		out_len: 0,
		out_cut: false,
		symbols: new Map(),
		random_int: opts.random_int || crypto.randomInt,
	};
	S = run;

	try {
		run.sym_else = intern("else");
		run.sym_arrow = intern("=>");
		run.sym_unquote = intern("unquote");
		run.sym_quasiquote = intern("quasiquote");
		run.sym_splice = intern("unquote-splicing");

		let forms = [];
		if (file) {
			run.reading = "file";
			forms = read_program(file.text.replaceAll("\r\n", "\n"));
		}
		if (code !== null) {
			run.reading = "code";
			forms = forms.concat(read_program(code.replaceAll("\r\n", "\n"), file ? CODE_LINES : 0));
		}
		run.reading = null;
		if (forms.length === 0) {
			fail(file && code === null ? `${file.name} has no program in it.` : "The program has nothing in it but comments.");
		}

		let nodes = forms.map(f => compile(f.form, f.line));		// All of it first, so nothing runs if any of it is malformed.
		run.line = 0;

		let env = new Env([], [], null);
		for (let [name, prim] of PRIMS) {
			env.define(intern(name), prim);
		}
		env.define(intern("pi"), Math.PI);
		env.define(intern("true"), true);
		env.define(intern("false"), false);

		let value = VOID;
		for (let node of nodes) {
			value = exec(node, env);
		}
		let shown = value === VOID ? null : show(value, true, LIMITS.value);
		check_limits();							// Once more, for whatever the last steps and showing the value added.
		return {ok: true, output: sound(run.out.join("")), output_cut: run.out_cut, value: shown ? sound(shown.text) : null, value_cut: shown ? shown.cut : false, steps: run.steps, checks: run.checks};

	} catch (error) {
		let message;
		let bug = false;
		if (error instanceof LispError) {
			message = error.message;
		} else if (error instanceof RangeError && /call stack/i.test(error.message)) {
			message = "Something in the program nests too deeply.";		// A backstop: the limits above should always come first.
		} else if (error instanceof RangeError && /BigInt|string length|array length/i.test(error.message)) {
			message = "Something grew too large to hold.";
		} else {
			message = "The interpreter itself failed, which is a fault in the room and not in your program. The host can see what happened.";
			bug = String(error?.stack || error);
		}
		let in_code = !file || run.line > CODE_LINES;
		let source = run.reading || (run.line > 0 ? (in_code ? "code" : "file") : null);
		if (message.length > LIMITS.error) {		// Whatever a message quotes, it can't be longer than this.
			message = `${clip(message, LIMITS.error)}... (the message is cut off there)`;
		}
		return {ok: false, error: sound(message), line: file && in_code && run.line > 0 ? run.line - CODE_LINES : run.line, source,
			output: sound(run.out.join("")), output_cut: run.out_cut, steps: run.steps, checks: run.checks, bug};
	} finally {
		S = outer;
	}
}

module.exports = {run_lisp, count_lines, clip, LIMITS, FUNCTION_NAMES: [...PRIMS.keys()], SPECIAL_FORMS: [...SPECIAL]};

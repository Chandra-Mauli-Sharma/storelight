Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
// \0rolldown/runtime.js
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __copyProps = (to, from, except, desc) => {
	if (from && typeof from === "object" || typeof from === "function") for (var keys = __getOwnPropNames(from), i = 0, n = keys.length, key; i < n; i++) {
		key = keys[i];
		if (!__hasOwnProp.call(to, key) && key !== except) __defProp(to, key, {
			get: ((k) => from[k]).bind(null, key),
			enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable
		});
	}
	return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(isNodeMode || !mod || !mod.__esModule || !__hasOwnProp.call(mod, "default") ? __defProp(target, "default", {
	value: mod,
	enumerable: true
}) : target, mod));
let vscode = require("vscode");
vscode = __toESM(vscode);
// ../src/shared/blocks.ts
/** Scripts of BigQuery, Snowflake and Trino, whose servers keep nothing between two requests and have blocks of statements. */
const word$1 = (t) => t?.kind === "word" ? t.text.toUpperCase() : "";
const LOOPS = /* @__PURE__ */ new Set([
	"IF",
	"LOOP",
	"WHILE",
	"REPEAT",
	"FOR"
]);
/**
* Splits a script into statements. Whatever a later statement could use, such as a variable, a temporary table
* or a transaction, makes the rest of the script one request. `holds` tells that from the first words.
*/
function splitBlocks(script, engine, holds) {
	const tokens = tokenize(script, engine).filter((t) => t.kind !== "comment");
	const snow = engine === "snowflake";
	const out = [];
	const add = (from, to) => {
		const [first, last] = [tokens[from], tokens[to - 1]];
		if (first && last && from < to) out.push({
			sql: script.slice(first.start, last.end),
			start: first.start,
			end: last.end
		});
	};
	/** What is open: a block of statements, or a CASE inside an expression. */
	const open = [];
	let from = 0;
	/** How many are open where the variables of a block are named, before its BEGIN. */
	let declared = 0;
	let starts = true;
	for (const [i, t] of tokens.entries()) {
		const w = word$1(t);
		if (t.kind === "semicolon") {
			if (!open.length) {
				add(from, i);
				from = i + 1;
			}
			starts = true;
			continue;
		}
		if (from === i && holds(tokens.slice(i, i + 5).map(word$1))) {
			let end = tokens.length;
			while (end > i && tokens[end - 1].kind === "semicolon") end--;
			add(i, end);
			return out;
		}
		const began = starts;
		starts = false;
		if (word$1(tokens[i - 1]) === "END" && (LOOPS.has(w) || w === "CASE")) continue;
		if (w === "END") open.pop();
		else if (snow && w === "DECLARE" && t.depth === 0 && (began || word$1(tokens[i - 1]) === "AS")) {
			open.push("block");
			declared = open.length;
			starts = true;
		} else if (snow && w === "BEGIN" && declared && declared === open.length) {
			declared = 0;
			starts = true;
		} else if (snow && w === "BEGIN" && (!tokens[i + 1] || tokens[i + 1].kind === "semicolon" || /^(?:TRANSACTION|WORK|NAME)$/.test(word$1(tokens[i + 1])))) continue;
		else if (w === "CASE") open.push(began ? "block" : "case");
		else if (w === "BEGIN" && t.depth === 0 && (began || ["CREATE", "WITH"].includes(word$1(tokens[from])))) {
			open.push("block");
			starts = true;
		} else if (began && LOOPS.has(w)) {
			open.push("block");
			starts = w === "LOOP" || w === "REPEAT";
		} else if (w === "THEN" || w === "ELSE" || w === "DO") starts = open.at(-1) === "block";
		else if (t.text === ":" && open.length === 0) starts = true;
	}
	let end = tokens.length;
	while (end > from && tokens[end - 1].kind === "semicolon") end--;
	add(from, end);
	return out;
}
// ../src/shared/bigquery.ts
const splitBigquery = (script) => splitBlocks(script, "bigquery", holdsOn);
/** Whether what follows this start needs what it makes. */
function holdsOn(words) {
	const [first, second = ""] = words;
	if (first === "DECLARE" || first === "SET") return true;
	if (first === "BEGIN") return second === "TRANSACTION" || second === "";
	if (first !== "CREATE") return false;
	const rest = second === "OR" ? words.slice(3) : words.slice(1);
	return /^TEMP(?:ORARY)?$/.test(rest[0] ?? "") || rest[0] === "AGGREGATE" && /^TEMP/.test(rest[1] ?? "");
}
const BEGINS_BLOCK = (words) => words[0] === "BEGIN" && Boolean(words[1]) && words[1] !== "TRANSACTION" && words[1] !== "WORK" && words[1] !== "NAME";
/** Whether what follows this start needs what it makes, because the server keeps nothing between two requests. */
function snowflakeHolds(words) {
	const [first, second = ""] = words;
	if (first === "SET" || first === "UNSET") return true;
	if (first === "ALTER") return second === "SESSION";
	if (first === "BEGIN") return !BEGINS_BLOCK(words);
	if (first === "START") return second === "TRANSACTION";
	if (first !== "CREATE") return false;
	const rest = second === "OR" ? words.slice(3) : words.slice(1);
	return /^(?:TEMP|TEMPORARY|VOLATILE)$/.test(rest[0] ?? "") || /^(?:LOCAL|GLOBAL)$/.test(rest[0] ?? "") && /^TEMP/.test(rest[1] ?? "");
}
const splitSnowflake = (script) => splitBlocks(script, "snowflake", snowflakeHolds);
// ../src/shared/elastic.ts
const METHOD = /^(GET|POST|PUT|DELETE|HEAD|PATCH)\s+(\S+)/i;
const SQL_START = /^(?:SELECT|SHOW|DESCRIBE|DESC|SYS)\b/i;
const ESQL_START = /^(?:FROM|ROW|TS)\b/i;
/** Where the text, comment or character that starts at `i` ends. Triple quotes hold text of several lines, as in Kibana. */
function skip(text, i) {
	if (text.startsWith("\"\"\"", i)) {
		const end = text.indexOf("\"\"\"", i + 3);
		return end < 0 ? text.length : end + 3;
	}
	if (text[i] === "\"") {
		let p = i + 1;
		while (p < text.length && text[p] !== "\"" && text[p] !== "\n") p += text[p] === "\\" ? 2 : 1;
		return Math.min(text.length, p + 1);
	}
	if (text[i] === "#" || text[i] === "/" && text[i + 1] === "/") {
		const end = text.indexOf("\n", i);
		return end < 0 ? text.length : end;
	}
	if (text[i] === "/" && text[i + 1] === "*") {
		const end = text.indexOf("*/", i + 2);
		return end < 0 ? text.length : end + 2;
	}
	return i + 1;
}
const isComment = (text, i) => text[i] === "#" || text[i] === "/" && (text[i + 1] === "/" || text[i + 1] === "*");
function splitElastic(script) {
	const out = [];
	let start = -1;
	let query = false;
	let depth = 0;
	let last = 0;
	const add = () => {
		if (start >= 0) {
			const sql = script.slice(start, last).trimEnd();
			if (sql) out.push({
				sql,
				start,
				end: start + sql.length
			});
		}
		start = -1;
		depth = 0;
	};
	let fresh = true;
	for (let i = 0; i < script.length;) {
		const c = script[i];
		if (c === "\n") {
			fresh = true;
			i++;
			continue;
		}
		if (/\s/.test(c)) {
			i++;
			continue;
		}
		if (fresh) {
			const rest = script.slice(i, i + 400);
			const request = METHOD.test(rest);
			if (request || (SQL_START.test(rest) || ESQL_START.test(rest)) && (start < 0 || !query && depth <= 0)) {
				add();
				start = i;
				query = !request;
				if (request) {
					i += METHOD.exec(rest)[0].length;
					last = i;
					fresh = false;
					continue;
				}
			}
		}
		fresh = false;
		if (!(query && c === "#") && isComment(script, i)) {
			i = skip(script, i);
			continue;
		}
		if (c === ";" && depth <= 0) {
			add();
			i++;
			continue;
		}
		if (start < 0) start = i;
		if (query && c === "'") {
			const end = script.indexOf("'", i + 1);
			i = end < 0 ? script.length : end + 1;
			last = i;
			continue;
		}
		if (c === "{" || c === "[" || c === "(") depth++;
		if (c === "}" || c === "]" || c === ")") depth--;
		i = skip(script, i);
		last = i;
	}
	add();
	return out;
}
const words$1 = (list) => new Set(list.split(" "));
words$1("_search _count _msearch _mget _sql _query _field_caps _analyze _validate _explain _termvectors _mtermvectors _rank_eval _render _search_shards _terms_enum _eql _pit _knn_search _async_search");
words$1("_doc _create _update _bulk _update_by_query _delete_by_query _reindex");
words$1("_mapping _mappings _settings _alias _aliases _open _close _clone _split _shrink _rollover _refresh _flush _forcemerge _cache _index_template _component_template _template _data_stream _block _ingest _ilm");
words$1("_search _count _msearch _mget _sql _query _field_caps _analyze _validate _explain _terms_enum _doc _source _mapping _mappings _stats _alias _aliases _data_stream _resolve _cat _ppl");
function elasticKind(type) {
	const [first] = type.split(",");
	if (/^(?:long|integer|short|byte|double|float|half_float|scaled_float|unsigned_long|token_count|rank_feature|counter_\w+|bigint|int|smallint|tinyint|real)$/.test(first)) return "number";
	if (/^(?:text|keyword|constant_keyword|wildcard|match_only_text|semantic_text|search_as_you_type|version|ip|string|varchar|_id|annotated_text|completion)$/.test(first)) return "text";
	if (/^(?:date|date_nanos|datetime|time|timestamp)$/.test(first)) return "temporal";
	if (first === "boolean") return "boolean";
	if (/^(?:object|nested|flattened|flat_object|geo_\w+|point|shape|\w+_range|dense_vector|sparse_vector|knn_vector|rank_features|join|_source|histogram|aggregate_metric_double|json|percolator)$/.test(first)) return "json";
	return "other";
}
const elasticColumn = (name, type, more = {}) => ({
	name,
	type,
	kind: elasticKind(type),
	nullable: true,
	default: null,
	primaryKey: false,
	generated: false,
	autoIncrement: false,
	comment: "",
	...more
});
elasticColumn("_id", "_id", {
	nullable: false,
	primaryKey: true,
	autoIncrement: true
});
// ../src/shared/cypher.ts
/** Columns that are not properties. Their names cannot be those of one that somebody made without quotes. */
const ID = "<id>";
const LABELS = "<labels>";
const FROM = "<from>";
const TO = "<to>";
function cypherKind(type) {
	if (type === "integer" || type === "float") return "number";
	if (type === "boolean") return "boolean";
	if (/^(?:date|(?:zoned|local) (?:date)?time)$/.test(type)) return "temporal";
	if (/^(?:list|map|node|relationship|path|vector)/.test(type)) return "json";
	return type === "bytes" ? "binary" : type === "duration" || type === "point" ? "other" : "text";
}
const cypherColumn = (name, type, more = {}) => ({
	name,
	type,
	kind: cypherKind(type),
	nullable: true,
	default: null,
	primaryKey: false,
	generated: false,
	autoIncrement: false,
	comment: "",
	...more
});
cypherColumn(ID, "string", {
	nullable: false,
	primaryKey: true,
	generated: true
}), cypherColumn(LABELS, "list<string>", {
	nullable: false,
	generated: true
});
cypherColumn(ID, "string", {
	nullable: false,
	primaryKey: true,
	generated: true
}), cypherColumn(FROM, "string", {
	nullable: false,
	comment: "The <id> of the node where it starts"
}), cypherColumn(TO, "string", {
	nullable: false,
	comment: "The <id> of the node where it ends"
});
function splitCypher(script) {
	const out = [];
	let first = null;
	let last = null;
	const add = () => {
		if (first && last) out.push({
			sql: script.slice(first.start, last.end),
			start: first.start,
			end: last.end
		});
		first = last = null;
	};
	for (const t of tokenize(script, "neo4j")) if (t.kind === "semicolon") add();
	else if (t.kind !== "comment") {
		first ??= t;
		last = t;
	}
	add();
	return out;
}
// ../src/shared/couch.ts
/**
* CouchDB is asked with requests, written like those of Elasticsearch:
*   POST /orders/_find
*   { "selector": { "city": "Pune" } }
* Each database is shown as a table, and its documents as rows.
*/
const splitCouch = (script) => splitElastic(script);
const couchKind = (type) => type === "number" ? "number" : type === "boolean" ? "boolean" : type === "date" ? "temporal" : type === "array" || type === "object" ? "json" : "text";
const couchColumn = (name, type, more = {}) => ({
	name,
	type,
	kind: couchKind(type),
	nullable: true,
	default: null,
	primaryKey: false,
	generated: false,
	autoIncrement: false,
	comment: "",
	...more
});
couchColumn("_id", "string", {
	nullable: false,
	primaryKey: true,
	autoIncrement: true
}), couchColumn("_rev", "string", {
	nullable: false,
	generated: true,
	comment: "Changes each time the document does"
});
// ../src/shared/cassandra.ts
/** A batch holds several statements, and ends with APPLY BATCH. */
function splitCql(script) {
	const out = [];
	const tokens = tokenize(script, "cassandra");
	let first = -1;
	let last = 0;
	let batch = false;
	let before = "";
	const add = () => {
		if (first >= 0) out.push({
			sql: script.slice(first, last),
			start: first,
			end: last
		});
		first = -1;
		batch = false;
		before = "";
	};
	let begun = 0;
	for (const t of tokens) {
		if (t.kind === "semicolon" && !batch) {
			add();
			begun = 0;
			continue;
		}
		if (t.kind === "comment" && first < 0) {
			begun ||= t.start + 1;
			continue;
		}
		if (first < 0) {
			first = begun ? begun - 1 : t.start;
			begun = 0;
		}
		if (t.kind !== "comment") last = t.end;
		if (t.kind !== "word") continue;
		const word = t.text.toUpperCase();
		if (word === "BATCH") batch = before !== "APPLY";
		before = before === "BEGIN" && /^(?:UNLOGGED|COUNTER|LOGGED)$/.test(word) ? before : word;
	}
	add();
	return out;
}
// ../src/shared/dynamo.ts
const OPERATION = /^([A-Z][a-z]+(?:[A-Z][a-z]+)+|Query|Scan)(?=\s*(?:\{|;|$))/;
/** Where a JSON object ends, or the end of the text when it is not closed. */
function objectEnd(text, from) {
	let depth = 0;
	for (let i = from; i < text.length; i++) if (text[i] === "\"") {
		for (i++; i < text.length && text[i] !== "\""; i++) if (text[i] === "\\") i++;
	} else if (text[i] === "{") depth++;
	else if (text[i] === "}" && !--depth) return i + 1;
	return text.length;
}
const GAP = /^(?:\s+|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$))*/;
/** Skips spaces and comments. */
const after = (text, from) => from + GAP.exec(text.slice(from))[0].length;
/** An operation ends with its body, and everything else with a semicolon. */
function splitDynamo(script) {
	const out = [];
	let at = 0;
	while (at < script.length) {
		const own = after(script, at);
		if (own >= script.length) break;
		if (script[own] === ";") {
			at = own + 1;
			continue;
		}
		const start = at + /^\s*/.exec(script.slice(at))[0].length;
		const name = OPERATION.exec(script.slice(own))?.[0];
		let end;
		if (name) {
			const body = own + name.length + /^\s*/.exec(script.slice(own + name.length))[0].length;
			end = script[body] === "{" ? objectEnd(script, body) : own + name.length;
			at = end;
		} else {
			const tokens = tokenize(script, "dynamo", own);
			const stop = tokens.findIndex((t) => t.kind === "semicolon");
			end = (stop < 0 ? tokens : tokens.slice(0, stop)).filter((t) => t.kind !== "comment").at(-1).end;
			at = stop < 0 ? script.length : tokens[stop].end;
		}
		out.push({
			sql: script.slice(start, end),
			start,
			end
		});
	}
	return out;
}
// ../src/shared/oracle.ts
/** What is special about Oracle's SQL and PL/SQL. */
const word = (t) => t?.kind === "word" ? t.text.toUpperCase() : "";
/** The kind of code that `CREATE` makes when it is something with PL/SQL inside, and where its name is. */
function unitAt(tokens, from = 0) {
	let i = from;
	if (word(tokens[i]) !== "CREATE") return null;
	i++;
	if (word(tokens[i]) === "OR" && word(tokens[i + 1]) === "REPLACE") i += 2;
	if (/^(?:NON)?EDITIONABLE$/.test(word(tokens[i]))) i++;
	const type = word(tokens[i]);
	if (!/^(?:FUNCTION|PROCEDURE|PACKAGE|TRIGGER|TYPE)$/.test(type)) return null;
	i++;
	const body = (type === "PACKAGE" || type === "TYPE") && word(tokens[i]) === "BODY";
	if (body) i++;
	if (word(tokens[i]) === "IF") i += 3;
	return {
		type: body ? `${type} BODY` : type,
		name: i
	};
}
/** Lines that Oracle's own programs understand, and that end where the line does. */
const LINE = /^(?:set\s+(?:serverout\w*|echo|feed\w*|define|def|verify|ver|lin\w+|pages\w*|pagesize|head\w*|timing|term\w*|trims\w*|trimout|long|longchunksize|sqlbl\w*|sqlprompt|colsep|wrap|tab|autotrace|autocommit|scan|escape|numw\w*|numformat|arraysize|null|underline|space)\b|(?:prompt|rem|remark|spool|show|whenever|ttitle|btitle|col|column|clear|pause|exec|execute|desc|describe)(?=\s|$))[^\n]*/i;
/**
* Splits at semicolons, and at a line with only a slash as Oracle's own programs do. The semicolons inside PL/SQL
* do not count. Where the end of such code cannot be told for sure, only the slash ends it.
*/
function splitOracle(script, add) {
	const tokens = tokenize(script, "oracle");
	const alone = (t) => {
		if (t.text !== "/") return false;
		const eol = script.indexOf("\n", t.end);
		return !script.slice(script.lastIndexOf("\n", t.start) + 1, t.start).trim() && !script.slice(t.end, eol < 0 ? void 0 : eol).trim();
	};
	let start = 0;
	/** `plain` ends at the next semicolon, `counted` when every BEGIN has its END, and `slash` only at a slash. */
	let mode = null;
	let open = 0;
	let began = false;
	let header = 0;
	let skip = 0;
	const close = (end, next) => {
		add(start, end);
		start = next;
		mode = null;
		open = 0;
		began = false;
	};
	for (const [i, t] of tokens.entries()) {
		if (t.kind === "comment" || t.start < skip) continue;
		if (mode === null && !script.slice(script.lastIndexOf("\n", t.start) + 1, t.start).trim()) {
			const line = LINE.exec(script.slice(t.start, t.start + 2e3))?.[0];
			if (line) {
				close(t.start + line.replace(/;\s*$/, "").length, skip = t.start + line.length);
				continue;
			}
		}
		if (alone(t)) {
			close(t.start, t.end);
			continue;
		}
		if (mode === null) {
			const next = tokens.slice(i, i + 24).filter((x) => x.kind !== "comment");
			const unit = unitAt(next);
			const first = word(t);
			if (first === "BEGIN" && next[1]?.kind !== "semicolon") mode = "counted";
			else if (first === "DECLARE" || t.text === "<" && next[1]?.text === "<") mode = "counted";
			else if (unit) mode = unit.type === "TYPE" ? "plain" : /^PACKAGE/.test(unit.type) || unit.type === "TYPE BODY" ? "slash" : "counted";
			else if (first === "WITH" && /^(?:FUNCTION|PROCEDURE)$/.test(word(next[1]))) mode = "slash";
			else mode = "plain";
			header = unit ? next[unit.name].start : t.start;
		}
		if (t.kind === "semicolon") {
			if (mode === "plain") close(t.start, t.end);
			else if (mode === "counted" && began && open === 0) close(t.end, t.end);
			continue;
		}
		const w = word(t);
		if (mode !== "counted" || !w) continue;
		const before = word(tokens.slice(0, i).findLast((x) => x.kind !== "comment"));
		if (!began && t.start > header && /^(?:PROCEDURE|FUNCTION|COMPOUND)$/.test(w)) mode = "slash";
		else if (w === "BEGIN") {
			open++;
			began = true;
		} else if (began && /^(?:IF|LOOP|CASE)$/.test(w) && before !== "END") open++;
		else if (began && w === "END") open = Math.max(0, open - 1);
	}
	add(start, script.length);
}
new Set("access audit cluster comment compress connect current date decimal exclusive file float identified immediate increment initial integer level lock long maxextents minus mlslabel mode modify noaudit nocompress nowait number of offline online option pctfree prior public raw rename resource revoke rowid rownum session set share size smallint start successful synonym sysdate table then to trigger uid union unique update user validate values varchar varchar2 view whenever where with".split(" "));
// ../src/shared/influx.ts
/** InfluxDB: points in time, with tags that they are found by and fields that hold what was measured. One measurement is shown as a table. */
/** Where the line of a point ends, or -1. Only the text of a field can go on over a line break. */
function pointEnd(text, from) {
	let fields = false;
	let quoted = false;
	for (let i = from; i < text.length; i++) {
		const c = text[i];
		if (c === "\\") i++;
		else if (quoted) quoted = c !== "\"";
		else if (c === "\n") return i;
		else if (c === " ") fields = true;
		else if (c === "\"" && fields && text[i - 1] === "=") quoted = true;
	}
	return -1;
}
const STARTS = /^\s*(?:SELECT|SHOW|INSERT|DELETE|DROP|CREATE|ALTER|GRANT|REVOKE|SET|KILL|EXPLAIN|WITH|DESCRIBE)\s/i;
/** Flux is a language of its own, that InfluxDB 2 has. */
const isFlux = (sql) => /^\s*(?:(?:\/\/[^\n]*\n)\s*)*(?:from\s*\(|import\s+"|option\s+\w+\s*=|buckets\s*\(|\w+\s*=\s*(?:from\s*\(|\())/.test(sql);
function splitInflux(script) {
	const add = (out, from, to) => {
		const raw = script.slice(from, to);
		const sql = raw.trim();
		if (sql) {
			const start = from + raw.indexOf(sql);
			out.push({
				sql,
				start,
				end: start + sql.length
			});
		}
	};
	const out = [];
	if (isFlux(script)) {
		add(out, 0, script.length);
		return out;
	}
	let start = 0;
	const skipSpace = (i) => {
		while (/[\s;]/.test(script[i] ?? "")) i++;
		return i;
	};
	for (;;) {
		start = skipSpace(start);
		if (start >= script.length) return out;
		if (/^INSERT\s/i.test(script.slice(start, start + 7))) {
			let end = pointEnd(script, start + 7);
			while (end >= 0) {
				const stop = script.indexOf("\n", end + 1);
				const line = script.slice(end + 1, stop < 0 ? void 0 : stop);
				if (!line.trim() || STARTS.test(`${line} `) || /^\s*--/.test(line)) break;
				end = pointEnd(script, end + 1);
			}
			const to = end < 0 ? script.length : end;
			const text = script.slice(start, to);
			add(out, start, start + text.replace(/;\s*$/, "").length);
			start = to;
			continue;
		}
		const tokens = tokenize(script.slice(start), "influx");
		const end = tokens.findIndex((t) => t.kind === "semicolon");
		const own = end < 0 ? tokens : tokens.slice(0, end);
		const first = own.find((t) => t.kind !== "comment");
		if (first && first !== own[0] && /^INSERT$/i.test(first.text)) {
			start += first.start;
			continue;
		}
		const last = own.filter((t) => t.kind !== "comment").at(-1);
		if (last) add(out, start, start + last.end);
		if (end < 0) return out;
		start += tokens[end].end;
	}
}
// ../src/shared/mongo.ts
/** Splits at semicolons, and at a new line that starts with db, use or show. Works while a command is still being written. */
function splitMongo(script) {
	const out = [];
	let start = 0;
	let depth = 0;
	let last = "";
	const add = (end) => {
		let from = start;
		for (;;) {
			const skip = /^(?:\s+|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$))/.exec(script.slice(from, end));
			if (!skip) break;
			from += skip[0].length;
		}
		const sql = script.slice(from, end).trimEnd();
		if (sql) out.push({
			sql,
			start: from,
			end: from + sql.length
		});
		last = "";
	};
	let i = 0;
	while (i < script.length) {
		const c = script[i];
		if (c === "/" && (script[i + 1] === "/" || script[i + 1] === "*")) {
			const end = script[i + 1] === "/" ? script.indexOf("\n", i) : script.indexOf("*/", i + 2) + 2;
			i = end < (script[i + 1] === "/" ? 0 : 2) ? script.length : end;
			continue;
		}
		if (c === "\"" || c === "'" || c === "`" || c === "/" && /[(,:[]/.test(last)) {
			const from = i++;
			let inClass = false;
			while (i < script.length && (script[i] !== c || inClass) && (script[i] !== "\n" || c === "`")) {
				if (c === "/" && script[i] === "[") inClass = true;
				if (c === "/" && script[i] === "]") inClass = false;
				i += script[i] === "\\" ? 2 : 1;
			}
			i = Math.max(i + 1, from + 1);
			last = c;
			continue;
		}
		if ("([{".includes(c)) depth++;
		else if (")]}".includes(c)) depth = Math.max(0, depth - 1);
		const begins = c === "\n" && last !== "" && (depth === 0 ? /^\s*(?:db\s*[.[]|use\s+\S|show\s+\S)/ : /^db\s*[.[]/).test(script.slice(i + 1, i + 200));
		if (c === ";" && depth === 0 || begins) {
			add(i);
			start = i + 1;
			depth = 0;
		} else if (!/\s/.test(c)) last = c;
		i++;
	}
	add(script.length);
	return out;
}
// ../src/shared/redis.ts
/** One command on each line. Lines that start with # are comments. */
function splitRedis(script) {
	const out = [];
	let at = 0;
	for (const raw of script.split("\n")) {
		const sql = raw.trim().replace(/\s*;$/, "");
		const start = at + raw.length - raw.trimStart().length;
		if (sql && !sql.startsWith("#")) out.push({
			sql,
			start,
			end: start + sql.length
		});
		at += raw.length + 1;
	}
	return out;
}
const words = (list) => new Set(list.trim().split(/\s+/));
const READS = words(`
  GET MGET GETRANGE SUBSTR STRLEN GETBIT BITCOUNT BITPOS BITFIELD_RO EXISTS TYPE TTL PTTL EXPIRETIME PEXPIRETIME KEYS SCAN RANDOMKEY DBSIZE DUMP LCS
  HGET HMGET HGETALL HKEYS HVALS HLEN HEXISTS HSTRLEN HSCAN HRANDFIELD HTTL HPTTL HEXPIRETIME HPEXPIRETIME LRANGE LLEN LINDEX LPOS SMEMBERS SISMEMBER SMISMEMBER SCARD SRANDMEMBER SSCAN SINTER SUNION SDIFF SINTERCARD
  ZRANGE ZRANGEBYSCORE ZRANGEBYLEX ZREVRANGE ZREVRANGEBYSCORE ZREVRANGEBYLEX ZRANK ZREVRANK ZSCORE ZMSCORE ZCARD ZCOUNT ZLEXCOUNT ZSCAN ZRANDMEMBER ZINTER ZUNION ZDIFF ZINTERCARD
  XRANGE XREVRANGE XLEN XREAD XINFO XPENDING GEOPOS GEODIST GEOHASH GEOSEARCH GEORADIUS_RO GEORADIUSBYMEMBER_RO PFCOUNT SORT_RO PING ECHO TIME INFO LASTSAVE LOLWUT ROLE
  JSON.GET JSON.MGET JSON.TYPE JSON.STRLEN JSON.ARRLEN JSON.ARRINDEX JSON.OBJKEYS JSON.OBJLEN JSON.RESP FT.SEARCH FT.AGGREGATE FT.INFO FT._LIST FT.EXPLAIN FT.TAGVALS TS.GET TS.MGET TS.RANGE TS.REVRANGE TS.MRANGE TS.INFO BF.EXISTS BF.MEXISTS BF.INFO CF.EXISTS CF.COUNT CF.INFO
`);
/** Commands whose second word says whether they read. */
const READ_PARTS = {
	OBJECT: words("ENCODING FREQ IDLETIME REFCOUNT HELP"),
	MEMORY: words("USAGE STATS DOCTOR HELP"),
	COMMAND: words("COUNT DOCS INFO LIST GETKEYS HELP"),
	CONFIG: words("GET HELP"),
	CLIENT: words("LIST INFO ID GETNAME HELP"),
	SLOWLOG: words("GET LEN HELP"),
	LATENCY: words("DOCTOR GRAPH HISTORY LATEST HELP"),
	CLUSTER: words("INFO NODES SLOTS SHARDS KEYSLOT MYID COUNTKEYSINSLOT GETKEYSINSLOT HELP"),
	PUBSUB: words("CHANNELS NUMSUB NUMPAT HELP"),
	ACL: words("WHOAMI CAT LIST USERS GETUSER HELP"),
	FUNCTION: words("LIST STATS DUMP HELP"),
	SCRIPT: words("EXISTS HELP"),
	MODULE: words("LIST HELP"),
	XINFO: words("STREAM GROUPS CONSUMERS HELP")
};
const WRITES = words(`
  SET SETNX SETEX PSETEX MSET MSETNX GETSET GETDEL GETEX APPEND SETRANGE SETBIT BITOP BITFIELD INCR INCRBY INCRBYFLOAT DECR DECRBY DEL UNLINK EXPIRE PEXPIRE EXPIREAT PEXPIREAT PERSIST RENAME RENAMENX COPY MOVE RESTORE SORT
  HSET HSETNX HMSET HDEL HINCRBY HINCRBYFLOAT HEXPIRE HPEXPIRE HEXPIREAT HPEXPIREAT HPERSIST HGETDEL HGETEX HSETEX LPUSH RPUSH LPUSHX RPUSHX LPOP RPOP LSET LREM LTRIM LINSERT LMOVE RPOPLPUSH LMPOP BLPOP BRPOP BLMOVE BLMPOP BRPOPLPUSH
  SADD SREM SPOP SMOVE SINTERSTORE SUNIONSTORE SDIFFSTORE ZADD ZREM ZINCRBY ZPOPMIN ZPOPMAX ZMPOP BZPOPMIN BZPOPMAX BZMPOP ZREMRANGEBYSCORE ZREMRANGEBYRANK ZREMRANGEBYLEX ZRANGESTORE ZINTERSTORE ZUNIONSTORE ZDIFFSTORE
  XADD XDEL XTRIM XACK XCLAIM XAUTOCLAIM XGROUP XREADGROUP XSETID GEOADD GEOSEARCHSTORE GEORADIUS GEORADIUSBYMEMBER PFADD PFMERGE PUBLISH SPUBLISH FLUSHDB FLUSHALL SWAPDB
  JSON.SET JSON.MSET JSON.MERGE JSON.DEL JSON.FORGET JSON.NUMINCRBY JSON.STRAPPEND JSON.ARRAPPEND JSON.ARRINSERT JSON.ARRPOP JSON.ARRTRIM JSON.TOGGLE JSON.CLEAR TS.ADD TS.CREATE TS.INCRBY TS.DECRBY TS.DEL BF.ADD BF.MADD BF.RESERVE CF.ADD CF.DEL
`);
const column = (name, type, more = {}) => ({
	name,
	type,
	kind: "text",
	nullable: false,
	default: null,
	primaryKey: false,
	generated: false,
	autoIncrement: false,
	comment: "",
	...more
});
column("key", "key", { primaryKey: true });
column("ttl", "seconds", {
	kind: "number",
	nullable: true,
	comment: "Seconds until the key is deleted. Empty when it stays"
});
[
	...READS,
	...WRITES,
	...Object.entries(READ_PARTS).flatMap(([name, parts]) => [...parts].filter((p) => p !== "HELP").map((p) => `${name} ${p}`)),
	"SELECT",
	"MULTI",
	"EXEC",
	"DISCARD",
	"EVAL"
].sort();
// ../src/shared/sql.ts
/**
* A small SQL tokenizer and the tools built on it: splitting scripts, finding the
* statement at the cursor, and judging what a statement does before it runs.
*
* It does not validate SQL. It only has to be right about where strings, comments
* and statements begin and end.
*/
const WORD_START = /[\p{L}_$@]/u;
const WORD = /[\p{L}\p{N}_$@]/u;
/** In Oracle an @ comes before the name of another database, and a name can have a #. */
const ORACLE_START = /\p{L}/u;
const ORACLE_WORD = /[\p{L}\p{N}_$#]/u;
const ORACLE_QUOTE = {
	"[": "]",
	"{": "}",
	"(": ")",
	"<": ">"
};
function tokenize(sql, engine, from = 0) {
	const tokens = [];
	const mysql = engine === "mysql";
	const postgres = engine === "postgres";
	const sqlite = engine === "sqlite";
	const mssql = engine === "mssql";
	const click = engine === "clickhouse";
	const duck = engine === "duckdb";
	const cql = engine === "cassandra";
	const oracle = engine === "oracle";
	const big = engine === "bigquery";
	const snow = engine === "snowflake";
	const trino = engine === "trino";
	const influx = engine === "influx";
	const neo = engine === "neo4j";
	const starts = oracle ? ORACLE_START : WORD_START;
	const inside = oracle ? ORACLE_WORD : WORD;
	let i = from;
	let depth = 0;
	const n = sql.length;
	const quoted = (start, quote, backslash) => {
		let p = start + 1;
		while (p < n) if (backslash && sql[p] === "\\") p += 2;
		else if (sql[p] === quote) {
			if (sql[p + 1] === quote) p += 2;
			else return p + 1;
		} else p++;
		return n;
	};
	const push = (kind, start, end) => {
		tokens.push({
			kind,
			text: sql.slice(start, end),
			start,
			end,
			depth
		});
		i = end;
	};
	while (i < n) {
		const c = sql[i];
		const next = sql[i + 1];
		if (/\s/.test(c)) {
			i++;
			continue;
		}
		if (c === "/" && next === "/" && (cql || snow || neo) || c === "#" && (mysql || big || click && (next === " " || next === "!")) || c === "-" && next === "-" && !neo && (!mysql || sql[i + 2] === void 0 || /[\s\x00-\x1f]/.test(sql[i + 2]))) {
			const eol = sql.indexOf("\n", i);
			push("comment", i, eol < 0 ? n : eol);
			continue;
		}
		if (c === "/" && next === "*") {
			const executable = mysql && (sql[i + 2] === "!" || sql[i + 2] === "M" && sql[i + 3] === "!");
			let p = i + 2;
			let level = 1;
			while (p < n && level > 0) if (sql[p] === "*" && sql[p + 1] === "/") {
				level--;
				p += 2;
			} else if ((postgres || mssql || duck) && sql[p] === "/" && sql[p + 1] === "*") {
				level++;
				p += 2;
			} else p++;
			push(executable ? "hint" : "comment", i, Math.min(p, n));
			continue;
		}
		if (big && (c === "'" || c === "\"")) {
			const quote = sql.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
			let p = i + quote.length;
			while (p < n && !sql.startsWith(quote, p)) p += sql[p] === "\\" ? 2 : 1;
			push("string", i, Math.min(n, p + quote.length));
			continue;
		}
		if (c === "'") {
			push("string", i, quoted(i, "'", mysql || click || snow || influx || neo));
			continue;
		}
		if (c === "\"") {
			push(mysql || neo ? "string" : "ident", i, quoted(i, "\"", mysql || click || influx || neo));
			continue;
		}
		if (c === "`" && !postgres && !mssql && !cql && !oracle && !snow && !trino && !influx) {
			push("ident", i, quoted(i, "`", click || big));
			continue;
		}
		if (c === "[" && sqlite) {
			const close = sql.indexOf("]", i);
			push("ident", i, close < 0 ? n : close + 1);
			continue;
		}
		if (c === "[" && mssql) {
			push("ident", i, quoted(i, "]", false));
			continue;
		}
		if ((postgres || duck) && (c === "e" || c === "E") && next === "'") {
			push("string", i, quoted(i + 1, "'", true));
			continue;
		}
		if ((postgres || click || duck || cql || snow) && c === "$") {
			const tag = snow ? next === "$" ? "$$" : void 0 : /^\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$/u.exec(sql.slice(i, i + 80))?.[0];
			if (tag) {
				const close = sql.indexOf(tag, i + tag.length);
				push("string", i, close < 0 ? n : close + tag.length);
				continue;
			}
		}
		if (oracle && /[nq]/i.test(c)) {
			const own = /^n?q'([^\s])/i.exec(sql.slice(i, i + 4));
			if (own) {
				const close = sql.indexOf(`${ORACLE_QUOTE[own[1]] ?? own[1]}'`, i + own[0].length);
				push("string", i, close < 0 ? n : close + 2);
				continue;
			}
		}
		if (influx && c === "/") {
			const before = tokens.findLast((t) => t.kind !== "comment");
			if (before && (/^[~,(=]$/.test(before.text) || before.kind === "word" && /^(?:from|select|by|in|distinct|and|or|where)$/i.test(before.text))) {
				let p = i + 1;
				while (p < n && sql[p] !== "/") p += sql[p] === "\\" ? 2 : 1;
				push("string", i, Math.min(n, p + 1));
				continue;
			}
		}
		if (c === ";") {
			push("semicolon", i, i + 1);
			continue;
		}
		if (starts.test(c)) {
			let p = i + 1;
			while (p < n && inside.test(sql[p])) p++;
			push("word", i, p);
			continue;
		}
		if (/\d/.test(c)) {
			let p = i + 1;
			while (p < n && /[\p{L}\p{N}_.]/u.test(sql[p])) p++;
			push("symbol", i, p);
			continue;
		}
		if (c === "(") {
			push("symbol", i, i + 1);
			depth++;
			continue;
		}
		if (c === ")") {
			depth = Math.max(0, depth - 1);
			push("symbol", i, i + 1);
			continue;
		}
		push("symbol", i, i + 1);
	}
	return tokens;
}
/** Splits a script into statements. Understands the mysql client's DELIMITER command. */
function splitStatements(script, engine) {
	if (engine === "mongodb") return splitMongo(script);
	if (engine === "redis") return splitRedis(script);
	if (engine === "elastic") return splitElastic(script);
	if (engine === "cassandra") return splitCql(script);
	if (engine === "dynamo") return splitDynamo(script);
	if (engine === "neo4j") return splitCypher(script);
	if (engine === "couch") return splitCouch(script);
	if (engine === "influx") return splitInflux(script);
	if (engine === "bigquery") return splitBigquery(script);
	if (engine === "snowflake") return splitSnowflake(script);
	if (engine === "trino") return splitBlocks(script, engine, () => false);
	const out = [];
	const add = (start, end) => {
		const raw = script.slice(start, end);
		const sql = raw.trim();
		if (!sql) return;
		if (tokenize(sql, engine).every((t) => t.kind === "comment")) return;
		const at = start + raw.indexOf(sql);
		out.push({
			sql,
			start: at,
			end: at + sql.length
		});
	};
	if (engine === "mysql" && /^[ \t]*delimiter[ \t]+\S/im.test(script)) return splitWithDelimiter(script, engine, add, out);
	if (engine === "mssql") {
		splitBatches(script, add);
		return out;
	}
	if (engine === "oracle") {
		splitOracle(script, add);
		return out;
	}
	let start = 0;
	let atomic = 0;
	let previous = "";
	let trigger = false;
	for (const t of tokenize(script, engine)) {
		if (t.kind === "word" && engine === "postgres") {
			const word = t.text.toUpperCase();
			if (word === "ATOMIC" && previous === "BEGIN") atomic = 1;
			else if (atomic > 0 && word === "CASE") atomic++;
			else if (atomic > 0 && word === "END") atomic--;
			previous = word;
		}
		if (t.kind === "word" && engine === "sqlite") {
			const word = t.text.toUpperCase();
			if (word === "TRIGGER" && [
				"CREATE",
				"TEMP",
				"TEMPORARY"
			].includes(previous)) trigger = true;
			else if (trigger && atomic === 0 && word === "BEGIN") atomic = 1;
			else if (atomic > 0 && word === "CASE") atomic++;
			else if (atomic > 0 && word === "END") atomic--;
			previous = word;
		}
		if (t.kind === "semicolon" && atomic === 0) {
			trigger = false;
			previous = "";
			add(start, t.start);
			start = t.end;
		}
	}
	add(start, script.length);
	return out;
}
const MODULE = /^(?:PROC|PROCEDURE|FUNCTION|TRIGGER)$/;
/** What can be tested with IF EXISTS in a DROP or ALTER, unlike the IF that starts a condition. */
const DROPPABLE = /^(?:TABLE|VIEW|PROC|PROCEDURE|FUNCTION|TRIGGER|INDEX|SCHEMA|COLUMN|CONSTRAINT|DATABASE|USER|ROLE|TYPE|SEQUENCE|SYNONYM|STATISTICS|AGGREGATE|ASSEMBLY|DEFAULT|RULE)$/;
/**
* Splits T-SQL at GO and at semicolons. From a variable, a block or the body of a routine on, the
* rest of a batch stays in one piece, because it only works when it is sent together.
*/
function splitBatches(script, add) {
	let start = 0;
	let together = false;
	const tokens = tokenize(script, "mssql");
	for (const [i, t] of tokens.entries()) {
		const word = t.kind === "word" ? t.text.toUpperCase() : "";
		if (word === "GO") {
			const from = script.lastIndexOf("\n", t.start) + 1;
			const eol = script.indexOf("\n", t.end);
			const end = eol < 0 ? script.length : eol;
			if (!script.slice(from, t.start).trim() && /^\s*(?:--.*)?$/.test(script.slice(t.end, end))) {
				add(start, t.start);
				start = end;
				together = false;
				continue;
			}
		}
		if (together) continue;
		const near = (n) => tokens[i + n]?.kind === "word" ? tokens[i + n].text.toUpperCase() : "";
		if (word === "DECLARE" || word === "WHILE" || word === "BEGIN" && !/^(?:TRAN|TRANSACTION|DISTRIBUTED)$/.test(near(1)) || word === "IF" && !DROPPABLE.test(near(-1))) together = true;
		else if ((word === "CREATE" || word === "ALTER") && (MODULE.test(near(1)) || near(1) === "OR" && near(2) === "ALTER" && MODULE.test(near(3)))) together = true;
		else if (t.kind === "semicolon") {
			add(start, t.start);
			start = t.end;
		}
	}
	add(start, script.length);
}
function splitWithDelimiter(script, engine, add, out) {
	let delimiter = ";";
	let start = 0;
	let pos = 0;
	while (pos < script.length) {
		if ((pos === 0 || script[pos - 1] === "\n") && /^[ \t]*delimiter[ \t]/i.test(script.slice(pos, pos + 200))) {
			const command = /^[ \t]*delimiter[ \t]+(\S+)[^\n]*(?:\n|$)/i.exec(script.slice(pos));
			if (command && tokenize(script.slice(start, pos), engine).every((t) => t.kind === "comment")) {
				delimiter = command[1];
				pos += command[0].length;
				start = pos;
				continue;
			}
		}
		if (script.startsWith(delimiter, pos)) {
			add(start, pos);
			pos += delimiter.length;
			start = pos;
			continue;
		}
		const c = script[pos];
		if (c === "'" || c === "\"" || c === "`" || c === "#" || c === "-" || c === "/") {
			const token = firstToken(script, engine, pos);
			pos = token && token.start === pos ? token.end : pos + 1;
		} else pos++;
	}
	add(start, script.length);
	return out;
}
function firstToken(script, engine, pos) {
	for (const size of [400, script.length]) {
		const token = tokenize(script.slice(pos, pos + size), engine)[0];
		if (!token) return void 0;
		if (token.end < size || pos + size >= script.length) return {
			...token,
			start: token.start + pos,
			end: token.end + pos
		};
	}
}
// ../src/shared/changeCheck.ts
/**
* Looks over a change to a database, such as a migration file, before anyone runs it: what loses data,
* what stops an app that is running, and what holds a table up for long. It reads the statements only,
* and knows nothing of the database, so it says "can" where only the database knows.
*/
/** The kinds of database whose migrations are read. Others are read as PostgreSQL, which is closest to the standard. */
const CHANGE_ENGINES = [
	"postgres",
	"mysql",
	"mssql",
	"oracle",
	"sqlite"
];
/** Takes a guess from the words that only one kind of database has. */
function guessEngine(sql) {
	if (/`\w+`|\bAUTO_INCREMENT\b|\bENGINE\s*=\s*InnoDB\b|\bUNSIGNED\b/i.test(sql)) return "mysql";
	if (/^\s*GO\s*$/im.test(sql) || /\[dbo\]|\bNVARCHAR\b|\bIDENTITY\s*\(/i.test(sql)) return "mssql";
	if (/\bVARCHAR2\b|\bNUMBER\s*\(/i.test(sql)) return "oracle";
	if (/\bAUTOINCREMENT\b|\bPRAGMA\b/i.test(sql)) return "sqlite";
	return "postgres";
}
const upper = (t) => t?.kind === "word" ? t.text.toUpperCase() : "";
const nameOf = (t) => t ? t.text.replace(/^[`"[]|[`"\]]$/g, "") : "";
/** The name that follows, with its schema taken off, and the place after it. */
function readName(tokens, at) {
	let i = at;
	while ([
		"IF",
		"NOT",
		"EXISTS",
		"ONLY",
		"CONCURRENTLY"
	].includes(upper(tokens[i]))) i++;
	let name = nameOf(tokens[i]);
	while (tokens[i + 1]?.text === "." && tokens[i + 2]) {
		i += 2;
		name = nameOf(tokens[i]);
	}
	return {
		name,
		next: i + 1
	};
}
/** What ALTER TABLE … DROP takes that is not a column. */
const DROPPED_OTHERS = /* @__PURE__ */ new Set([
	"CONSTRAINT",
	"INDEX",
	"PRIMARY",
	"FOREIGN",
	"DEFAULT",
	"NOT",
	"KEY",
	"CHECK",
	"PARTITION",
	"EXPRESSION",
	"IDENTITY",
	"UNIQUE",
	"("
]);
/** Splits what follows ALTER TABLE name into its parts, at the commas outside brackets. */
function parts(tokens, from) {
	const out = [[]];
	const depth = tokens[from]?.depth ?? 0;
	for (const t of tokens.slice(from)) if (t.text === "," && t.depth === depth) out.push([]);
	else if (t.text !== ";") out.at(-1).push(t);
	return out.filter((p) => p.length);
}
function checkChange(script, engine) {
	const out = [];
	const lineOf = (offset) => script.slice(0, offset).split("\n").length;
	const fresh = /* @__PURE__ */ new Set();
	for (const statement of splitStatements(script, engine)) {
		const tokens = tokenize(statement.sql, engine).filter((t) => t.kind !== "comment");
		if (!tokens.length) continue;
		const words = tokens.map(upper);
		const at = (t) => lineOf(statement.start + (t?.start ?? 0));
		const add = (level, rule, token, title, why, better) => void out.push({
			top: at(tokens[0]),
			line: at(token ?? tokens[0]),
			level,
			rule,
			title,
			why,
			...better ? { better } : {}
		});
		const [first, second] = words;
		if (first === "CREATE" && (second === "TABLE" || words[2] === "TABLE" && /^(?:TEMP|TEMPORARY|UNLOGGED|GLOBAL|LOCAL)$/.test(second ?? ""))) {
			fresh.add(readName(tokens, words.indexOf("TABLE") + 1).name.toLowerCase());
			continue;
		}
		if (first === "DROP" && second === "TABLE") {
			const { name } = readName(tokens, 2);
			if (!fresh.has(name.toLowerCase())) add("stop", "drop-table", tokens[0], `Drops the table ${name}`, "Its rows are gone for good, and an app that still reads it fails from that moment.", "Rename it first and drop it in a later change, once nothing has missed it.");
			continue;
		}
		if (first === "DROP" && (second === "DATABASE" || second === "SCHEMA")) {
			add("stop", "drop-database", tokens[0], `Drops the ${second.toLowerCase()} ${readName(tokens, 2).name}`, "Everything in it is gone for good.");
			continue;
		}
		if (first === "TRUNCATE") {
			const { name } = readName(tokens, second === "TABLE" ? 2 : 1);
			if (!fresh.has(name.toLowerCase())) add("stop", "truncate", tokens[0], `Empties the table ${name}`, "Every row is gone, and in most databases this cannot be taken back.");
			continue;
		}
		if ((first === "DELETE" || first === "UPDATE") && !words.includes("WHERE")) {
			const { name } = readName(tokens, first === "DELETE" ? second === "FROM" ? 2 : 1 : 1);
			if (!fresh.has(name.toLowerCase())) add("stop", "no-where", tokens[0], first === "DELETE" ? `Deletes every row of ${name}` : `Changes every row of ${name}`, "There is no WHERE. On a large table this also holds every row for as long as it runs.", "If every row is meant, say so with a comment: -- storelight: allow no-where");
			continue;
		}
		if (first === "RENAME" && second === "TABLE") {
			add("warn", "rename", tokens[0], `Renames the table ${readName(tokens, 2).name}`, "An app that runs during the change still uses the old name, and fails until it is released again.", "Make a view with the old name, or release the app in two steps.");
			continue;
		}
		if (first === "EXEC" || first === "EXECUTE") {
			if (/^sp_rename$/i.test(nameOf(tokens[1])) || /sp_rename$/i.test(nameOf(tokens[3]))) add("warn", "rename", tokens[0], "Renames something", "An app that runs during the change still uses the old name, and fails until it is released again.");
			continue;
		}
		if (first === "CREATE" && words.slice(1, 4).includes("INDEX")) {
			const unique = words[1] === "UNIQUE";
			const { name } = readName(tokens, words.indexOf("ON") + 1);
			if (fresh.has(name.toLowerCase())) continue;
			if (engine === "postgres" && !words.includes("CONCURRENTLY")) add("warn", "index-locks", tokens[0], `Nothing can be written to ${name} while this index is built`, "On a large table that can take minutes, and every INSERT and UPDATE waits.", "CREATE INDEX CONCURRENTLY, outside a transaction.");
			if (engine === "mssql" && !/ONLINE\s*=\s*ON/i.test(statement.sql)) add("warn", "index-locks", tokens[0], `Writes to ${name} wait while this index is built`, "On a large table that can take minutes.", "WITH (ONLINE = ON), where the edition has it.");
			if (unique) add("warn", "unique", tokens[0], `Fails if ${name} already holds the same value twice`, "A unique index cannot be made over rows that are alike.", "Look for them first with GROUP BY … HAVING COUNT(*) > 1.");
			continue;
		}
		if (first !== "ALTER" || second !== "TABLE") continue;
		const { name: table, next } = readName(tokens, 2);
		if (fresh.has(table.toLowerCase())) continue;
		for (const part of parts(tokens, next)) {
			const w = part.map(upper);
			const column = (i) => {
				let n = i;
				while ([
					"COLUMN",
					"IF",
					"NOT",
					"EXISTS",
					"CONSTRAINT"
				].includes(w[n] ?? "")) n++;
				return nameOf(part[n]);
			};
			const text = w.join(" ");
			if (w[0] === "DROP" && part[1] && (w[1] === "COLUMN" || engine !== "mssql" && !DROPPED_OTHERS.has(w[1] ?? ""))) add("stop", "drop-column", part[0], `Drops the column ${table}.${column(1)}`, "Its values are gone for good, and an app that still reads or writes it fails from that moment.", "Stop using it in the app first, and drop it in a later change.");
			else if (w[0] === "RENAME") {
				const what = w[1] === "TO" ? `the table ${table}` : w[1] === "CONSTRAINT" || w[1] === "INDEX" || w[1] === "KEY" ? "" : `the column ${table}.${column(1)}`;
				if (what) add("warn", "rename", part[0], `Renames ${what}`, "An app that runs during the change still uses the old name, and fails until it is released again.", "Add the new one, copy the values, and drop the old one in a later change.");
			} else if (w[0] === "ADD" && w[1] !== "CONSTRAINT" && ![
				"PRIMARY",
				"FOREIGN",
				"UNIQUE",
				"CHECK",
				"INDEX",
				"KEY",
				"FULLTEXT",
				"SPATIAL",
				"PARTITION"
			].includes(w[1] ?? "")) {
				const required = /\bNOT NULL\b/.test(text);
				const filled = /\b(?:DEFAULT|GENERATED|IDENTITY|AUTO_INCREMENT|AS|SERIAL|BIGSERIAL|SMALLSERIAL)\b/.test(text);
				if (required && !filled) add("stop", "required-column", part[0], `Adds ${table}.${column(1)} as NOT NULL without a default`, engine === "mysql" ? "Rows that are there get an empty value or zero, which is rarely what is meant, and an app that does not know the column yet cannot add rows in strict mode." : "It fails if the table has rows, and an app that does not know the column yet cannot add rows.", "Give it a DEFAULT, or add it as NULL, fill it, and make it NOT NULL in a later change.");
				if (engine === "postgres" && /\bREFERENCES\b/.test(text)) add("warn", "key-checks", part[0], `Checks every row of ${table} while both tables are held`, "A column with REFERENCES is checked at once, and nothing can be written to either table for that long.", "Add the column first, then the key with NOT VALID, and VALIDATE CONSTRAINT after it.");
			} else if (w[0] === "ADD" && /\b(?:FOREIGN KEY|CHECK)\b/.test(text) && engine === "postgres" && !/\bNOT VALID\b/.test(text)) add("warn", "key-checks", part[0], `Checks every row of ${table} while it is held`, "Nothing can be written to it for that long.", "Add it with NOT VALID, and VALIDATE CONSTRAINT after it, which lets writes go on.");
			else if (w[0] === "ADD" && /\b(?:UNIQUE|PRIMARY KEY)\b/.test(text)) add("warn", "unique", part[0], `Fails if ${table} already holds the same value twice`, "A unique key cannot be made over rows that are alike.", "Look for them first with GROUP BY … HAVING COUNT(*) > 1.");
			else if (w[0] === "ALTER" && (/\b(?:SET DATA )?TYPE\b/.test(text) || engine === "mssql" && w[1] === "COLUMN" && part.length > 3) || w[0] === "MODIFY" || w[0] === "CHANGE") {
				const named = column(1);
				add("warn", "change-type", part[0], `Changes the type of ${table}.${named}`, "Values that do not fit are cut or refused, and most databases write the whole table again while nothing else can use it.", "Add a column of the new type, copy the values in steps, and switch over in the app.");
				if (w[0] === "CHANGE" && nameOf(part[w[1] === "COLUMN" ? 3 : 2]).toLowerCase() !== named.toLowerCase()) add("warn", "rename", part[0], `Renames the column ${table}.${named}`, "An app that runs during the change still uses the old name, and fails until it is released again.");
			} else if (w[0] === "ALTER" && /\bSET NOT NULL\b/.test(text)) add("warn", "required-column", part[0], `Fails if ${table}.${column(1)} has a row without a value`, engine === "postgres" ? "PostgreSQL also reads the whole table for it, while nothing can be written." : "Every row is looked at for it.", engine === "postgres" ? "Add CHECK (… IS NOT NULL) NOT VALID first, validate it, and then SET NOT NULL is quick." : "Fill the empty ones first.");
		}
	}
	return allowed(out, script);
}
/** Takes out what a comment allows: `-- storelight: allow drop-table` on the line of a finding or in the comments right above its statement, or `allow all` anywhere. */
function allowed(found, script) {
	const lines = script.split("\n");
	const said = lines.map((l) => /--\s*storelight:\s*allow[\s-]+([\w-]+(?:\s*,\s*[\w-]+)*)/i.exec(l)?.[1]?.toLowerCase().split(/\s*,\s*/) ?? []);
	if (said.some((s) => s.includes("all"))) return [];
	return found.flatMap(({ top, ...f }) => {
		const near = [f.line - 1, top - 1];
		for (let n = top - 2; n >= 0 && /^\s*--/.test(lines[n]); n--) near.push(n);
		return near.some((n) => said[n]?.includes(f.rule)) ? [] : [f];
	});
}
// src/findings.ts
const engineOf = (setting, text) => CHANGE_ENGINES.includes(setting) ? setting : guessEngine(text);
/** Reads a SQL file as `storelight check` does, and says where to underline. */
function marks(text, setting = "auto") {
	const lines = text.split(/\r?\n/);
	return checkChange(text, engineOf(setting, text)).map((f) => {
		const at = Math.min(Math.max(f.line - 1, 0), lines.length - 1);
		const line = lines[at] ?? "";
		const from = line.length - line.trimStart().length;
		return {
			line: at,
			from,
			to: Math.max(line.trimEnd().length, from + 1),
			level: f.level,
			rule: f.rule,
			message: `${f.title}. ${f.why}${f.better ? ` Safer: ${f.better}` : ""}`
		};
	});
}
/** The comment that allows one rule for the statement below it, with the indent of that line. */
function allowLine(text, line, rule) {
	const at = text.split(/\r?\n/)[line] ?? "";
	return `${at.slice(0, at.length - at.trimStart().length)}-- storelight: allow ${rule}\n`;
}
// src/extension.ts
const SOURCE = "Storelight";
function activate(context) {
	const found = vscode.languages.createDiagnosticCollection("storelight");
	const settings = () => vscode.workspace.getConfiguration("storelight");
	const wanted = (document) => document.languageId === "sql" && settings().get("check.enabled", true) && vscode.languages.match({ pattern: settings().get("check.files", "**/*.sql") }, document) > 0;
	const look = (document) => {
		if (!wanted(document)) {
			found.delete(document.uri);
			return [];
		}
		const list = marks(document.getText(), settings().get("check.engine", "auto")).map((m) => {
			const one = new vscode.Diagnostic(new vscode.Range(m.line, m.from, m.line, m.to), m.message, m.level === "stop" ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Information);
			one.source = SOURCE;
			one.code = m.rule;
			return one;
		});
		found.set(document.uri, list);
		return list;
	};
	const waiting = /* @__PURE__ */ new Map();
	const soon = (document) => {
		const key = document.uri.toString();
		clearTimeout(waiting.get(key));
		waiting.set(key, setTimeout(() => {
			waiting.delete(key);
			look(document);
		}, 300));
	};
	for (const document of vscode.workspace.textDocuments) look(document);
	context.subscriptions.push(found, vscode.workspace.onDidOpenTextDocument(look), vscode.workspace.onDidChangeTextDocument((e) => soon(e.document)), vscode.workspace.onDidCloseTextDocument((d) => {
		clearTimeout(waiting.get(d.uri.toString()));
		waiting.delete(d.uri.toString());
		found.delete(d.uri);
	}), vscode.workspace.onDidChangeConfiguration((e) => {
		if (e.affectsConfiguration("storelight")) for (const document of vscode.workspace.textDocuments) look(document);
	}), vscode.languages.registerCodeActionsProvider("sql", { provideCodeActions: (document, _range, { diagnostics }) => diagnostics.filter((d) => d.source === SOURCE && typeof d.code === "string").map((d) => {
		const rule = d.code;
		const fix = new vscode.CodeAction(`Storelight: allow this here (${rule})`, vscode.CodeActionKind.QuickFix);
		fix.diagnostics = [d];
		fix.edit = new vscode.WorkspaceEdit();
		fix.edit.insert(document.uri, new vscode.Position(d.range.start.line, 0), allowLine(document.getText(), d.range.start.line, rule));
		return fix;
	}) }, { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }), vscode.commands.registerCommand("storelight.checkFile", () => {
		const document = vscode.window.activeTextEditor?.document;
		if (!document || document.languageId !== "sql") return void vscode.window.showInformationMessage("Open a SQL file first.");
		const list = look(document);
		if (!wanted(document)) return void vscode.window.showInformationMessage("The check is turned off for this file in the settings of Storelight.");
		const stops = list.filter((d) => d.severity === vscode.DiagnosticSeverity.Warning).length;
		if (!list.length) return void vscode.window.showInformationMessage("Storelight found nothing that loses data or stops an app in this file.");
		vscode.window.showWarningMessage(`Storelight: ${stops} to stop for and ${list.length - stops} to look at in this file.`, "Show them").then((pick) => {
			if (pick) vscode.commands.executeCommand("workbench.actions.view.problems");
		});
	}), vscode.commands.registerCommand("storelight.open", () => {
		const terminal = vscode.window.createTerminal("Storelight");
		terminal.show();
		terminal.sendText("npx -y storelight@latest");
	}));
	if (typeof vscode.lm?.registerMcpServerDefinitionProvider === "function") context.subscriptions.push(vscode.lm.registerMcpServerDefinitionProvider("storelight.mcp", { provideMcpServerDefinitions: () => {
		if (!settings().get("mcp.enabled", true)) return [];
		const run = [
			"-y",
			"storelight@latest",
			"--mcp"
		];
		return [process.platform === "win32" ? new vscode.McpStdioServerDefinition("Storelight", "cmd", [
			"/c",
			"npx",
			...run
		]) : new vscode.McpStdioServerDefinition("Storelight", "npx", run)];
	} }));
}
function deactivate() {}
exports.activate = activate;
exports.deactivate = deactivate;

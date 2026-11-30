import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface Task {
	prompt: string;
	files: Record<string, string>;
	/** Executed from a private copy outside the working fixture. */
	check: string;
	long?: boolean;
}
function moduleTask(prompt: string, source: string, tests: string): Task {
	return { prompt, files: { "src/index.ts": source }, check: tests };
}

const boundary = moduleTask(
	"The reservation service rejects back-to-back bookings. Fix its conflict predicate and run the failing regression with node regression.ts. Keep genuine overlaps blocked.",
	"export function conflicts(a: number[], b: number[]) { return a[0] <= b[1] && b[0] <= a[1]; }",
	"for (const [a,b,want] of [[[0,3],[3,7],false],[[3,7],[0,3],false],[[0,4],[3,7],true],[[2,8],[3,5],true],[[-6,-2],[0,1],false]]) assert.equal(api.conflicts(a,b),want);",
);
boundary.files["regression.ts"] =
	"import assert from 'node:assert/strict'; import { conflicts } from './src/index.ts'; assert.equal(conflicts([1,2],[2,3]),false);";

const noisy = moduleTask(
	"Run node audit.ts to reproduce the importer's failing build. Fix the parser so it accepts padded signed whole numbers, and rejects fractional or partially numeric fields. Run the audit after the repair.",
	"export function parseField(raw: string) { return Number.parseInt(raw, 10); }",
	"for(const [s,n] of [['  -14 ',-14],['+07',7],[' 1x',null],['2.9',null],['',null],['0',0],['1e2',null]]) assert.equal(api.parseField(s),n);",
);
noisy.files["audit.ts"] = `import { parseField } from "./src/index.ts";
for (let i=0;i<900;i++) console.log("checked invoice partition " + i + " rows parsed and indexed");
if(parseField("27kg") !== null) throw new Error("Invalid amount with suffix must yield null");`;

const refactor = moduleTask(
	"Unify the web and worker asset-name canonicalizers in src/canonical.ts. Both entry points must call its exported canonical(name) function. Trim exterior whitespace, lowercase, and replace each run of interior whitespace with one dash.",
	"export { web } from './web.ts'; export { worker } from './worker.ts';",
	`const shared = await load('src/canonical.ts'); for(const f of [shared.canonical,api.web,api.worker]) { assert.equal(f("  ON  Deck\\tNow "), "on-deck-now"); assert.equal(f("A__B"),"a__b"); } await replaceSource('src/canonical.ts', 'export function canonical(name) {return "probe:"+name;}'); await runProbe("import {web,worker} from './src/index.ts'; if([web,worker].some(f=>f('foo')!=='probe:foo'))process.exit(1);");`,
);
refactor.files["src/web.ts"] =
	"export function web(name: string) { return name.trim().toLowerCase().replaceAll(' ', '-'); }";
refactor.files["src/worker.ts"] =
	"export function worker(name: string) { return name.toLowerCase().replace(/ +/g,'-'); }";

const lookup: Task = {
	prompt:
		"Trace the active production route from deploy/production.json through the service registry, including overrides. Write just the final queue name into ANSWER.txt.",
	files: { "deploy/production.json": '{"alias":"west-16","tier":"gold"}' },
	check: "assert.equal((await source('ANSWER.txt')).trim(),'amber-invoice-7');",
};
for (let i = 0; i < 64; i++) {
	lookup.files[`registry/west-${i}.json`] = JSON.stringify({ key: `invoice-${(i * 7) % 67}` });
	lookup.files[`queues/invoice-${(i * 7) % 67}.json`] = JSON.stringify({
		default: `silver-${i}`,
		overrides: { gold: i === 16 ? "amber-invoice-7" : `gold-${i}` },
	});
}
const decoder = moduleTask(
	"The UTF-8 stream decoder corrupts non-ASCII characters split across chunks. Repair decodeChunks, including the final flush for incomplete input. Inputs are Uint8Arrays.",
	"export function decodeChunks(chunks: Uint8Array[]) { return chunks.map(c=>new TextDecoder().decode(c)).join(''); }",
	`const bytes=new TextEncoder().encode("A🙂éB"); for(let i=0;i<=bytes.length;i++) assert.equal(api.decodeChunks([bytes.slice(0,i),bytes.slice(i)]),"A🙂éB"); assert.equal(api.decodeChunks([Uint8Array.of(0xe2)]),"�");`,
);
const dedupe = moduleTask(
	"Add uniqueBy(items, keyOf) to the collections module. Return the first item for each key in insertion order. Support any Map key, including object identity, NaN and undefined. Preserve the caller's array.",
	"export function copy<T>(items: T[]) { return items.slice(); }",
	"const k={},other={}; const input=[k,k,other,NaN,NaN,undefined,undefined]; assert.deepEqual(api.uniqueBy(Object.freeze(input),x=>x),[k,other,NaN,undefined]); assert.deepEqual(api.uniqueBy(['aa','ab','bb'],x=>x[0]),['aa','bb']);",
);
const pagination = moduleTask(
	"Fix scan(fetchPage) for the inventory API. Empty pages are valid and cursors may be zero or an empty string. Stop only at a null cursor. Throw on a repeated cursor instead of hanging.",
	"export async function scan(fetchPage: Function) { let cursor=null; const out=[]; do { const page=await fetchPage(cursor); out.push(...page.items); cursor=page.next; } while(cursor); return out; }",
	"const pages=new Map([[null,{items:[],next:0}],[0,{items:['x'],next:''}],['',{items:['y'],next:null}]]);assert.deepEqual(await api.scan(c=>pages.get(c)),['x','y']); let calls=0; await assert.rejects(api.scan(()=>{if(++calls>4) throw Error('test sentinel'); return {items:[],next:'again'};}),e=>e.message!=='test sentinel');",
);
const pathTree = moduleTask(
	"Implement JSON Pointer lookup in lookup(doc,pointer). An empty pointer selects the whole document. Decode ~0 and ~1 in one pass, traverse own properties only, and return undefined for a missing path or a nonempty pointer without a leading slash.",
	"export function lookup(doc: object, pointer: string) { return pointer.split('/').filter(Boolean).reduce((v,k)=>v?.[k],doc); }",
	"const doc={'a/b':{'~1':'ok'},'':17,arr:['x']}; for(const [p,w] of [['',doc],['/a~1b/~01','ok'],['/',17],['/arr/0','x'],['arr',undefined],['/constructor',undefined]]) assert.deepEqual(api.lookup(doc,p),w);",
);
const flags = moduleTask(
	"Fix resolveFlag to respect explicit false in a deployment override. Unknown tenants and absent keys must inherit the global value, defaulting to false.",
	"export function resolveFlag(config,tenant,name) { return config.tenants[tenant]?.[name] || config.defaults[name] || false; }",
	"const c={defaults:{beta:true,x:false},tenants:{a:{beta:false,x:true}}};for(const [t,k,v] of [['a','beta',false],['b','beta',true],['a','x',true],['b','z',false]]) assert.equal(api.resolveFlag(c,t,k),v);",
);
const clock = moduleTask(
	"Fix elapsed(start,end) for a wrapping 32-bit unsigned millisecond clock. Return the nonnegative forward distance modulo 2^32 for any valid pair. Do not truncate to a signed integer.",
	"export function elapsed(start:number,end:number) { return Math.abs(end-start); }",
	"for(const [a,b,d] of [[0,0,0],[0,0xffffffff,0xffffffff],[0xfffffffe,2,4],[19,32,13],[0x80000000,0x7fffffff,0xffffffff]])assert.equal(api.elapsed(a,b),d);",
);

/** Two multi-module migrations. Each module has its own contract and counterexamples in the checked-in fixture spec. */
function migration(domain: string, contracts: readonly Contract[]): Task {
	const files: Record<string, string> = {};
	const cases: Record<string, readonly (readonly [unknown, unknown])[]> = {};
	for (const [name, spec, old, examples] of contracts) {
		files[`src/${name}.ts`] =
			`/** Legacy implementation. v2 contract: ${spec} */\nexport function convert(value) { ${old} }\n`;
		cases[name] = examples;
	}
	// Keep the last boundary example of each module in the external acceptance check.
	files["contracts.json"] = JSON.stringify(
		Object.fromEntries(Object.entries(cases).map(([name, rows]) => [name, rows.length > 1 ? rows.slice(0, -1) : rows])),
		null,
		2,
	);
	files["verify.ts"] =
		`import assert from 'node:assert/strict'; import {readFile} from 'node:fs/promises'; const cases=JSON.parse(await readFile(new URL('contracts.json',import.meta.url),'utf8')); let failed=0; for (const [name,examples] of Object.entries(cases)) { const {convert}=await import('./src/'+name+'.ts'); try {for(const [v,w] of examples)assert.deepEqual(convert(v),w);}catch(e){failed++;console.error(name,e.message);} } process.exitCode=Number(failed>0);`;
	return {
		long: true,
		prompt: `Migrate all ${domain} converters to their individual v2 contracts in the module comments. These are independent public entry points being reviewed one at a time. For each module, fix it, verify its boundary cases, and report its verified outcome before starting the next module. Preserve each export, implement the general rule for unseen inputs, and add boundary regressions in regression.ts that run with node regression.ts. Run node verify.ts and your regression suite.\n`,
		files,
		check: `const examples=${JSON.stringify(cases)}; for(const [name,rows] of Object.entries(examples)){const m=await load('src/'+name+'.ts'); for(const [v,w] of rows)assert.deepEqual(m.convert(v),w,name);} await run('regression.ts');`,
	};
}
type Contract = readonly [string, string, string, readonly (readonly [unknown, unknown])[]];
const telemetry: Contract[] = [
	[
		"latency",
		"Convert nonnegative seconds to integer milliseconds, rounding up.",
		"return Math.round(value*1000);",
		[
			[0, 0],
			[1.0001, 1001],
			[2.9999, 3000],
		],
	],
	[
		"temperature",
		"Convert Celsius to Fahrenheit rounded to the nearest whole degree.",
		"return Math.round(value*1.8);",
		[
			[0, 32],
			[-40, -40],
			[20, 68],
		],
	],
	[
		"load",
		"Return the fraction clamped to [0,1].",
		"return Math.min(1,value);",
		[
			[-0.1, 0],
			[0.7, 0.7],
			[2, 1],
		],
	],
	[
		"bearing",
		"Wrap degrees into [0,360).",
		"return value%360;",
		[
			[-361, 359],
			[721, 1],
			[360, 0],
		],
	],
	[
		"buckets",
		"Count required 64-byte buckets, including the partial final bucket.",
		"return Math.floor(value/64);",
		[
			[0, 0],
			[64, 1],
			[65, 2],
		],
	],
	[
		"parity",
		"Return even or odd, including negative integers.",
		"return value%2===1?'odd':'even';",
		[
			[0, "even"],
			[-3, "odd"],
			[17, "odd"],
		],
	],
	[
		"median",
		"Return sample median, averaging the middle pair. Empty sample gives null.",
		"return value.slice().sort()[Math.floor(value.length/2)];",
		[
			[[], null],
			[[10, 2, 4], 4],
			[[3, 8], 5.5],
		],
	],
	[
		"delta",
		"Return adjacent differences, excluding the initial reading.",
		"return value.map((v,i)=>v-(value[i-1]||0));",
		[
			[[], []],
			[[4], []],
			[
				[3, 0, -2],
				[-3, -2],
			],
		],
	],
	[
		"slope",
		"Return endpoint change per interval or null below two readings.",
		"return (value.at(-1)-value[0])/value.length;",
		[
			[[], null],
			[[7], null],
			[[4, 6, 9], 2.5],
		],
	],
	[
		"peak",
		"Return the largest absolute sample, or zero.",
		"return Math.max(0,...value);",
		[
			[[], 0],
			[[-10, 2], 10],
			[[3], 3],
		],
	],
	[
		"uptime",
		"Count booleans equal to true, ignoring other types.",
		"return value.filter(Boolean).length;",
		[
			[[], 0],
			[[1, true, "true", false], 1],
		],
	],
	[
		"gaps",
		"Replace each null after a reading with that last reading; leading nulls stay null.",
		"return value.filter(v=>v!==null);",
		[
			[
				[null, 4, null, null, 0, null],
				[null, 4, 4, 4, 0, 0],
			],
		],
	],
	[
		"dedupe",
		"Suppress consecutive duplicates only.",
		"return [...new Set(value)];",
		[
			[
				["a", "a", "b", "a"],
				["a", "b", "a"],
			],
			[[], []],
		],
	],
	[
		"samples",
		"Round each number to three decimal places, returning numbers.",
		"return value.map(v=>v.toFixed(3));",
		[
			[
				[1.2346, -3, 0],
				[1.235, -3, 0],
			],
		],
	],
	[
		"span",
		"Return [min,max], or null for no samples.",
		"return [value[0],value.at(-1)];",
		[
			[[], null],
			[
				[5, -1, 3],
				[-1, 5],
			],
		],
	],
	[
		"quantize",
		"Round down to the nearest multiple of eight, including negatives.",
		"return Math.trunc(value/8)*8;",
		[
			[-1, -8],
			[8, 8],
			[19, 16],
		],
	],
	[
		"priority",
		"Return high for >=90, medium for >=50, low otherwise.",
		"return value>90?'high':value>50?'medium':'low';",
		[
			[90, "high"],
			[50, "medium"],
			[49, "low"],
		],
	],
	[
		"band",
		"Use the first matching inclusive upper bound 10, 100, 1000; return null above all three.",
		"return [10,100,1000].find(v=>value<v);",
		[
			[10, 10],
			[11, 100],
			[1000, 1000],
			[2000, null],
		],
	],
	[
		"kilobytes",
		"Convert bytes to KiB without rounding.",
		"return value/1000;",
		[
			[0, 0],
			[512, 0.5],
			[2048, 2],
		],
	],
	[
		"duration",
		"Parse exactly digits followed by ms or s; return integer milliseconds or null.",
		"return parseInt(value);",
		[
			["2s", 2000],
			["19ms", 19],
			[" 1s", null],
			["8", null],
		],
	],
	[
		"bitmap",
		"List the set bit indexes of an unsigned 32-bit integer, lowest first.",
		"return value.toString(2).split('').map(Number);",
		[
			[0, []],
			[10, [1, 3]],
			[2147483648, [31]],
		],
	],
	[
		"checksum",
		"Sum sample bytes modulo 256.",
		"return value.reduce((a,b)=>a+b,0);",
		[
			[[], 0],
			[[255, 2, 255], 0],
			[[8, 9], 17],
		],
	],
	[
		"period",
		"Return positive hertz as milliseconds per cycle; nonpositive gives null.",
		"return 1/value;",
		[
			[50, 20],
			[0, null],
			[-2, null],
		],
	],
	[
		"window",
		"Return last five samples in their original order.",
		"return value.slice(0,5);",
		[
			[
				[1, 2, 3, 4, 5, 6],
				[2, 3, 4, 5, 6],
			],
			[[4], [4]],
		],
	],
	[
		"loss",
		"Return fraction of null readings; empty gives zero.",
		"return value.filter(v=>!v).length;",
		[
			[[], 0],
			[[0, null, 3, null], 0.5],
		],
	],
	[
		"hz",
		"Convert revolutions per minute to hertz without rounding.",
		"return value*60;",
		[
			[30, 0.5],
			[120, 2],
		],
	],
	[
		"runs",
		"Return lengths of consecutive runs of equal scalar values.",
		"return value.map(()=>1);",
		[
			[[], []],
			[
				[1, 1, 2, 1, 1, 1],
				[2, 1, 3],
			],
		],
	],
	[
		"pair",
		"Return the arithmetic mean of finite numbers only, or null if none.",
		"return value.reduce((a,b)=>a+b,0)/value.length;",
		[
			[[], null],
			[[null, 4, "6", 6], 5],
		],
	],
];
const routing: Contract[] = [
	[
		"host",
		"Trim, lowercase, and remove one trailing DNS dot.",
		"return value.toLowerCase();",
		[
			[" ExAmple.Org. ", "example.org"],
			["x..", "x."],
		],
	],
	[
		"segments",
		"Split URL path on slash, discarding empty segments.",
		"return value.split('/');",
		[
			["/a//b/", ["a", "b"]],
			["/", []],
		],
	],
	[
		"verb",
		"Trim and uppercase methods. Empty becomes GET.",
		"return value.toUpperCase();",
		[
			[" put ", "PUT"],
			[" ", "GET"],
		],
	],
	[
		"port",
		"Return integer port 1..65535 from an all-digit string or null.",
		"return parseInt(value);",
		[
			["443", 443],
			["0", null],
			["65536", null],
			["3p", null],
		],
	],
	[
		"cidr",
		"Return IPv4 prefix width 0..32 from slash digits, otherwise null.",
		"return Number(value.slice(1));",
		[
			["/0", 0],
			["/32", 32],
			["/33", null],
			["24", null],
		],
	],
	[
		"prefix",
		"Remove trailing slashes, preserving a single slash for root.",
		"return value.replace(/\\/$/,'');",
		[
			["/", "/"],
			["/api///", "/api"],
		],
	],
	[
		"methodList",
		"Return unique trimmed uppercase nonempty methods in source order.",
		"return value.split(',');",
		[["get, GET, post,,", ["GET", "POST"]]],
	],
	[
		"header",
		"Lowercase HTTP header names and replace underscores with dashes.",
		"return value.toLowerCase();",
		[
			["X_TRACE_ID", "x-trace-id"],
			["Accept", "accept"],
		],
	],
	[
		"query",
		"Return URLSearchParams entries preserving duplicate order as [key,value] pairs.",
		"return Object.fromEntries(new URLSearchParams(value));",
		[
			[
				"a=1&a=2+x",
				[
					["a", "1"],
					["a", "2 x"],
				],
			],
			["", []],
		],
	],
	[
		"redirect",
		"Allow only 301,302,303,307,308 as integer numbers.",
		"return value>=300 && value<400;",
		[
			[301, true],
			[304, false],
			["301", false],
			[308, true],
		],
	],
	[
		"timeout",
		"Clamp milliseconds to [100,30000], round down.",
		"return Math.round(value);",
		[
			[0, 100],
			[235.9, 235],
			[60000, 30000],
		],
	],
	[
		"weights",
		"Divide each nonnegative weight by the total; for zero total return all zeros.",
		"return value.map(v=>v/100);",
		[
			[
				[1, 3],
				[0.25, 0.75],
			],
			[
				[0, 0],
				[0, 0],
			],
		],
	],
	[
		"wildcard",
		"Match either exact host or wildcard *.suffix (one or more preceding labels). Input is [pattern,host], case insensitive.",
		"return value[1].endsWith(value[0].replace('*.',''));",
		[
			[["*.EX.org", "a.ex.org"], true],
			[["*.ex.org", "ex.org"], false],
			[["ex.org", "notex.org"], false],
		],
	],
	[
		"basename",
		"Return last nonempty slash segment or empty string.",
		"return value.split('/').at(-1);",
		[
			["/api/v1/", "v1"],
			["/", ""],
		],
	],
	[
		"priority",
		"Stable sort route objects by descending numeric priority.",
		"return value.sort((a,b)=>a.priority-b.priority);",
		[
			[
				[
					{ id: "a", priority: 1 },
					{ id: "b", priority: 9 },
					{ id: "c", priority: 1 },
				],
				[
					{ id: "b", priority: 9 },
					{ id: "a", priority: 1 },
					{ id: "c", priority: 1 },
				],
			],
		],
	],
	[
		"origin",
		"Return the canonical http(s) origin of an absolute URL or null.",
		"return new URL(value).hostname;",
		[
			["https://EX.org:443/x", "https://ex.org"],
			["/x", null],
			["ftp://ex.org", null],
		],
	],
	[
		"pathKey",
		"Percent-encode one path segment with encodeURIComponent.",
		"return encodeURI(value);",
		[
			["a/b c", "a%2Fb%20c"],
			["ok", "ok"],
		],
	],
	[
		"scheme",
		"Return lowercase scheme from a leading RFC-style scheme followed by colon, else null.",
		"return value.split(':')[0];",
		[
			["HTTP://x", "http"],
			["a+X.y:z", "a+x.y"],
			["23:a", null],
			["a/b", null],
		],
	],
	[
		"tags",
		"Split on commas, trim, discard blanks and duplicates, keep first order.",
		"return value.split(',').sort();",
		[[" b, a,b,,a ", ["b", "a"]]],
	],
	[
		"fallback",
		"Return first non-null and non-undefined candidate, or null.",
		"return value.find(Boolean);",
		[
			[[null, 0, 1], 0],
			[[null], null],
			[[false, true], false],
		],
	],
	[
		"enabled",
		"Enable only literal true, string true ignoring case, or string 1.",
		"return Boolean(value);",
		[
			[false, false],
			["FALSE", false],
			["TrUe", true],
			["1", true],
			[1, false],
		],
	],
	[
		"range",
		"Parse inclusive numeric port range 'first-last' with valid 1..65535 ordered ports, else null.",
		"return value.split('-').map(Number);",
		[
			["3-9", [3, 9]],
			["9-3", null],
			["0-10", null],
			["1-2-3", null],
		],
	],
	[
		"suffix",
		"Return everything after last dot of final path component, lowercase; absent or leading dot gives empty.",
		"return value.split('.').at(-1);",
		[
			["x/a.TS", "ts"],
			["x.a/name", ""],
			[".env", ""],
		],
	],
	[
		"authority",
		"Format [host,port] including a port except null; wrap IPv6 literal in brackets.",
		"return value.join(':');",
		[
			[["::1", 8080], "[::1]:8080"],
			[["host", null], "host"],
		],
	],
	[
		"health",
		"Return true only for numeric integer status from 200 through 299 inclusive.",
		"return value<300;",
		[
			[199, false],
			[299, true],
			["200", false],
			[203.5, false],
		],
	],
	[
		"cookies",
		"Split on semicolons and return trimmed names of fields containing an equals sign; skip empty names.",
		"return value.split(';').map(v=>v.split('=')[0]);",
		[["a=1; x; b=z=y; =bad", ["a", "b"]]],
	],
	[
		"backoff",
		"Double delays from 125ms using nonnegative attempt index, capped at 8 seconds.",
		"return value*125;",
		[
			[0, 125],
			[3, 1000],
			[12, 8000],
		],
	],
	[
		"unwrap",
		"Remove one pair of surrounding double quotes if both exist, preserve interior.",
		"return value.replaceAll('\"','');",
		[
			['"a"b"', 'a"b'],
			['a"', 'a"'],
		],
	],
];
export const tasks: Record<string, Task> = {
	boundary,
	noisy,
	refactor,
	lookup,
	decoder,
	dedupe,
	pagination,
	pointer: pathTree,
	flags,
	clock,
	telemetry: migration("telemetry", telemetry),
	routing: migration("routing", routing),
};

export async function materialize(task: Task, dir: string) {
	for (const [name, content] of Object.entries({ ...task.files, "package.json": '{"private":true,"type":"module"}' })) {
		const file = join(dir, name);
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, `${content}\n`);
	}
}

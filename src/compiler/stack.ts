/**
 * When a program does not fit the stack (a frame over the SBPF limit, a call that passes arguments past its frame, a
 * v1/v2 call path over 256 KiB), the build lays it out another way before it gives up, in a fixed order, measuring
 * with clang after each step:
 *
 *   1. scope: the statements of each function that does not fit (and of the helpers inlined into it) get C blocks of
 *      their own, so clang can give the temporaries of different statements one slot. No behaviour changes.
 *   2. noinline: helpers inlined into a function that does not fit are kept out of line, as if each were `@noinline`
 *      (largest frame first; never one the program marks `@inline`, one that takes a function, or one clang already
 *      keeps out of line). No behaviour changes; about 10 compute units per call.
 *   3. heap: lists and structs of an instruction that does not fit are kept on the heap, as if each were `@heap`
 *      (largest first, while the instruction's heap locals together fit in the heap; never one marked `@stack`).
 *      About 17 compute units per declaration and its bytes of heap.
 *
 * A program that fits builds as before: none of this runs, and its bytes do not change. Every decision comes from the
 * source and clang's measurements, in a fixed order, so the same sources and toolchain give the same layout and bytes
 * (`typesol verify` and --docker builds run the same steps). `const STACK_AUTO = false` (or `--stack-auto off`) turns
 * it off: the build then fails as it would without it.
 */
import ts from "typescript";
import type { Helper, ProgramModel } from "./model.js";
import type { HeapCandidate, StackPlan } from "./emit/shared.js";
import { STACK_FRAME, STACK_FRAME_V1, StackLimitError, type Sbpf, type StackFailure } from "./toolchain.js";

/** What the build did to make a program fit, recorded in `<name>.build.json` as `stack.actions` and printed as notes. */
export type StackAction =
  | { action: "scope"; function: string; for: string }
  | { action: "noinline"; helper: string; for: string; calls: "in a loop" | "outside loops" }
  | { action: "heap"; local: string; at: string; bytes: number; for: string };

export interface StackReport {
  actions: StackAction[];
  /** The frames (bytes, measured by clang) of the functions that did not fit, before and after. */
  frames: Record<string, { before?: number; after?: number }>;
}

/** The build steps the ladder runs, so that it can be tested without clang. */
export interface StackSteps<G extends { c: string; model: ProgramModel }> {
  /** Generate the program's C with a layout (candidates is set: the emitter lists the heap candidates in it). */
  generate(plan: StackPlan): G;
  /** Compile and link `c` (throwing as the build does); `brief`: no second compile to explain a frame error. */
  compile(c: string, brief: boolean): void;
  /** The frame of every function clang keeps in the object of `c`. */
  measure(c: string): Map<string, number>;
}

/** At most this many layouts are tried after the first build fails. */
const ROUNDS = 12;
/** At most this many rounds of noinline for one function (each round keeps out of line what should be enough). */
const NOINLINE_ROUNDS = 4;
/** Bytes kept free beyond what a frame is over by, when choosing locals for the heap (clang's padding and spills). */
const MARGIN = 128;

/** How the program names a C function: "instruction f", "helper g()", "a loop of instruction f". */
export function describeFunction(fn: string): string {
  const loop = /^(.*)__loop\d+$/.exec(fn);
  if (loop) return `a loop of ${describeFunction(loop[1]!)}`;
  if (fn.startsWith("ix_")) return `instruction ${fn.slice(3)}`;
  if (fn.startsWith("fn_")) return `helper ${fn.slice(3)}()`;
  return fn;
}

/** The C function that emits `fn`: an outlined loop's is the instruction or helper it was moved out of. */
const ownerOf = (fn: string) => fn.replace(/__loop\d+$/, "");

/** The generated C's functions: body lines, whether declared noinline, and the helpers and loops each calls. */
export function cFunctionsOf(c: string): Map<string, { body: string[]; noinline: boolean }> {
  const out = new Map<string, { body: string[]; noinline: boolean }>();
  let current: string[] | undefined;
  for (const l of c.split("\n")) {
    const m = /^(__attribute__\(\(noinline\)\) )?static (__attribute__\(\(noinline\)\) )?uint64_t ((?:fn|ix)_\w+)\(.*\) \{$/.exec(l);
    if (m) {
      current = [];
      out.set(m[3]!, { body: current, noinline: !!(m[1] || m[2]) });
    } else if (l === "}") current = undefined;
    else current?.push(l);
  }
  return out;
}

/**
 * The helpers whose bodies clang may inline into `fn`, directly or through other such helpers, each with whether a
 * call on the way is inside a loop. Helpers declared noinline (and loops moved out) have frames of their own.
 */
export function inlinedInto(fns: ReturnType<typeof cFunctionsOf>, fn: string): Map<string, boolean> {
  const out = new Map<string, boolean>();
  const visit = (f: string, inLoop: boolean) => {
    const loops: boolean[] = [];
    for (const raw of fns.get(f)?.body ?? []) {
      const l = raw.replace(/"(?:[^"\\]|\\.)*"/g, '""');
      // A line closing a block first ("} else {") pops before it pushes.
      let at = 0;
      for (const ch of l) {
        if (ch === "}") loops.pop();
        else if (ch === "{") loops.push(/^\s*(?:while|for|do)\b/.test(l.slice(0, at)));
        at++;
      }
      const loop = inLoop || loops.some(Boolean) || /^\s*(?:while|for)\b/.test(l);
      for (const call of l.matchAll(/\b(fn_\w+)\(/g)) {
        const callee = call[1]!;
        const info = fns.get(callee);
        if (!info || info.noinline || /__loop\d+$/.test(callee)) continue;
        const seen = out.get(callee);
        if (seen === undefined || (!seen && loop)) {
          out.set(callee, loop || !!seen);
          visit(callee, loop);
        }
      }
    }
  };
  visit(fn, false);
  return out;
}

/** The SBPF frame limit of one function. */
const frameLimit = (sbpf: Sbpf) => (sbpf === "v0" ? STACK_FRAME : STACK_FRAME_V1);

/**
 * Build `steps`, laying the program out another way when it does not fit the stack (see the module comment). Returns
 * the generated program that built, and what was done (undefined when it built as it is). Throws the first build's
 * error when nothing made it fit, with a line saying what was tried, and that error alone when `auto` is false.
 */
export function buildWithStackLayout<G extends { c: string; model: ProgramModel }>(
  steps: StackSteps<G>,
  first: G,
  opts: { auto: boolean; sbpf: Sbpf },
): { gen: G; report?: StackReport } {
  try {
    steps.compile(first.c, false);
    return { gen: first };
  } catch (e) {
    if (!(e instanceof StackLimitError) || !opts.auto) throw e;
    return relayout(steps, first, e, opts.sbpf);
  }
}

function relayout<G extends { c: string; model: ProgramModel }>(
  steps: StackSteps<G>,
  first: G,
  original: StackLimitError,
  sbpf: Sbpf,
): { gen: G; report?: StackReport } {
  const model = first.model;
  const helpers = new Map<string, Helper>([...model.helpers.values()].map((h) => [`fn_${h.name}`, h]));
  const scope = new Set<string>();
  const noinline = new Set<string>();
  const heap = new Set<string>();
  const actions: StackAction[] = [];
  const frames: StackReport["frames"] = {};
  const noinlineRounds = new Map<string, number>();
  const skipped: string[] = [];
  /** Each candidate helper's own frame, measured with every candidate out of line. */
  let ownFrames: Map<string, number> | undefined;

  let failures = original.failures;
  let gen = first;
  let measured: Map<string, number>;
  try {
    measured = steps.measure(first.c);
  } catch {
    measured = new Map();
  }
  for (const f of failures) if (f.fn !== "entrypoint") frames[f.fn] = { before: f.kind === "path" ? measured.get(f.fn) : (f.bytes ?? measured.get(f.fn)) };
  /** The heap candidates the last generate listed (none yet: the first build was generated without a layout). */
  let candidates: HeapCandidate[] | undefined;
  const plan = (extra: Partial<StackPlan> = {}): StackPlan => ({ scope, noinline, heap, candidates: [], ...extra });

  const tried = () =>
    actions.length
      ? `\nTo fit, the build also tried (it did not fit with these either; with const STACK_AUTO = false it does not try): ${actions.map(describeAction).join("; ")}` +
        (skipped.length ? `; not moved to the heap: ${[...new Set(skipped)].join("; ")}` : "")
      : skipped.length
        ? `\nTo fit, the build would have moved locals to the heap, but they do not fit there: ${[...new Set(skipped)].join("; ")}`
        : "";

  for (let round = 0; round < ROUNDS; round++) {
    const fns = cFunctionsOf(gen.c);
    // The functions that did not fit, in a fixed order (the instruction on a v1/v2 path, or each on it).
    const failing = [...new Map(failures.map((f) => [f.fn, f])).values()].sort((a, b) => (a.fn < b.fn ? -1 : a.fn > b.fn ? 1 : 0));
    const onPath = (f: StackFailure) => (f.kind === "path" ? (f.path?.map((p) => p.fn).filter((n) => fns.has(n)) ?? []) : [f.fn]);

    // 1. Scope the temporaries of each function that does not fit, and of the helpers inlined into it.
    let changed = false;
    for (const f of failing)
      for (const fn of onPath(f)) {
        const owner = ownerOf(fn);
        if (!fns.has(owner) && !fns.has(fn)) continue;
        const add = [owner, ...[...inlinedInto(fns, fn).keys()].sort()].filter((n) => !scope.has(n));
        for (const n of add) {
          scope.add(n);
          actions.push({ action: "scope", function: describeFunction(n), for: describeFunction(fn) });
          changed = true;
        }
      }

    // 2. Keep helpers out of line (not for a v1/v2 path: that only adds frames to it).
    if (!changed) {
      for (const f of failing) {
        if (f.kind === "path" || !fns.has(f.fn)) continue;
        const done = noinlineRounds.get(f.fn) ?? 0;
        if (done >= NOINLINE_ROUNDS) continue;
        const inlined = inlinedInto(fns, f.fn);
        const candidates = [...inlined.keys()].filter((n) => {
          const h = helpers.get(n);
          return (
            !!h &&
            !h.noinline &&
            !h.inline &&
            !noinline.has(n) &&
            // A helper that takes a function is expanded where it is given a closure; keep its C as it is.
            !h.node.parameters.some((p) => !!p.type && ts.isFunctionTypeNode(p.type))
          );
        });
        if (!candidates.length) continue;
        // Measured with every candidate out of line: each one's own frame, and what this function's frame would be.
        // (A helper clang keeps out of line may still be inlined at some calls: that it has a frame says little.)
        const probe = steps.generate(plan({ noinline: new Set([...noinline, ...candidates]) }));
        const sizes = steps.measure(probe.c);
        ownFrames = new Map([...(ownFrames ?? []), ...candidates.map((n) => [n, sizes.get(n) ?? 0] as [string, number])]);
        const now = measured.get(f.fn);
        if (now !== undefined && (sizes.get(f.fn) ?? now) >= now) {
          // Out of line, they would not make this frame smaller.
          noinlineRounds.set(f.fn, NOINLINE_ROUNDS);
          continue;
        }
        const ranked = candidates
          .filter((n) => (ownFrames!.get(n) ?? 0) > 0)
          .sort((a, b) => Number(inlined.get(a)) - Number(inlined.get(b)) || ownFrames!.get(b)! - ownFrames!.get(a)! || (a < b ? -1 : a > b ? 1 : 0));
        const over = f.kind === "call" ? 1 : Math.max(1, (f.bytes ?? measured.get(f.fn) ?? 0) - (f.limit ?? frameLimit(sbpf)));
        let gained = 0;
        for (const n of ranked) {
          if (gained >= over) break;
          noinline.add(n);
          gained += ownFrames!.get(n)!;
          actions.push({ action: "noinline", helper: describeFunction(n), for: describeFunction(f.fn), calls: inlined.get(n) ? "in a loop" : "outside loops" });
          changed = true;
        }
        if (gained) noinlineRounds.set(f.fn, done + 1);
      }
    }

    // 3. Keep an instruction's own lists and structs on the heap.
    if (!changed) {
      const kib = model.constants.get("HEAP_SIZE_KIB")?.value;
      const room = (typeof kib === "bigint" ? Number(kib) : 32) * 1024 - 8;
      const byKey = new Map<string, HeapCandidate>();
      if (!candidates) {
        const p = plan();
        steps.generate(p);
        candidates = p.candidates!;
      }
      for (const c of candidates) if (!byKey.has(c.key)) byKey.set(c.key, c);
      const all = [...byKey.values()];
      for (const f of failing) {
        const where = onPath(f).filter((fn) => ownerOf(fn).startsWith("ix_"));
        if (!where.length) continue;
        const ix = ownerOf(where[0]!);
        // Held in the frame that does not fit: declared in that C function's body.
        const held = (c: HeapCandidate) =>
          where.some((fn) => (fns.get(fn)?.body ?? []).some((l) => new RegExp(`^\\s*[A-Za-z_]\\w*\\s+${c.c}(?:\\[|;)`).test(l)));
        let used = all.filter((c) => c.fn === ix && (c.heap || heap.has(c.key))).reduce((n, c) => n + c.bytes, 0);
        const ranked = all
          .filter((c) => c.fn === ix && !c.heap && !c.stack && !heap.has(c.key) && held(c))
          .sort((a, b) => b.bytes - a.bytes || (a.at < b.at ? -1 : a.at > b.at ? 1 : 0) || (a.key < b.key ? -1 : 1));
        const limit = f.limit ?? frameLimit(sbpf);
        const size = f.kind === "path" ? (f.bytes ?? 0) : (f.bytes ?? measured.get(f.fn) ?? limit);
        const need = Math.max(0, size - limit) + MARGIN;
        let moved = 0;
        for (const c of ranked) {
          if (moved >= need) break;
          if (used + c.bytes > room) {
            skipped.push(
              `${c.name} (${c.at}) takes ${c.bytes} bytes, and the heap holds ${room}${used ? ` (${used} of them taken by the instruction's other heap locals)` : ""}`,
            );
            continue;
          }
          heap.add(c.key);
          used += c.bytes;
          moved += c.bytes;
          actions.push({ action: "heap", local: c.name, at: c.at, bytes: c.bytes, for: describeFunction(f.fn) });
          changed = true;
        }
      }
    }
    if (!changed) break;

    const p = plan();
    gen = steps.generate(p);
    candidates = p.candidates!;
    try {
      steps.compile(gen.c, true);
    } catch (e) {
      if (!(e instanceof StackLimitError))
        throw new StackLimitError(
          original.failures,
          `${original.message}\nTo fit, the build tried another layout, and it did not compile (please report this with the program): ${(e as Error).message.split("\n").slice(0, 3).join(" ")}`,
        );
      failures = e.failures;
      try {
        measured = steps.measure(gen.c);
      } catch {
        measured = new Map();
      }
      continue;
    }
    let after = new Map<string, number>();
    try {
      after = steps.measure(gen.c);
    } catch {
      /* the frames after are not known */
    }
    for (const fn of Object.keys(frames)) frames[fn]!.after = after.get(fn);
    return { gen, report: { actions, frames } };
  }
  throw new StackLimitError(original.failures, original.message + tried());
}

/** One action as a note's text. */
export function describeAction(a: StackAction): string {
  switch (a.action) {
    case "scope":
      return a.function === a.for
        ? `the temporaries of ${a.for} put in blocks of their own`
        : `the temporaries of ${a.function} (inlined into ${a.for}) put in blocks of their own`;
    case "noinline":
      return `${a.helper} kept out of line, for ${a.for} (about 10 compute units more per call; called ${a.calls})`;
    case "heap":
      return `${a.local} (${a.at}) of ${a.for.replace(/^a loop of /, "")} kept on the heap: ${a.bytes} bytes of heap, about 17 compute units`;
  }
}

/** The notes a build prints for what it did: one per action, then the frames before and after. */
export function stackNotes(report: StackReport, sbpf: Sbpf): string[] {
  const limit = frameLimit(sbpf);
  return [
    ...Object.entries(report.frames).map(
      ([fn, f]) =>
        `${describeFunction(fn)} did not fit the stack${f.before !== undefined ? ` (${f.before} bytes` + (f.before > limit ? `; SBPF ${sbpf} allows ${limit})` : ")") : ""}${f.after !== undefined ? `; now ${f.after} bytes` : ""}`,
    ),
    ...report.actions.map(describeAction),
  ];
}

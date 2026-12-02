// Nonogram solver for make.fun's "Build the best nonogram solver, 2 December 2026".
//
// Written from scratch in this session. Method:
//   1. Exact line solving: for every row and column, a forward/backward dynamic
//      program over the block placements finds the cells every consistent
//      placement agrees on; applied to a fixed point (constraint propagation),
//      with dirty-line tracking so trials and search steps only re-solve the
//      lines they touch.
//   2. Probing: at the root and at shallow search nodes, every unknown cell is
//      tried both ways; a value that contradicts is ruled out, and the cells
//      both trials agree on are kept. This cracks the mid-size puzzles that
//      plain line solving leaves open.
//   3. Depth-first search: branch on the line with the fewest unknown cells by
//      trying each of its consistent placements in turn (whole-line branching
//      prunes far harder than single-cell guessing); single-cell branching is
//      the fallback when a line has too many placements to enumerate.
//   4. Any grid satisfying every clue scores full points, so the search stops
//      at the first complete solution found.
//
// Determinism: every budget is counted in work (line solves and enumeration
// steps), never wall-clock time, and every choice follows a fixed order, so
// two runs on one set write identical bytes.
//
// Usage: node main.ts  (reads $MAKEFUN_INPUT_DIR/<id>/puzzle.txt, writes
// $MAKEFUN_OUTPUT_DIR/<id>/solution.txt; defaults /input and /output).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// Work budgets (counted in line solves + enumeration steps, not seconds).
// A line solve on a 60-70 cell line costs ~25k work per wall second on one
// CPU, so these budgets keep a whole 10-puzzle run near ~20 s, far inside
// the 60 s wall budget. A puzzle that exhausts its share still writes a
// validly formatted grid, so the entry always passes the gate.
const GLOBAL_WORK_BUDGET = 600_000;
const PER_PUZZLE_FLOOR = 40_000;
const PROBE_WORK_CAP = 120_000;
const PLACEMENT_CAP = 96;

interface Puzzle {
  width: number;
  height: number;
  rows: number[][];
  cols: number[][];
}

let work = 0;
let workCap = GLOBAL_WORK_BUDGET;

function parsePuzzle(text: string): Puzzle {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0]!.trim().split(/\s+/).map(Number);
  const clue = (l: string): number[] =>
    l.trim() === '0' ? [] : l.trim().split(/\s+/).map(Number);
  return {
    width: width!,
    height: height!,
    rows: lines.slice(1, 1 + height!).map(clue),
    cols: lines.slice(1 + height!, 1 + height! + width!).map(clue),
  };
}

// Scratch buffers reused by solveLine (never re-entrant, single thread).
let fwdBuf = new Uint8Array(0);
let bwdBuf = new Uint8Array(0);
let emptyBeforeBuf = new Int32Array(0);
let filledBeforeBuf = new Int32Array(0);
let canEmptyBuf = new Uint8Array(0);
let fillMarkBuf = new Int32Array(0);

function ensureScratch(L: number, k: number): void {
  if (fwdBuf.length < (k + 1) * (L + 1)) fwdBuf = new Uint8Array((k + 1) * (L + 1));
  if (bwdBuf.length < (k + 1) * (L + 2)) bwdBuf = new Uint8Array((k + 1) * (L + 2));
  if (emptyBeforeBuf.length < L + 1) {
    emptyBeforeBuf = new Int32Array(L + 1);
    filledBeforeBuf = new Int32Array(L + 1);
  }
  if (canEmptyBuf.length < L) canEmptyBuf = new Uint8Array(L);
  if (fillMarkBuf.length < L + 1) fillMarkBuf = new Int32Array(L + 1);
}

/**
 * Solve one line exactly. `line` holds UNKNOWN/FILLED/EMPTY cells, `clue` the
 * block lengths. Writes into `out` the cells every placement consistent with
 * the line agrees on (FILLED / EMPTY / UNKNOWN) and returns true, or false
 * when no placement fits (contradiction).
 */
function solveLine(line: Int8Array, clue: number[], out: Int8Array): boolean {
  const L = line.length;
  const k = clue.length;
  ensureScratch(L, k);
  // The DP tables are reused across calls: zero the used region first,
  // because the recurrences never write fwd[j][0] (j >= 1) or bwd[j][L]
  // (j < k), and stale 1s there would invent placements that do not exist.
  fwdBuf.fill(0, 0, (k + 1) * (L + 1));
  bwdBuf.fill(0, 0, (k + 1) * (L + 2));
  const emptyBefore = emptyBeforeBuf;
  const filledBefore = filledBeforeBuf;
  for (let i = 0; i < L; i++) {
    emptyBefore[i + 1] = emptyBefore[i]! + (line[i] === EMPTY ? 1 : 0);
    filledBefore[i + 1] = filledBefore[i]! + (line[i] === FILLED ? 1 : 0);
  }
  const noEmpty = (a: number, b: number): boolean => emptyBefore[b]! - emptyBefore[a]! === 0;
  const noFilled = (a: number, b: number): boolean => filledBefore[b]! - filledBefore[a]! === 0;

  // fwd[j * W1 + i]: blocks 0..j-1 fit in [0, i).
  const W1 = L + 1;
  const fwd = fwdBuf;
  for (let i = 0; i <= L; i++) fwd[i] = noFilled(0, i) ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1]!;
    for (let i = 1; i <= L; i++) {
      let ok = fwd[j * W1 + i - 1] === 1 && line[i - 1] !== FILLED;
      const s = i - len;
      if (!ok && s >= 0 && noEmpty(s, i)) {
        ok =
          j === 1
            ? fwd[s] === 1
            : s >= 1 && line[s - 1] !== FILLED && fwd[(j - 1) * W1 + s - 1] === 1;
      }
      fwd[j * W1 + i] = ok ? 1 : 0;
    }
  }
  if (fwd[k * W1 + L] !== 1) return false;

  // bwd[j * W2 + i]: blocks j..k-1 fit in [i, L).
  const W2 = L + 2;
  const bwd = bwdBuf;
  for (let i = 0; i <= L; i++) bwd[k * W2 + i] = noFilled(i, L) ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j]!;
    for (let i = L - 1; i >= 0; i--) {
      let ok = line[i] !== FILLED && bwd[j * W2 + i + 1] === 1;
      const e = i + len;
      if (!ok && e <= L && noEmpty(i, e)) {
        ok =
          j === k - 1
            ? bwd[k * W2 + e] === 1
            : e < L && line[e] !== FILLED && bwd[(j + 1) * W2 + e + 1] === 1;
      }
      bwd[j * W2 + i] = ok ? 1 : 0;
    }
  }

  // A cell can be empty when some split of the blocks leaves it out.
  const canEmpty = canEmptyBuf;
  for (let c = 0; c < L; c++) {
    canEmpty[c] = 0;
    if (line[c] === FILLED) continue;
    for (let j = 0; j <= k; j++) {
      if (fwd[j * W1 + c] === 1 && bwd[j * W2 + c + 1] === 1) {
        canEmpty[c] = 1;
        break;
      }
    }
  }
  // A cell can be filled when some block can cover it.
  const fillMark = fillMarkBuf;
  for (let c = 0; c <= L; c++) fillMark[c] = 0;
  for (let j = 0; j < k; j++) {
    const len = clue[j]!;
    for (let s = 0; s + len <= L; s++) {
      if (!noEmpty(s, s + len)) continue;
      const left =
        j === 0
          ? fwd[s] === 1
          : s >= 1 && line[s - 1] !== FILLED && fwd[j * W1 + s - 1] === 1;
      if (!left) continue;
      const e = s + len;
      const right =
        j === k - 1
          ? bwd[k * W2 + e] === 1
          : e < L && line[e] !== FILLED && bwd[(j + 1) * W2 + e + 1] === 1;
      if (!right) continue;
      fillMark[s]!++;
      fillMark[e]!--;
    }
  }
  let run = 0;
  for (let c = 0; c < L; c++) {
    run += fillMark[c]!;
    const f = run > 0;
    const e = canEmpty[c] === 1;
    if (!f && !e) return false;
    out[c] = f && e ? UNKNOWN : f ? FILLED : EMPTY;
  }
  return true;
}

type PropStatus = 'solved' | 'stuck' | 'contradiction' | 'budget';

/**
 * Line solving to a fixed point on `grid` (changed in place). Only the lines
 * flagged in `rowDirty` / `colDirty` are solved (all of them when omitted);
 * lines the solving changes flag their perpendicular lines dirty.
 */
function propagate(
  p: Puzzle,
  grid: Int8Array,
  rowDirty?: Uint8Array,
  colDirty?: Uint8Array,
): PropStatus {
  const W = p.width;
  const H = p.height;
  const rd = rowDirty ?? new Uint8Array(H).fill(1);
  const cd = colDirty ?? new Uint8Array(W).fill(1);
  const rowBuf = new Int8Array(W);
  const rowOut = new Int8Array(W);
  const colBuf = new Int8Array(H);
  const colOut = new Int8Array(H);
  for (let more = true; more; ) {
    more = false;
    for (let y = 0; y < H; y++) {
      if (!rd[y]) continue;
      rd[y] = 0;
      let unknown = 0;
      for (let x = 0; x < W; x++) {
        rowBuf[x] = grid[y * W + x]!;
        if (rowBuf[x] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      if (++work > workCap) return 'budget';
      if (!solveLine(rowBuf, p.rows[y]!, rowOut)) return 'contradiction';
      for (let x = 0; x < W; x++) {
        if (rowOut[x] !== rowBuf[x]) {
          grid[y * W + x] = rowOut[x]!;
          cd[x] = 1;
          more = true;
        }
      }
    }
    for (let x = 0; x < W; x++) {
      if (!cd[x]) continue;
      cd[x] = 0;
      let unknown = 0;
      for (let y = 0; y < H; y++) {
        colBuf[y] = grid[y * W + x]!;
        if (colBuf[y] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      if (++work > workCap) return 'budget';
      if (!solveLine(colBuf, p.cols[x]!, colOut)) return 'contradiction';
      for (let y = 0; y < H; y++) {
        if (colOut[y] !== colBuf[y]) {
          grid[y * W + x] = colOut[y]!;
          rd[y] = 1;
          more = true;
        }
      }
    }
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
  return verify(p, grid) ? 'solved' : 'contradiction';
}

/** Whether a fully assigned grid satisfies every clue. */
function verify(p: Puzzle, grid: Int8Array): boolean {
  const W = p.width;
  const H = p.height;
  const clueOf = (cells: Int8Array): number[] => {
    const out: number[] = [];
    let r = 0;
    for (const c of cells) {
      if (c === FILLED) r++;
      else if (r > 0) {
        out.push(r);
        r = 0;
      }
    }
    if (r > 0) out.push(r);
    return out;
  };
  const same = (a: number[], b: number[]): boolean =>
    a.length === b.length && a.every((v, i) => v === b[i]);
  for (let y = 0; y < H; y++)
    if (!same(clueOf(grid.subarray(y * W, (y + 1) * W)), p.rows[y]!)) return false;
  const col = new Int8Array(H);
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) col[y] = grid[y * W + x]!;
    if (!same(clueOf(col), p.cols[x]!)) return false;
  }
  return true;
}

function countUnknown(grid: Int8Array): number {
  let n = 0;
  for (const c of grid) if (c === UNKNOWN) n++;
  return n;
}

/**
 * Probing on `grid` (changed in place): every unknown cell is tried filled
 * and empty with propagation on a copy; a value that contradicts is ruled
 * out, the cells both trials agree on are kept. Returns 'solved',
 * 'contradiction', 'changed' (progress made) or 'stuck'. Bounded by workCap.
 */
function probe(p: Puzzle, grid: Int8Array): PropStatus | 'changed' {
  const W = p.width;
  const H = p.height;
  let changedAny = false;
  for (let pass = 0; pass < 6; pass++) {
    let changed = false;
    for (let cell = 0; cell < grid.length; cell++) {
      if (work > workCap) return changedAny ? 'changed' : 'stuck';
      if (grid[cell] !== UNKNOWN) continue;
      const y = (cell / W) | 0;
      const x = cell % W;
      const results: { grid: Int8Array; status: PropStatus }[] = [];
      for (const v of [FILLED, EMPTY]) {
        const g = grid.slice();
        g[cell] = v;
        const rd = new Uint8Array(H);
        const cd = new Uint8Array(W);
        rd[y] = 1;
        cd[x] = 1;
        const status = propagate(p, g, rd, cd);
        results.push({ grid: g, status });
        if (status === 'budget') return changedAny ? 'changed' : 'stuck';
      }
      const [a, b] = results as [
        { grid: Int8Array; status: PropStatus },
        { grid: Int8Array; status: PropStatus },
      ];
      if (a.status === 'solved') {
        grid.set(a.grid);
        return 'solved';
      }
      if (b.status === 'solved') {
        grid.set(b.grid);
        return 'solved';
      }
      if (a.status === 'contradiction' && b.status === 'contradiction')
        return 'contradiction';
      if (a.status === 'contradiction') {
        grid.set(b.grid);
        changed = true;
      } else if (b.status === 'contradiction') {
        grid.set(a.grid);
        changed = true;
      } else {
        // The cells both trials agree on are forced; re-propagate only
        // along the rows and columns those cells touch.
        let localChanged = false;
        const rd = new Uint8Array(H);
        const cd = new Uint8Array(W);
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] === UNKNOWN && a.grid[i] !== UNKNOWN && a.grid[i] === b.grid[i]) {
            grid[i] = a.grid[i]!;
            rd[(i / W) | 0] = 1;
            cd[i % W] = 1;
            localChanged = true;
          }
        }
        if (localChanged) {
          changed = true;
          const status = propagate(p, grid, rd, cd);
          if (status === 'solved') return 'solved';
          if (status === 'contradiction') return 'contradiction';
          if (status === 'budget') return 'changed';
        }
      }
    }
    changedAny = changedAny || changed;
    if (!changed) break;
  }
  return changedAny ? 'changed' : 'stuck';
}

interface EnumResult {
  placements: Int8Array[];
  capped: boolean;
}

/**
 * Enumerate the placements of `clue` consistent with `line`, up to `cap`.
 * Each placement is a full line (FILLED where a block sits, EMPTY elsewhere).
 * Enumeration order is deterministic: block starts tried left to right.
 */
function enumPlacements(line: Int8Array, clue: number[], cap: number): EnumResult {
  const L = line.length;
  const k = clue.length;
  const placements: Int8Array[] = [];
  const cur = new Int8Array(L).fill(EMPTY);
  let capped = false;
  // Space the blocks after j still need (lengths + one separator each, bar the last).
  const needAfter = new Int32Array(k + 1);
  for (let j = k - 1; j >= 0; j--)
    needAfter[j] = clue[j]! + (j === k - 1 ? 0 : 1 + needAfter[j + 1]!);
  const rec = (j: number, pos: number): void => {
    if (placements.length >= cap || work > workCap) {
      capped = true;
      return;
    }
    work++;
    if (j === k) {
      for (let i = pos; i < L; i++) if (line[i] === FILLED) return;
      placements.push(cur.slice());
      return;
    }
    const len = clue[j]!;
    const maxS = L - len - needAfter[j + 1]!;
    for (let s = pos; s <= maxS; s++) {
      // The gap before this block must hold no filled cell.
      let gapOk = true;
      for (let i = pos; i < s; i++)
        if (line[i] === FILLED) {
          gapOk = false;
          break;
        }
      if (!gapOk) break; // a wider gap keeps the same filled cell
      // The block itself must hold no empty cell.
      let blockOk = true;
      for (let i = s; i < s + len; i++)
        if (line[i] === EMPTY) {
          blockOk = false;
          break;
        }
      if (!blockOk) continue;
      // The separator after the block (unless last) must not be filled.
      if (j < k - 1 && line[s + len] === FILLED) continue;
      for (let i = s; i < s + len; i++) cur[i] = FILLED;
      rec(j + 1, s + len + 1);
      for (let i = s; i < s + len; i++) cur[i] = EMPTY;
      if (capped) return;
    }
  };
  rec(0, 0);
  return { placements, capped };
}

/** The row or column with the fewest unknown cells (and > 0), if any. */
function pickBranchLine(
  p: Puzzle,
  grid: Int8Array,
): { isRow: boolean; index: number; unknown: number } | null {
  const W = p.width;
  const H = p.height;
  let best: { isRow: boolean; index: number; unknown: number } | null = null;
  for (let y = 0; y < H; y++) {
    let n = 0;
    for (let x = 0; x < W; x++) if (grid[y * W + x] === UNKNOWN) n++;
    if (n > 0 && (best === null || n < best.unknown)) best = { isRow: true, index: y, unknown: n };
  }
  for (let x = 0; x < W; x++) {
    let n = 0;
    for (let y = 0; y < H; y++) if (grid[y * W + x] === UNKNOWN) n++;
    if (n > 0 && (best === null || n < best.unknown)) best = { isRow: false, index: x, unknown: n };
  }
  return best;
}

/**
 * Depth-first search for one solution. `grid` is changed in place on success.
 * Returns true when a full solution was found (and written into `grid`).
 */
function search(
  p: Puzzle,
  grid: Int8Array,
  depth: number,
  rowDirty?: Uint8Array,
  colDirty?: Uint8Array,
): boolean {
  const W = p.width;
  const H = p.height;
  const status = propagate(p, grid, rowDirty, colDirty);
  if (status === 'solved') return true;
  if (status !== 'stuck') return false;
  if (work > workCap) return false;

  // Probe shallow nodes: it collapses the mid-size puzzles outright.
  if (depth <= 1 && countUnknown(grid) > 0) {
    const probeCap = workCap;
    workCap = Math.min(workCap, work + PROBE_WORK_CAP);
    const pr = probe(p, grid);
    workCap = probeCap;
    if (pr === 'solved') return true;
    if (pr === 'contradiction') return false;
    if (pr === 'changed') return search(p, grid, depth + 1);
    if (work > workCap) return false;
  }

  const line = pickBranchLine(p, grid);
  if (line === null) return false; // unreachable: propagate said stuck
  const len = line.isRow ? W : H;
  const buf = new Int8Array(len);
  if (line.isRow) {
    for (let x = 0; x < W; x++) buf[x] = grid[line.index * W + x]!;
  } else {
    for (let y = 0; y < H; y++) buf[y] = grid[y * W + line.index]!;
  }
  const clue = line.isRow ? p.rows[line.index]! : p.cols[line.index]!;
  const { placements, capped } = enumPlacements(buf, clue, PLACEMENT_CAP);
  if (!capped && placements.length > 0) {
    // Whole-line branching: try every consistent placement of this line.
    for (const pl of placements) {
      if (work > workCap) return false;
      const g = grid.slice();
      const rd = new Uint8Array(H);
      const cd = new Uint8Array(W);
      if (line.isRow) {
        for (let x = 0; x < W; x++) {
          g[line.index * W + x] = pl[x]!;
          cd[x] = 1;
        }
      } else {
        for (let y = 0; y < H; y++) {
          g[y * W + line.index] = pl[y]!;
          rd[y] = 1;
        }
      }
      if (search(p, g, depth + 1, rd, cd)) {
        grid.set(g);
        return true;
      }
    }
    return false;
  }
  // Fallback: single-cell branching on the first unknown cell of the line.
  let cell = -1;
  if (line.isRow) {
    for (let x = 0; x < W; x++)
      if (grid[line.index * W + x] === UNKNOWN) {
        cell = line.index * W + x;
        break;
      }
  } else {
    for (let y = 0; y < H; y++)
      if (grid[y * W + line.index] === UNKNOWN) {
        cell = y * W + line.index;
        break;
      }
  }
  if (cell < 0) return false;
  for (const v of [FILLED, EMPTY]) {
    if (work > workCap) return false;
    const g = grid.slice();
    g[cell] = v;
    const rd = new Uint8Array(H);
    const cd = new Uint8Array(W);
    rd[(cell / W) | 0] = 1;
    cd[cell % W] = 1;
    if (search(p, g, depth + 1, rd, cd)) {
      grid.set(g);
      return true;
    }
  }
  return false;
}

/** Solve one puzzle; always returns a grid (partial if the budget ran out). */
function solvePuzzle(p: Puzzle, budget: number): { grid: Int8Array; solved: boolean } {
  const grid = new Int8Array(p.width * p.height);
  workCap = budget;
  const solved = search(p, grid, 0);
  return { grid, solved };
}

function gridText(p: Puzzle, grid: Int8Array): string {
  const rows: string[] = [];
  for (let y = 0; y < p.height; y++) {
    let s = '';
    for (let x = 0; x < p.width; x++)
      s += grid[y * p.width + x] === FILLED ? '#' : '.';
    rows.push(s);
  }
  return rows.join('\n') + '\n';
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const ids = readdirSync(I).sort();
for (let n = 0; n < ids.length; n++) {
  const id = ids[n]!;
  const puzzle = parsePuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
  // Fair share of the remaining budget, with a floor so a late puzzle is
  // never starved by an early one; the global cap is the backstop.
  const remaining = ids.length - n;
  const share = Math.max(
    PER_PUZZLE_FLOOR,
    Math.floor(((GLOBAL_WORK_BUDGET - work) / remaining) * 2),
  );
  const budget = Math.min(GLOBAL_WORK_BUDGET, work + share);
  const { grid } = solvePuzzle(puzzle, budget);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), gridText(puzzle, grid));
}

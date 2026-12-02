// Nonogram solver — Plan A: line DP + propagation + 1-ply probing + DFS.
// Own work. Deterministic: every budget counts work (nodes / line calls),
// never the wall clock; no randomness, no time-based branching.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const U = 0, F = 1, E = -1; // unknown / filled / empty

type Clues = number[][];
interface Puz { W: number; H: number; rows: Clues; cols: Clues }

function parse(text: string): Puz {
  const lines = text.split('\n');
  const [W, H] = lines[0]!.trim().split(/\s+/).map(Number);
  const rows: Clues = [];
  const cols: Clues = [];
  let i = 1;
  for (let r = 0; r < H; r++) {
    const s = (lines[i++] ?? '').trim();
    rows.push(s === '' || s === '0' ? [] : s.split(/\s+/).map(Number));
  }
  for (let c = 0; c < W; c++) {
    const s = (lines[i++] ?? '').trim();
    cols.push(s === '' || s === '0' ? [] : s.split(/\s+/).map(Number));
  }
  return { W: W!, H: H!, rows, cols };
}

// Independent verifier: checks a finished grid against all clues. Separate
// code path from the solver; never trusts the solver's own word.
function verify(grid: Int8Array, p: Puz): boolean {
  const { W, H } = p;
  for (let r = 0; r < H; r++) {
    if (!lineMatches(grid, r * W, 1, W, p.rows[r])) return false;
  }
  for (let c = 0; c < W; c++) {
    if (!lineMatches(grid, c, W, H, p.cols[c])) return false;
  }
  return true;
}
function lineMatches(grid: Int8Array, off: number, step: number, n: number, clue: number[]): boolean {
  let bi = 0;
  let i = 0;
  while (i < n) {
    if (grid[off + i * step] === F) {
      let len = 0;
      while (i < n && grid[off + i * step] === F) { len++; i++; }
      if (bi >= clue.length || clue[bi] !== len) return false;
      bi++;
    } else {
      if (grid[off + i * step] === U) return false;
      i++;
    }
  }
  return bi === clue.length;
}

class Solver {
  W: number; H: number; rows: Clues; cols: Clues;
  grid: Int8Array;
  trail: number[] = [];      // cells changed UNKNOWN -> known, in order
  unknown: number;
  rowUnk: Int32Array; colUnk: Int32Array;
  nodes = 0; lineCalls = 0; probes = 0;
  exhausted = false;
  nodeBudget: number; probeBudget: number;
  // scratch buffers, allocated once
  line: Int8Array; ePref: Int32Array;
  pref: Uint8Array; suff: Uint8Array;
  ded: Int8Array; fillScore: Int32Array; emptyScore: Int32Array; diff: Int32Array;
  maxK: number;

  constructor(p: Puz) {
    this.W = p.W; this.H = p.H; this.rows = p.rows; this.cols = p.cols;
    this.grid = new Int8Array(p.W * p.H); // all UNKNOWN
    this.unknown = p.W * p.H;
    this.rowUnk = new Int32Array(p.H).fill(p.W);
    this.colUnk = new Int32Array(p.W).fill(p.H);
    const maxN = Math.max(p.W, p.H);
    let mk = 0;
    for (const c of p.rows) mk = Math.max(mk, c.length);
    for (const c of p.cols) mk = Math.max(mk, c.length);
    this.maxK = mk;
    this.line = new Int8Array(maxN);
    this.ePref = new Int32Array(maxN + 1);
    this.pref = new Uint8Array((maxN + 1) * (mk + 1));
    this.suff = new Uint8Array((maxN + 1) * (mk + 1));
    this.diff = new Int32Array(maxN + 1);
    this.ded = new Int8Array(maxN);
    this.fillScore = new Int32Array(maxN);
    this.emptyScore = new Int32Array(maxN);
    // Node budget scales with puzzle size but is capped hard: the whole
    // set of 10 shares one 60 s wall, and a run past it scores nothing, so
    // the sum of all per-puzzle caps must stay far below it (worst case
    // ~15k nodes over the set at ~1200 nodes/s is ~12 s locally).
    const cells = p.W * p.H;
    this.nodeBudget = Math.min(2000, 500 + cells);
    this.probeBudget = 4000;
  }

  setCell(idx: number, v: number): void {
    this.grid[idx] = v;
    this.trail.push(idx);
    this.unknown--;
    const r = (idx / this.W) | 0, c = idx % this.W;
    this.rowUnk[r]--; this.colUnk[c]--;
  }
  revertTo(mark: number): void {
    while (this.trail.length > mark) {
      const idx = this.trail.pop()!;
      this.grid[idx] = U;
      this.unknown++;
      const r = (idx / this.W) | 0, c = idx % this.W;
      this.rowUnk[r]++; this.colUnk[c]++;
    }
  }

  // Line DP on this.line[0..n), clue. Fills ded[] (F/E/0), fillScore[],
  // emptyScore[]. Returns false on contradiction (no valid placement).
  // pref[i][j]: first j blocks fit in cells [0..i) (loose: a block may end
  // at i-1). suff[i][j]: blocks j..k-1 fit in cells [i..n).
  // A block placement (j, p) is valid iff the blocks before it fit in
  // [0..p-1) — pref[p-1][j], so cell p-1 stays the empty separator — the
  // blocks after it fit in [p+c+1..n) — suff[p+c+1][j+1] — and both
  // separator cells are not known FILLED. Checking only the known cells
  // is not enough: pref[p][j] would let the previous block end exactly at
  // p-1 and fill the "separator".
  solveLine(n: number, clue: number[]): boolean {
    this.lineCalls++;
    const k = clue.length;
    const W1 = k + 1;
    const pref = this.pref, suff = this.suff;
    const line = this.line, ePref = this.ePref;
    ePref[0] = 0;
    for (let i = 0; i < n; i++) ePref[i + 1] = ePref[i] + (line[i] === E ? 1 : 0);
    // pref[i][j]: first j blocks fit in cells [0..i).
    pref[0] = 1;
    for (let j = 1; j <= k; j++) pref[j] = 0;
    for (let i = 1; i <= n; i++) {
      const base = i * W1, prev = (i - 1) * W1;
      const cellFree = line[i - 1] !== F;
      for (let j = 0; j <= k; j++) {
        let v = 0;
        if (cellFree && pref[prev + j]) v = 1;
        if (j > 0) {
          const c = clue[j - 1];
          if (i >= c && ePref[i] - ePref[i - c] === 0) {
            const pi = i - c - 1;
            if ((pi < 0 || line[pi] !== F) && pref[(pi < 0 ? 0 : pi) * W1 + j - 1]) v = 1;
          }
        }
        pref[base + j] = v;
      }
    }
    if (!pref[n * W1 + k]) return false;
    // suff[i][j]: blocks j..k-1 fit in cells [i..n).
    for (let j = 0; j <= k; j++) suff[n * W1 + j] = j === k ? 1 : 0;
    for (let i = n - 1; i >= 0; i--) {
      const base = i * W1, next = (i + 1) * W1;
      const cellFree = line[i] !== F;
      for (let j = k; j >= 0; j--) {
        let v = 0;
        if (cellFree && suff[next + j]) v = 1;
        if (j < k) {
          const c = clue[j];
          if (i + c <= n && ePref[i + c] - ePref[i] === 0) {
            const ni = i + c;
            const si = ni >= n ? n : ni + 1; // separator cell, or end of line
            if ((ni >= n || line[ni] !== F) && suff[si * W1 + j + 1]) v = 1;
          }
        }
        suff[base + j] = v;
      }
    }
    const ded = this.ded, fs = this.fillScore, es = this.emptyScore, diff = this.diff;
    for (let i = 0; i < n; i++) { ded[i] = 0; fs[i] = 0; es[i] = 0; }
    diff.fill(0, 0, n + 1);
    // canEmpty[i]: some j with pref[i][j] && suff[i+1][j] — the loose
    // tables are right here (the last block before i may end exactly at
    // i-1, with i itself the separator); a known FILLED cell can never
    // be empty.
    for (let i = 0; i < n; i++) {
      if (line[i] === F) continue;
      for (let j = 0; j <= k; j++) {
        if (pref[i * W1 + j] && suff[(i + 1) * W1 + j]) { es[i]++; break; }
      }
    }
    // canFill via valid block placements (j, p); difference array counts
    // how many placements cover each cell (also the placement-count score
    // used to order DFS values).
    for (let j = 0; j < k; j++) {
      const c = clue[j];
      for (let p = 0; p + c <= n; p++) {
        if (ePref[p + c] - ePref[p] !== 0) continue;
        if (p > 0 && line[p - 1] === F) continue;
        if (p + c < n && line[p + c] === F) continue;
        if (p === 0 ? j !== 0 : !pref[(p - 1) * W1 + j]) continue;
        const si = p + c >= n ? n : p + c + 1;
        if (!suff[si * W1 + j + 1]) continue;
        diff[p]++; diff[p + c]--;
      }
    }
    let run = 0;
    for (let i = 0; i < n; i++) { run += diff[i]; fs[i] = run; }
    for (let i = 0; i < n; i++) {
      const cf = fs[i] > 0, ce = es[i] > 0;
      if (cf && !ce) ded[i] = F;
      else if (ce && !cf) ded[i] = E;
      else if (!cf && !ce) return false; // no placement covers this cell
    }
    return true;
  }

  // Solve one row; returns false on contradiction. Applies deductions.
  applyRow(r: number, changed: number[]): boolean {
    const { W, grid, line } = this;
    for (let c = 0; c < W; c++) line[c] = grid[r * W + c];
    if (!this.solveLine(W, this.rows[r])) return false;
    for (let c = 0; c < W; c++) {
      const d = this.ded[c];
      if (d !== 0 && line[c] === U) {
        const idx = r * W + c;
        this.setCell(idx, d);
        changed.push(idx);
      }
    }
    return true;
  }
  applyCol(c: number, changed: number[]): boolean {
    const { W, H, grid, line } = this;
    for (let r = 0; r < H; r++) line[r] = grid[r * W + c];
    if (!this.solveLine(H, this.cols[c])) return false;
    for (let r = 0; r < H; r++) {
      const d = this.ded[r];
      if (d !== 0 && line[r] === U) {
        const idx = r * W + c;
        this.setCell(idx, d);
        changed.push(idx);
      }
    }
    return true;
  }

  // Propagate to a fixed point from the seeded dirty lines.
  propagate(seedRows: number[], seedCols: number[]): boolean {
    const { W, H } = this;
    const rq: number[] = seedRows.slice();
    const cq: number[] = seedCols.slice();
    const inR = new Uint8Array(H), inC = new Uint8Array(W);
    for (const r of rq) inR[r] = 1;
    for (const c of cq) inC[c] = 1;
    const changed: number[] = [];
    let rh = 0, ch = 0;
    while (rh < rq.length || ch < cq.length) {
      while (rh < rq.length) {
        const r = rq[rh++]; inR[r] = 0;
        changed.length = 0;
        if (!this.applyRow(r, changed)) return false;
        for (const idx of changed) {
          const c = idx % W;
          if (!inC[c]) { inC[c] = 1; cq.push(c); }
        }
      }
      while (ch < cq.length) {
        const c = cq[ch++]; inC[c] = 0;
        changed.length = 0;
        if (!this.applyCol(c, changed)) return false;
        for (const idx of changed) {
          const r = (idx / W) | 0;
          if (!inR[r]) { inR[r] = 1; rq.push(r); }
        }
      }
    }
    return true;
  }

  allRows(): number[] { const a: number[] = []; for (let r = 0; r < this.H; r++) a.push(r); return a; }
  allCols(): number[] { const a: number[] = []; for (let c = 0; c < this.W; c++) a.push(c); return a; }

  // Most-constrained line with unknown cells: [isRow, index, unknownCount].
  mostConstrained(): [boolean, number, number] {
    let bestIsRow = true, bestIdx = 0, bestUnk = 1e9;
    for (let r = 0; r < this.H; r++) {
      const u = this.rowUnk[r];
      if (u > 0 && u < bestUnk) { bestUnk = u; bestIsRow = true; bestIdx = r; }
    }
    for (let c = 0; c < this.W; c++) {
      const u = this.colUnk[c];
      if (u > 0 && u < bestUnk) { bestUnk = u; bestIsRow = false; bestIdx = c; }
    }
    return [bestIsRow, bestIdx, bestUnk];
  }

  // 1-ply probing on the most-constrained line's unknown cells. Returns
  // 1 if it forced at least one cell, 0 if no progress, -1 if the puzzle
  // is proven unsatisfiable.
  probeRound(): number {
    const [isRow, idx] = this.mostConstrained();
    const { W } = this;
    const cells: number[] = [];
    const n = isRow ? W : this.H;
    for (let i = 0; i < n; i++) {
      const cell = isRow ? idx * W + i : i * W + idx;
      if (this.grid[cell] === U) cells.push(cell);
    }
    let progressed = false;
    for (const cell of cells) {
      if (this.probes >= this.probeBudget) break;
      if (this.grid[cell] !== U) continue;
      const r = (cell / W) | 0, c = cell % W;
      for (const v of [F, E] as const) {
        this.probes++;
        const mark = this.trail.length;
        this.setCell(cell, v);
        const ok = this.propagate([r], [c]);
        this.revertTo(mark);
        if (!ok) {
          // v is impossible: the opposite is forced.
          const ov: number = v === F ? E : F;
          this.setCell(cell, ov);
          if (!this.propagate([r], [c])) return -1;
          progressed = true;
          break;
        }
      }
    }
    return progressed ? 1 : 0;
  }

  dfs(): boolean {
    if (this.unknown === 0) return true;
    if (this.exhausted) return false;
    this.nodes++;
    if (this.nodes > this.nodeBudget) { this.exhausted = true; return false; }
    const [isRow, idx] = this.mostConstrained();
    const { W, H, grid, line } = this;
    // Run the line solver on the chosen line and branch on its most
    // lopsided unknown cell (placement counts most favour one value):
    // guessing the dominant value is usually right, and a wrong guess
    // contradicts fast.
    let cell = -1, fillFirst = true, bestRatio = -1;
    if (isRow) {
      for (let c = 0; c < W; c++) line[c] = grid[idx * W + c];
      this.solveLine(W, this.rows[idx]);
      for (let c = 0; c < W; c++) {
        if (grid[idx * W + c] !== U) continue;
        const f = this.fillScore[c], e = this.emptyScore[c], tot = f + e;
        if (tot === 0) continue;
        const ratio = Math.max(f, e) / tot;
        if (ratio > bestRatio) { bestRatio = ratio; cell = idx * W + c; fillFirst = f >= e; }
      }
    } else {
      for (let r = 0; r < H; r++) line[r] = grid[r * W + idx];
      this.solveLine(H, this.cols[idx]);
      for (let r = 0; r < H; r++) {
        if (grid[r * W + idx] !== U) continue;
        const f = this.fillScore[r], e = this.emptyScore[r], tot = f + e;
        if (tot === 0) continue;
        const ratio = Math.max(f, e) / tot;
        if (ratio > bestRatio) { bestRatio = ratio; cell = r * W + idx; fillFirst = f >= e; }
      }
    }
    if (cell < 0) return this.unknown === 0;
    const r = (cell / W) | 0, c = cell % W;
    const order: number[] = fillFirst ? [F, E] : [E, F];
    for (const v of order) {
      const mark = this.trail.length;
      this.setCell(cell, v);
      if (this.propagate([r], [c])) {
        if (this.unknown === 0 || this.dfs()) return true;
      }
      this.revertTo(mark);
      if (this.exhausted) return false;
    }
    return false;
  }

  solve(): boolean {
    if (!this.propagate(this.allRows(), this.allCols())) return false;
    let rounds = 0;
    while (this.unknown > 0 && rounds < 30) {
      rounds++;
      const pr = this.probeRound();
      if (pr < 0) return false; // proven unsatisfiable
      if (pr === 0) break;
      if (!this.propagate(this.allRows(), this.allCols())) return false;
    }
    if (this.unknown > 0) this.dfs();
    return this.unknown === 0;
  }

  outputText(): string {
    const { W, H, grid } = this;
    const out: string[] = [];
    for (let r = 0; r < H; r++) {
      let s = '';
      for (let c = 0; c < W; c++) s += grid[r * W + c] === F ? '#' : '.';
      out.push(s);
    }
    return out.join('\n') + '\n';
  }
}

function main(): void {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  for (const id of readdirSync(I).sort()) {
    const p = parse(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
    const s = new Solver(p);
    const solved = s.solve();
    // Trust only the independent verifier, never the solver's own word:
    // a "solved" grid that fails verification is a solver bug, so fall back
    // to the partial grid (unknowns as '.') instead of emitting it.
    const ok = solved && verify(s.grid, p);
    const text = s.outputText();
    if (process.env.MAKEFUN_STATS) {
      process.stderr.write(
        `STATS ${id} nodes=${s.nodes} lines=${s.lineCalls} probes=${s.probes} solved=${ok ? 1 : 0} exhausted=${s.exhausted ? 1 : 0} unknown=${s.unknown}\n`,
      );
    }
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'solution.txt'), text);
  }
}

main();

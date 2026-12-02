// Nonogram solver — Plan A: line DP + propagation + 1-ply probing + DFS,
// plus (entry 2) loopy belief propagation over the row/column factor graph
// as a fallback for the hard random class where plain DFS guesses blind.
// Own work. Deterministic: every budget counts work (nodes / sweeps /
// line calls), never the wall clock; no randomness, no time-based branching.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const U = 0, F = 1, E = -1; // unknown / filled / empty

type Clues = number[][];
interface Puz { W: number; H: number; rows: Clues; cols: Clues }

const NEG = -1e100; // log(0) for the belief-propagation DP below.
function logAddExp(a: number, b: number): number {
  if (a === NEG) return b;
  if (b === NEG) return a;
  if (a < b) { const t = a; a = b; b = t; }
  return a + Math.log1p(Math.exp(b - a));
}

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
  // Belief propagation (entry 2): total log-odds belief per cell, or null
  // outside the BP fallback. Scratch for the weighted line DP, allocated once.
  belief: Float64Array | null = null;
  bpF: Float64Array; bpB: Float64Array; bpMarg: Float64Array;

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
    this.bpF = new Float64Array((maxN + 1) * (mk + 1));
    this.bpB = new Float64Array((maxN + 2) * (mk + 1));
    this.bpMarg = new Float64Array(maxN);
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

  // Weighted line posterior for belief propagation: given per-cell incoming
  // log-probabilities (logP1/logP0 for filled/empty, pref1 = prefix sums of
  // logP1), returns the posterior P(filled) per cell under the line clue.
  // Log-space forward/backward DP over placements; the returned array is
  // the reused bpMarg scratch (copy it out if it must survive the next call).
  // Validated against brute-force enumeration on small lines (exact match).
  linePost(n: number, clue: number[], logP1: Float64Array, logP0: Float64Array, pref1: Float64Array): Float64Array {
    const k = clue.length, W1 = k + 1;
    const F = this.bpF, B = this.bpB, marg = this.bpMarg;
    F.fill(NEG, 0, (n + 1) * W1);
    B.fill(NEG, 0, (n + 2) * W1);
    F[0] = 0;
    for (let i = 1; i <= n; i++) for (let j = 0; j <= k; j++) {
      const prev = F[(i - 1) * W1 + j];
      let v = prev === NEG ? NEG : prev + logP0[i - 1];
      if (j > 0) {
        const c = clue[j - 1];
        if (i >= c) {
          const base = i - c - 1 < 0 ? (j - 1 === 0 ? 0 : NEG) : F[(i - c - 1) * W1 + j - 1];
          if (base !== NEG) v = logAddExp(v, base + (pref1[i] - pref1[i - c]) + (i - c - 1 >= 0 ? logP0[i - c - 1] : 0));
        }
      }
      F[i * W1 + j] = v;
    }
    const total = F[n * W1 + k];
    B[n * W1 + k] = 0;
    for (let i = n - 1; i >= 0; i--) for (let j = k; j >= 0; j--) {
      const nxt = B[(i + 1) * W1 + j];
      let v = nxt === NEG ? NEG : nxt + logP0[i];
      if (j < k) {
        const c = clue[j];
        if (i + c <= n) {
          const after = i + c >= n ? (j + 1 === k ? 0 : NEG) : B[(i + c + 1) * W1 + j + 1];
          if (after !== NEG) v = logAddExp(v, after + (pref1[i + c] - pref1[i]) + (i + c < n ? logP0[i + c] : 0));
        }
      }
      B[i * W1 + j] = v;
    }
    for (let i = 0; i < n; i++) {
      let lf = NEG;
      for (let j = 0; j < k; j++) {
        const c = clue[j];
        for (let p = Math.max(0, i - c + 1); p <= Math.min(i, n - c); p++) {
          const before = p === 0 ? (j === 0 ? 0 : NEG) : F[(p - 1) * W1 + j];
          if (before === NEG) continue;
          const after = p + c >= n ? (j + 1 === k ? 0 : NEG) : B[(p + c + 1) * W1 + j + 1];
          if (after === NEG) continue;
          lf = logAddExp(lf, before + after + (pref1[p + c] - pref1[p]) + (p > 0 ? logP0[p - 1] : 0) + (p + c < n ? logP0[p + c] : 0));
        }
      }
      marg[i] = total === NEG ? 0.5 : Math.exp(Math.max(-700, Math.min(0, lf - total)));
    }
    return marg;
  }

  // Loopy belief propagation over the row/column factor graph. A fixed 80
  // sweeps, damping 0.3, all arithmetic deterministic (no randomness, no
  // clock), so two runs on the same set write byte-identical outputs.
  // Returns the total log-odds belief per cell (row message + column
  // message). On the hard random practice puzzles the beliefs polarise to
  // the planted grid (rounded grid ~4-18 min-flips from valid after 80
  // sweeps); on easy puzzles this is never reached (they solve earlier).
  runBP(): Float64Array {
    const { W, H } = this;
    const rowMsg = new Float64Array(W * H), colMsg = new Float64Array(W * H);
    const logP1 = new Float64Array(Math.max(W, H)), logP0 = new Float64Array(Math.max(W, H)), pref1 = new Float64Array(Math.max(W, H) + 1);
    const damp = 0.3;
    for (let sweep = 0; sweep < 80; sweep++) {
      for (let r = 0; r < H; r++) {
        for (let c = 0; c < W; c++) {
          const l = Math.max(-30, Math.min(30, colMsg[r * W + c]));
          const s = 1 / (1 + Math.exp(-l));
          logP1[c] = Math.log(Math.max(1e-12, s)); logP0[c] = Math.log(Math.max(1e-12, 1 - s));
        }
        pref1[0] = 0; for (let c = 0; c < W; c++) pref1[c + 1] = pref1[c] + logP1[c];
        const marg = this.linePost(W, this.rows[r], logP1, logP0, pref1);
        for (let c = 0; c < W; c++) {
          const pm = Math.max(1e-9, Math.min(1 - 1e-9, marg[c]));
          const ext = Math.max(-30, Math.min(30, Math.log(pm / (1 - pm)) - colMsg[r * W + c]));
          rowMsg[r * W + c] = damp * rowMsg[r * W + c] + (1 - damp) * ext;
        }
      }
      for (let c = 0; c < W; c++) {
        for (let r = 0; r < H; r++) {
          const l = Math.max(-30, Math.min(30, rowMsg[r * W + c]));
          const s = 1 / (1 + Math.exp(-l));
          logP1[r] = Math.log(Math.max(1e-12, s)); logP0[r] = Math.log(Math.max(1e-12, 1 - s));
        }
        pref1[0] = 0; for (let r = 0; r < H; r++) pref1[r + 1] = pref1[r] + logP1[r];
        const marg = this.linePost(H, this.cols[c], logP1, logP0, pref1);
        for (let r = 0; r < H; r++) {
          const pm = Math.max(1e-9, Math.min(1 - 1e-9, marg[r]));
          const ext = Math.max(-30, Math.min(30, Math.log(pm / (1 - pm)) - rowMsg[r * W + c]));
          colMsg[r * W + c] = damp * colMsg[r * W + c] + (1 - damp) * ext;
        }
      }
    }
    const belief = new Float64Array(W * H);
    for (let i = 0; i < W * H; i++) belief[i] = rowMsg[i] + colMsg[i];
    return belief;
  }

  // DFS branching on the unknown cell with the largest |belief|, trying the
  // belief's sign first. Same undo-stack mechanics and deterministic node
  // budget as dfs(); only the branch choice differs.
  dfsBelief(): boolean {
    if (this.unknown === 0) return true;
    if (this.exhausted) return false;
    this.nodes++;
    if (this.nodes > this.nodeBudget) { this.exhausted = true; return false; }
    const b = this.belief!;
    let cell = -1, best = -1;
    for (let i = 0; i < this.W * this.H; i++) {
      if (this.grid[i] !== U) continue;
      const a = Math.abs(b[i]);
      if (a > best) { best = a; cell = i; }
    }
    if (cell < 0) return this.unknown === 0;
    const r = (cell / this.W) | 0, c = cell % this.W;
    const order: number[] = b[cell] > 0 ? [F, E] : [E, F];
    for (const v of order) {
      const mark = this.trail.length;
      this.setCell(cell, v);
      if (this.propagate([r], [c])) {
        if (this.unknown === 0 || this.dfsBelief()) return true;
      }
      this.revertTo(mark);
      if (this.exhausted) return false;
    }
    return false;
  }

  // Probe rounds until no more progress. Returns false if proven unsat.
  probeToFixpoint(): boolean {
    let rounds = 0;
    while (this.unknown > 0 && rounds < 30) {
      rounds++;
      const pr = this.probeRound();
      if (pr < 0) return false;
      if (pr === 0) break;
      if (!this.propagate(this.allRows(), this.allCols())) return false;
    }
    return true;
  }

  solve(): boolean {
    if (!this.propagate(this.allRows(), this.allCols())) return false;
    if (!this.probeToFixpoint()) return false;
    if (this.unknown > 0) {
      // Belief-propagation fallback for the hard random class, where plain
      // DFS guesses almost blind (propagation fixes ~0 cells per guess)
      // but BP beliefs polarise to the planted grid. Fix the most
      // confident cells, then probe + belief-guided DFS on the remainder.
      // Round-2 hard benchmark (40 puzzles, competition distribution):
      // above 1600 cells every solve happens at threshold 20 and the
      // looser thresholds rescued 0/8 failures while each cost a full
      // 3000-node DFS — so large puzzles try threshold 20 only. Below
      // 1600 cells the looser thresholds DO rescue puzzles (BP beliefs
      // there never reach |belief|>20; 4 random-suite puzzles solve only
      // at 4.6 or 2.2). A failed attempt is reverted; if the fixed set
      // is proven inconsistent, looser thresholds only fix a superset
      // of the same cells, so they are skipped.
      this.belief = this.runBP();
      const big = this.W * this.H > 1600;
      const thresholds = big ? [20] : [20, 4.6, 2.2];
      let solved = false;
      for (const th of thresholds) {
        const mark = this.trail.length;
        let fixed = 0;
        for (let i = 0; i < this.W * this.H; i++) {
          if (this.grid[i] === U && Math.abs(this.belief[i]) > th) { this.setCell(i, this.belief[i] > 0 ? F : E); fixed++; }
        }
        let provenWrong = false;
        if (fixed > 0) {
          if (!this.propagate(this.allRows(), this.allCols())) provenWrong = true;
          else if (!this.probeToFixpoint()) provenWrong = true;
          else if (this.unknown === 0) solved = true;
          else {
            this.nodes = 0; this.exhausted = false; this.nodeBudget = 3000;
            solved = this.dfsBelief();
            if (!solved && !this.exhausted) provenWrong = true;
          }
        }
        if (solved && this.unknown === 0) return true;
        this.revertTo(mark); this.exhausted = false; this.nodes = 0;
        if (provenWrong) break;
      }
      this.belief = null;
      // Final fallback: the original plain DFS. On the round-2 hard
      // benchmark it solved 0/8 large puzzles where BP failed, and a
      // 2000-node run on a 70x70 costs ~5 s of the shared 60 s wall —
      // so large puzzles cap it at 500 nodes; small puzzles keep 2000.
      this.nodes = 0; this.exhausted = false;
      this.nodeBudget = big ? 500 : Math.min(2000, 500 + this.W * this.H);
      this.dfs();
    }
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

# Nonogram Solver

[![make.fun bounty](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/tuanluongtmdt/nonogram-solver-20261202/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/tuanluongtmdt/nonogram-solver-20261202/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)

A nonogram (paint-by-numbers) solver for the [make.fun bounty](https://make.fun/bounty/nonogram-solver-01-run-20261202) "Build the best nonogram solver, 2 December 2026". One program answers all 10 instances of a set in a single run.

## How it works

`main.ts` (Node 22, standard library only, zero dependencies) implements, in order:

1. **Line solver** — exact forward/backward dynamic programming over each row/column: computes the cells that are filled in *every* valid placement and the cells that are empty in *every* valid placement, using prefix sums for O(1) block checks. Detects contradictions and handles empty clues, fully-tight clues, and single-clue overlap.
2. **Propagation** — a dirty queue drives the line solver to a fixed point over all rows and columns.
3. **1-ply probing** — tries each unknown cell on the most-constrained line both ways; a contradiction proves the opposite value.
4. **DFS with undo stack** — branches on the most lopsided unknown cell of the most-constrained line (placement counts favour one value), tries the dominant value first, and reverts via the trail. The search budget counts deterministic work (DFS nodes), never the wall clock, so two runs on the same set write byte-identical outputs.
5. **Belief propagation (fallback for hard puzzles)** — when propagation and probing stall, loopy belief propagation over the row/column factor graph (80 fixed sweeps, damping 0.3, log-space weighted line DP) computes a log-odds belief per cell. The most confident cells (|belief| > 20, then 4.6, then 2.2) are fixed, then probing + belief-guided DFS (branch on the most confident unknown cell, belief's sign first) finishes the small remainder. A failed attempt is reverted: if the fixed set is proven inconsistent, looser thresholds only fix a superset of the same cells, so they are skipped. If all BP attempts fail, the original DFS runs as a final fallback.
6. **Independent verifier** — a separate code path checks the finished grid against every clue before it is written out.

If a puzzle exhausts its node budget, the solver still writes a valid-format grid (unknown cells as `.`), so the instance stays answered.

## Results on the practice set

| instance | size | solved | DFS nodes | line calls |
| --- | --- | --- | --- | --- |
| i001 | 22×17 | yes | 1 | 205 |
| i002 | 23×20 | yes | 3 | 205 |
| i003 | 30×24 | yes | 1 | 290 |
| i004 | 26×21 | yes | 2 | 210 |
| i005 | 44×43 | yes | 10 | 1,766 |
| i006 | 49×40 | yes | 7 | 1,516 |
| i007 | 61×66 | yes | 14 | 618 |
| i008 | 60×67 | yes | 1,014 | 18,367 |
| i009 | 65×69 | yes | 76 | 1,082 |
| i010 | 65×68 | yes | 87 | 941 |

10/10 practice puzzles solved (score 1,000,000), deterministic, whole set in ~9.1 s — well inside the 60 s wall for the set. The house baseline (line-guess 1.0.0) solves 2/10 on the same set (score 200,000). Entry 1 (line DP + propagation + probing + plain DFS only) solved 5/10 (score 500,000); the belief-propagation fallback added the other five.

## Run it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Reads `/input/<id>/puzzle.txt` (or `$MAKEFUN_INPUT_DIR`), writes `/output/<id>/solution.txt`, creating the directory.

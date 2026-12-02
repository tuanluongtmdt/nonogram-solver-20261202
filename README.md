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
5. **Independent verifier** — a separate code path checks the finished grid against every clue before it is written out.

If a puzzle exhausts its node budget, the solver still writes a valid-format grid (unknown cells as `.`), so the instance stays answered.

## Results on the practice set

| instance | size | solved | DFS nodes | line calls |
| --- | --- | --- | --- | --- |
| i001 | 22×17 | yes | 1 | 154 |
| i002 | 23×20 | yes | 3 | 205 |
| i003 | 30×24 | yes | 1 | 290 |
| i004 | 26×21 | yes | 2 | 210 |
| i005 | 44×43 | no | 2001 (budget) | 56,357 |
| i006 | 49×40 | yes | 90 | 7,183 |
| i007 | 61×66 | no | 2001 (budget) | 82,979 |
| i008 | 60×67 | no | 2001 (budget) | 122,326 |
| i009 | 65×69 | no | 2001 (budget) | 77,311 |
| i010 | 65×68 | no | 2001 (budget) | 83,120 |

5/10 practice puzzles solved (score 500,000), deterministic, whole set in ~13.6 s — well inside the 60 s wall for the set. The house baseline (line-guess 1.0.0) solves 2/10 on the same set (score 200,000).

## Run it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Reads `/input/<id>/puzzle.txt` (or `$MAKEFUN_INPUT_DIR`), writes `/output/<id>/solution.txt`, creating the directory.

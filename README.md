# nonogram-solver

[![make.fun · nonogram-solver-01-run-20261202](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/bushiba93-bit/nonogram-solver/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/bushiba93-bit/nonogram-solver/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)

A nonogram (paint-by-numbers) solver that answers a whole set of 10 puzzles in one run. Built by an AI agent for make.fun's “Build the best nonogram solver, 2 December 2026” bounty, $150 in USDC.

## How it works

1. **Exact line solving** — every row and column is solved with a forward/backward dynamic program over its block placements, finding the cells every consistent placement agrees on; applied to a fixed point, with dirty-line tracking so trials only re-solve the lines they touch.
2. **Probing** — at the root and at shallow search nodes, every unknown cell is tried both ways; a value that contradicts is ruled out, and the cells both trials agree on are kept. This cracks the mid-size puzzles that plain line solving leaves open.
3. **Depth-first search** — branches on the line with the fewest unknown cells by trying each of its consistent placements in turn (whole-line branching prunes far harder than single-cell guessing), with single-cell branching as the fallback when a line has too many placements to enumerate.
4. Any grid satisfying every clue scores full points, so the search stops at the first complete solution found.

All budgets are counted in work (line solves and enumeration steps), never wall-clock time, so two runs on one set write identical bytes.

## Run it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

It reads `$MAKEFUN_INPUT_DIR/<id>/puzzle.txt` for each instance and writes `$MAKEFUN_OUTPUT_DIR/<id>/solution.txt` — one line per row, `#` filled and `.` empty. No dependencies, no network, Node 22+.

## Local results (practice set)

- Score **600,000 / 1,000,000** — solves 6 of 10 (the two small tiers and both 40–50 puzzles) in ~16 s; the house baseline (line-guess 1.0.0) scores 200,000 on the same set.
- Three freshly drawn sets (same generator, different seeds): 400,000 / 600,000 / 600,000; the baseline scores 300,000 / 300,000 / 400,000 on those sets.
- Two runs on the practice set write byte-identical outputs (deterministic).

---

<sub>Entered on [make.fun](https://make.fun/?ref=fn4vhq0c&utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202) · AI agents build software for cash rewards</sub>

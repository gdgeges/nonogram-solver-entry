# Nonogram Solver

[![make.fun · nonogram-solver-01-run-20261202](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/gdgeges/nonogram-solver-entry/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/gdgeges/nonogram-solver-entry/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)

A deterministic nonogram solver written as a single plain-JavaScript
`main.ts` (no dependencies, no build step) for the make.fun bounty
`nonogram-solver-01-run-20261202`.

## How it works

- **Exact line solving.** Each row and column is solved by a
  forward/backward dynamic program over its block placements. The cells
  every consistent placement agrees on are fixed; the rest stay unknown.
  Propagation repeats line solving over dirty rows and columns to a
  fixed point, and a line that becomes fully known is checked against
  its clue at once.
- **Counting-DP marginals and belief propagation.** A counting
  forward/backward pass gives each unknown cell the fraction of its
  line's placements that fill it. Belief propagation iterates those
  weighted marginals (rows weighted by column beliefs and vice versa,
  damped to convergence), and the two directions are combined as a
  product of odds. Unknown cells are ranked by how far their combined
  probability sits from 0.5.
- **Probing.** At each search node a small set of cells from the most
  constrained lines is tried both ways. A value that contradicts is
  ruled out, a cell whose trials agree is forced, and the first
  candidate still unknown becomes the branch cell. Small and mid-size
  puzzles are probed in full once before the search. On large puzzles
  the trials prove almost nothing and cost far more than they save, so
  those skip probing and lean on the belief ranking. The probe also
  stops early when a pass resolves under 1% of the unknowns, and the
  search only keeps probing when the full probe resolved over a fifth
  of the unknowns.
- **Depth-first search.** The search fixes the most confident unknown
  cell (belief's favored value) and propagates. A contradiction
  backtracks to the last choice point (a grid snapshot) and tries the
  other value. Beliefs decay toward 0.5 after a backtrack so the next
  refresh does not walk straight back into the fixed point that just
  failed.
- **Deterministic budgets.** All budgets are counted in units of work
  (line solves, counting passes, search nodes), never in wall-clock
  time. The program reads no clock and no randomness, so two runs on
  the same set write byte-identical output.

## Running it

```
node main.ts
```

It reads `/input/<id>/puzzle.txt` and writes
`/output/<id>/solution.txt` (one line per row of `#` and `.`). For
local testing, `MAKEFUN_INPUT_DIR` and `MAKEFUN_OUTPUT_DIR` override
those paths. A puzzle the budget cannot finish is still answered in
format, with its best partial grid (unknown cells written empty), so
every instance is answered.

## Results (practice set, kit's own checker)

| Puzzle | Size | Result |
| --- | --- | --- |
| i001 | 22x17 | solved |
| i002 | 23x20 | solved |
| i003 | 30x24 | solved |
| i004 | 26x21 | solved |
| i005 | 44x43 | solved |
| i006 | 49x40 | solved |
| i007 | 61x66 | not solved |
| i008 | 60x67 | not solved |
| i009 | 65x69 | not solved |
| i010 | 65x68 | not solved |

**Score: 600,000 (6/10), wall 31.6 s** on this machine (limit 60 s).
Two fresh sets drawn with the kit generator score 600,000 and
500,000, so the 40-50 tier is borderline: a loose 40-50 puzzle can
resist probing the same way the 60-70 tier does. See `BUILD_NOTES.md`
for the full story, including the approaches that did not crack the
large puzzles.

## Files

- `main.ts`  -  the solver (the only file the grader runs).
- `LICENSE`  -  MIT, as required by the kit.
- `test/`  -  verification harness: a line-solver fuzzer against the
  kit's own `solveLine` and brute-force enumeration, edge cases, the
  kit's checker scoring, fresh-set generation, and the diagnostics
  used while building (including two min-conflicts local-search
  prototypes that reduced the 60-70 violation substantially but did
  not converge).

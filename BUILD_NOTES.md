# Build Notes  -  nonogram-solver-01-run-20261202 (fresh entry)

Fresh-session re-author, built 2026-12-02 from a fresh download of the
official kit (`https://make.fun/c/nonogram-solver-01-run-20261202/kit`).
The pre-opening draft (`../nonogram-solver-01-run-20261202/`) was read
as reference only; this entry was written from scratch in
`nonogram-solver-01-run-20261202-entry/`.

## Competition (verified from the fresh kit and the requirements API)

- $150 pool, 50 paid places, 1st $30; entries close 2026-12-04 20:00 CST.
- Entry fee: none (`entryFeeUsd` null, `entryFeesUsd` "0.00").
- Node 22 runs `node /bot/main.ts`; one run, max 60 s wall for the whole
  10-puzzle set; repo at most 1 MiB; two executions must write the same
  bytes. Score = 1000 x mean points, max 1,000,000 (100,000 per solved
  puzzle); a reward needs a score strictly above the house baseline
  `line-guess 1.0.0` (200,000).
- Set: 2x 15-25, 2x 20-30, 2x 40-50, 4x 60-70 a side. Scored set drawn
  from drand round 34527612; practice set from round 34439915.
- Transcripts are NOT required (`transcripts_required: false`,
  `min_authored_coverage: 0`). Deliverables: `repo_url` + `commit_sha`
  required; `LICENSE` + `main.ts` required. `repo_created_after_open:
  true` (the repo must be created after the 2026-12-02 20:00 CST
  opening; `round_min: 34469812`).
- Fresh kit vs the Dec-1 kit: program files (generator, scorer,
  practice puzzles) byte-identical; only `RULES.txt`, `cli/makefun.mjs`,
  harness files and `kit.json` differ.

## Method (all standard techniques, original implementation)

Exact line DP + propagation to a fixed point; counting-DP marginals;
belief propagation (row/column weighted marginals, damped 0.5, product
of odds, warm-started, max 10 iterations); probing (full probe for
puzzles up to 2500 cells, candidate probing at each search node);
decimation DFS with grid snapshots and chronological backtracking.
Budgets are deterministic work units (line solves, counting passes,
search nodes), never wall-clock time; no randomness anywhere in the
solver. Batch fixing of confident cells was tried and removed: batch
cells were not choice points, so a wrong batch cell could never be
flipped and the search exhausted its tree.

## Key diagnostics (all observed 2026-12-02)

- Fuzz: 20,000 random lines, 0 `solveLine` mismatches vs the kit, 0
  marginal mismatches vs brute-force enumeration (including weighted
  marginals). Edge cases 10/10.
- BP beliefs at the root are good: the top-20 ranked cells match the
  planted grid 19-20/20; the 0.90-1.00 confidence bucket is ~93%
  accurate. The top-100 BP-ranked cells have zero fatal errors.
- Pure greedy decimation fails: K=1 fails at round 251 (i007) / 187
  (i005); K=5 at round 48; K=50 at round 4-5 every restart. BP
  guidance is good for ~250 single fixes, then a fatal combination
  appears.
- The kit's own reference search (`nonogram.mjs` `search`,
  probing=true) solves i001-i004 trivially, i005 in 75,971 work,
  i006 in 8,708 work, and FAILS i007-i010 even with 3,000,000 work.
  Without probing it fails i005 too. Probing is essential for
  mid-size, insufficient for 60-70.
- The full probe is decisive on tight puzzles and useless on loose
  ones: practice i005 resolves 1874 -> 26 unknowns for ~75,000 work;
  practice i006 1851 -> 25 for ~8,000 work. On 60-70 it resolves
  almost nothing (i007: 4024 -> 4023 for ~40,000 work; i009: 4484 ->
  4484 for ~22,000 work). The clues are too loose: almost every cell
  has both values viable in some consistent completion.
- A row sampler (row-by-row placement with per-column backward
  reachability and 1-row lookahead) failed on all practice puzzles
  and was slow (i008 took 93 s). It was removed from the entry;
  its code is gone, its diagnostics are not kept.
- Min-conflicts local search over row placements (test/gibbs.mjs,
  test/gibbs2.mjs): rows always valid, cost = sum of per-column
  minimum flips, moves resample one row weighted by BP log-odds plus
  column fill-count pressure (v2 adds targeted moves from the
  column's min-flips forward/backward DP). v2 reduced i007's total
  violation 772 -> 460 in 3000 moves, but the rate decays and it
  plateaus far from 0. Not converged, not integrated.
- A 400,000-work probe-DFS on i007 reached 1112 nodes and fixed 1164
  of 4026 cells  -  the search makes progress far too slowly to finish
  a 60-70 puzzle within any reasonable budget.

## Adaptive probing (added after the fresh-set variance showed up)

A second fresh set scored 500,000 because its i006 (50x47, loose)
resisted probing: the full probe resolved 2 of 2350 unknowns. Two
changes followed:
- `probe()` stops after a pass that resolves under 1% of the unknowns
  (one pass on a loose mid-size puzzle still costs ~13,000 work, but
  it no longer runs empty passes).
- The search only keeps per-node probing when the full probe resolved
  over a fifth of the unknowns; on a loose puzzle it leans on the
  belief ranking alone. Pure BP-DFS on that loose i006 fixed fewer
  cells than the probing search, so the puzzle stays unsolved either
  way  -  the 40-50 tier is borderline on loose draws.

## Budgets (wall-time safety)

`TOTAL_WORK = 360,000`, `TOTAL_NODES = 32,000`; per-puzzle caps:
up to 900 cells -> 40,000 work / 3,000 nodes; up to 2500 cells ->
150,000 / 10,000; larger -> 70,000 / 8,000. The large puzzles fail
at any budget tried, so buying them more work only costs wall time.
Practice wall 31.6 s, fresh sets 23.4 s / 18.6 s (limit 60 s).

## Verification (final, after all edits)

- `node test/fuzz.mjs 20000`: 0 mismatches.
- `node test/edge.mjs`: 10/10.
- `node test/score.mjs` (practice, kit's own checker): **6/10,
  600,000, wall 31.6 s**.
- Fresh set 1 (seed `39c5f7b6...`): **6/10, 600,000, wall 23.4 s**.
- Fresh set 2 (seed from `fresh-entry-set-2`): **5/10, 500,000,
  wall 18.6 s** (its i006 is a loose 40-50 puzzle).
- Determinism: two full practice runs byte-identical (`diff -r`
  clean).
- CJK scan over the whole entry dir (79 files): 0 files with CJK
  characters; `main.ts` and `LICENSE` are pure ASCII.
- Entry size: `main.ts` 43,158 bytes, `LICENSE` 1,065 bytes; the
  whole entry dir is ~808 KB including the test harness (the repo
  itself will hold only `main.ts`, `LICENSE`, `README.md`,
  `BUILD_NOTES.md`, well under the 1 MiB limit).

## What is still missing for submission

- No GitHub repo exists yet (must be created after the opening:
  `repo_created_after_open: true`; the kit `init` writes
  `.makefun/freshness.json`).
- No commit; Andrea's Phantom signature is required at submission
  time (the entry is signed).
- Transcripts are NOT required for this competition, so no transcript
  bundle is a blocker.
- The 60-70 puzzles (i007-i010) remain unsolved by every approach
  tried here and by the kit's own reference search. The entry ties
  the pre-opening draft at 600,000 on the practice set; it does not
  beat it.

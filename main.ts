// Nonogram solver: exact line solving by dynamic programming, counting-DP
// marginals, belief-guided decimation, probing, and depth-first search
// with snapshots.
//
// Method (standard techniques, original implementation):
//   - Every line is solved exactly: a forward/backward pass over the block
//     placements finds the cells every consistent placement agrees on.
//   - Propagation repeats line solving over dirty rows and columns to a
//     fixed point. A line that becomes fully known is checked against its
//     clue at once, so a contradiction is caught early.
//   - Marginals: a counting forward/backward pass weighs every placement
//     consistent with the known cells and gives each unknown cell the
//     fraction of placements that fill it. Belief propagation iterates
//     those weighted marginals: a row's weights are the column beliefs of
//     its cells and a column's the row beliefs, damped to convergence,
//     so each direction sees the other's evidence but not its own. Row
//     and column beliefs are combined (product of odds), and unknown
//     cells are ranked by how far their combined probability sits
//     from 0.5.
//   - Decimation: the search fixes the most confident unknown cell,
//     propagating after each fix. A contradiction backtracks to the last
//     choice point (a grid snapshot) and tries the other value.
//   - Probing: at each search node a small set of cells from the most
//     constrained lines is tried both ways. A value that contradicts is
//     ruled out; a cell whose trials agree is forced; the first candidate
//     still unknown becomes the branch cell. Small and mid-size puzzles
//     are probed in full once before the search. On large puzzles the
//     trials prove almost nothing and cost far more than they save, so
//     those skip probing and lean on the belief ranking instead.
//   - Budgets are counted in units of work (line solves, counting passes,
//     and search nodes), never in wall-clock time, so two runs on the same
//     set write the same bytes. The program reads no clock and no
//     randomness; the only environment values it reads are
//     MAKEFUN_INPUT_DIR and MAKEFUN_OUTPUT_DIR, which pick the input and
//     output directories for local testing and never change how a puzzle
//     is solved.
//
// Input:  /input/<id>/puzzle.txt (or $MAKEFUN_INPUT_DIR) - "<width> <height>",
//         then one clue line per row, then one per column; an empty clue is "0".
// Output: /output/<id>/solution.txt (or $MAKEFUN_OUTPUT_DIR) - one line per
//         row of '#' (filled) and '.' (empty). A puzzle the search budget
//         cannot finish is still answered in format, with its best partial
//         grid (unknown cells written empty), so every instance is answered.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// How much of the whole set's work budget a puzzle may take is decided by
// its size; work left over by earlier puzzles flows to later ones.
// The whole set is allowed at most this much work and this many search
// nodes, shared across the ten puzzles. The caps are sized so the run
// finishes well inside the 60-second wall even on a slower machine:
// the puzzles that solve do so cheaply, and the large ones fail at any
// budget tried, so there is no point buying them more work.
const TOTAL_WORK = 360000;
const TOTAL_NODES = 32000;
// Puzzles larger than this skip the full probe: at that size it burns work
// while resolving almost nothing, and the search probes instead.
const FULL_PROBE_MAX_CELLS = 2500;
// Candidate cells probed at each search node, and probing rounds per node.
const CANDIDATE_CELLS = 32;
const PROBE_ROUNDS = 2;
// Fixes between marginal refreshes, by puzzle size.
const REFRESH_SMALL = 8;
// On large puzzles the beliefs stay useful for hundreds of fixes, and a
// refresh is costly, so refresh rarely there.
const REFRESH_LARGE = 100;
// A decimation batch also fixes further cells this confident, at most
// BATCH_MAX of them, from the same ranking. Set to 0: batch cells are not
// choice points, so a wrong batch cell can never be flipped by
// backtracking, and it exhausts the search tree without solving. Every
// fix is a choice point instead.
const BATCH_MAX = 0;
const BATCH_MIN_CONF = 0.9;

function parsePuzzle(text) {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0].split(/\s+/).map(Number);
  const clue = (l) => (l.trim() === '0' ? [] : l.trim().split(/\s+/).map(Number));
  const rows = lines.slice(1, 1 + height).map(clue);
  const cols = lines.slice(1 + height, 1 + height + width).map(clue);
  return { width, height, rows, cols };
}

class Solver {
  constructor(puzzle) {
    this.W = puzzle.width;
    this.H = puzzle.height;
    this.rows = puzzle.rows;
    this.cols = puzzle.cols;
    this.cells = this.W * this.H;
    let maxL = 0;
    let maxK = 0;
    for (const c of this.rows) {
      if (this.W > maxL) maxL = this.W;
      if (c.length > maxK) maxK = c.length;
    }
    for (const c of this.cols) {
      if (this.H > maxL) maxL = this.H;
      if (c.length > maxK) maxK = c.length;
    }
    this.maxL = maxL;
    this.maxK = maxK;
    const L = maxL;
    const K = maxK;
    // Scratch buffers, reused by every line solve (single-threaded, no
    // re-entrancy: a solve never calls another solve while running). Every
    // table is zero-filled over its used region at the start of each call:
    // the recurrences never write the boundary slots, whose correct value
    // is 0, so stale values there would wrongly admit placements.
    this.fwd = new Uint8Array((K + 1) * (L + 1));
    this.bwd = new Uint8Array((K + 1) * (L + 1));
    this.cfwd = new Float64Array((K + 1) * (L + 1));
    this.cbwd = new Float64Array((K + 1) * (L + 2));
    this.eb = new Int32Array(L + 1);
    this.fb = new Int32Array(L + 1);
    this.canEmpty = new Uint8Array(L);
    this.fillMark = new Int32Array(L + 1);
    this.rowBuf = new Int8Array(this.W);
    this.rowOut = new Int8Array(this.W);
    this.colBuf = new Int8Array(this.H);
    this.colOut = new Int8Array(this.H);
    this.margBuf = new Float64Array(L);
    this.rowMarg = new Float64Array(this.cells).fill(-1);
    this.colMarg = new Float64Array(this.cells).fill(-1);
    // Belief-propagation state: the row and column factors' beliefs and
    // the combined belief per cell, all warm-started at 0.5 and carried
    // across refreshes inside one puzzle.
    this.rowBel = new Float64Array(this.cells).fill(0.5);
    this.colBel = new Float64Array(this.cells).fill(0.5);
    this.bel = new Float64Array(this.cells).fill(0.5);
    this.odds = new Float64Array(L);
    this.wPrefix = new Float64Array(L + 1);
    this.favored = new Int8Array(this.cells);
    this.conf = new Float64Array(this.cells);
    this.rank = new Int32Array(this.cells);
    this.rankLen = 0;
    this.rd = new Uint8Array(this.H);
    this.cd = new Uint8Array(this.W);
    // Trial grids and dirty flags for probing, reused to avoid allocation.
    this.trialA = new Int8Array(this.W * this.H);
    this.trialB = new Int8Array(this.W * this.H);
    this.rdT = new Uint8Array(this.H);
    this.cdT = new Uint8Array(this.W);
    this.rdAll = new Uint8Array(this.H);
    this.cdAll = new Uint8Array(this.W);
    this.work = 0;
    this.nodes = 0;
    this.workLimit = Infinity;
    this.nodeLimit = Infinity;
    this.exitReason = '';
    this.refreshEvery = REFRESH_SMALL;
  }

  // Prefix counts of known EMPTY and FILLED cells, for the noEmpty and
  // noFilled tests the DP recurrences use.
  prefix(line) {
    const L = line.length;
    const eb = this.eb;
    const fb = this.fb;
    eb[0] = 0;
    fb[0] = 0;
    for (let i = 0; i < L; i++) {
      eb[i + 1] = eb[i] + (line[i] === EMPTY ? 1 : 0);
      fb[i + 1] = fb[i] + (line[i] === FILLED ? 1 : 0);
    }
  }

  // One line solved exactly: every cell all placements consistent with the
  // known cells and the clue agree on is written to `out`. Answers false
  // when no placement fits the line at all.
  solveLine(line, clue, out) {
    const L = line.length;
    const k = clue.length;
    const W1 = L + 1;
    this.prefix(line);
    const eb = this.eb;
    const fb = this.fb;
    const noEmpty = (a, b) => eb[b] - eb[a] === 0;
    const noFilled = (a, b) => fb[b] - fb[a] === 0;
    const fwd = this.fwd;
    const bwd = this.bwd;
    fwd.fill(0, 0, (k + 1) * W1);
    bwd.fill(0, 0, (k + 1) * W1);
    // fwd[j * W1 + i]: blocks 0..j-1 fit inside cells [0, i).
    for (let i = 0; i <= L; i++) fwd[i] = noFilled(0, i) ? 1 : 0;
    for (let j = 1; j <= k; j++) {
      const len = clue[j - 1];
      const base = j * W1;
      const prev = (j - 1) * W1;
      for (let i = 1; i <= L; i++) {
        let ok = 0;
        // Cell i-1 empty: the same j blocks fit in [0, i).
        if (fwd[base + i - 1] === 1 && line[i - 1] !== FILLED) ok = 1;
        // Or block j-1 ends at i: it spans [i-len, i).
        if (ok === 0) {
          const s = i - len;
          if (s >= 0 && noEmpty(s, i)) {
            if (j === 1) ok = fwd[s] === 1 ? 1 : 0;
            else if (s >= 1 && line[s - 1] !== FILLED && fwd[prev + s - 1] === 1) ok = 1;
          }
        }
        fwd[base + i] = ok;
      }
    }
    if (fwd[k * W1 + L] !== 1) return false;
    // bwd[j * W1 + i]: blocks j..k-1 fit inside cells [i, L).
    for (let i = 0; i <= L; i++) bwd[k * W1 + i] = noFilled(i, L) ? 1 : 0;
    for (let j = k - 1; j >= 0; j--) {
      const len = clue[j];
      const base = j * W1;
      const next = (j + 1) * W1;
      for (let i = L - 1; i >= 0; i--) {
        let ok = 0;
        // Cell i empty: blocks j.. fit from i+1.
        if (line[i] !== FILLED && bwd[base + i + 1] === 1) ok = 1;
        // Or block j starts at i: it spans [i, i+len).
        if (ok === 0) {
          const e = i + len;
          if (e <= L && noEmpty(i, e)) {
            if (j === k - 1) ok = bwd[k * W1 + e] === 1 ? 1 : 0;
            else if (e < L && line[e] !== FILLED && bwd[next + e + 1] === 1) ok = 1;
          }
        }
        bwd[base + i] = ok;
      }
    }
    // A cell may be empty when some split of the blocks leaves it out.
    const canEmpty = this.canEmpty;
    for (let c = 0; c < L; c++) {
      if (line[c] === FILLED) {
        canEmpty[c] = 0;
        continue;
      }
      let e = 0;
      for (let j = 0; j <= k; j++) {
        if (fwd[j * W1 + c] === 1 && bwd[j * W1 + c + 1] === 1) {
          e = 1;
          break;
        }
      }
      canEmpty[c] = e;
    }
    // Mark every cell some valid placement of some block covers.
    const fillMark = this.fillMark;
    for (let i = 0; i <= L; i++) fillMark[i] = 0;
    for (let j = 0; j < k; j++) {
      const len = clue[j];
      const prev = j * W1;
      const next = (j + 1) * W1;
      for (let s = 0; s + len <= L; s++) {
        if (!noEmpty(s, s + len)) continue;
        let left;
        if (j === 0) left = fwd[s] === 1;
        else left = s >= 1 && line[s - 1] !== FILLED && fwd[prev + s - 1] === 1;
        if (!left) continue;
        const e = s + len;
        let right;
        if (j === k - 1) right = bwd[k * W1 + e] === 1;
        else right = e < L && line[e] !== FILLED && bwd[next + e + 1] === 1;
        if (!right) continue;
        fillMark[s]++;
        fillMark[e]--;
      }
    }
    let run = 0;
    for (let c = 0; c < L; c++) {
      run += fillMark[c];
      const f = run > 0;
      const e = canEmpty[c] === 1;
      if (!f && !e) return false;
      out[c] = f && e ? UNKNOWN : f ? FILLED : EMPTY;
    }
    return true;
  }

  // Whether a fully known line matches its clue.
  lineMatches(line, clue) {
    let bi = 0;
    let run = 0;
    for (let i = 0; i < line.length; i++) {
      if (line[i] === FILLED) run++;
      else if (run > 0) {
        if (bi >= clue.length || clue[bi] !== run) return false;
        bi++;
        run = 0;
      }
    }
    if (run > 0) {
      if (bi >= clue.length || clue[bi] !== run) return false;
      bi++;
    }
    return bi === clue.length;
  }

  // Whether a grid with no unknown cell satisfies every clue.
  verify(grid) {
    const W = this.W;
    const H = this.H;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) this.rowBuf[x] = grid[y * W + x];
      if (!this.lineMatches(this.rowBuf.subarray(0, W), this.rows[y])) return false;
    }
    for (let x = 0; x < W; x++) {
      for (let y = 0; y < H; y++) this.colBuf[y] = grid[y * W + x];
      if (!this.lineMatches(this.colBuf.subarray(0, H), this.cols[x])) return false;
    }
    return true;
  }

  // Line solving to a fixed point over the dirty rows and columns, changing
  // `grid` in place. 'solved' | 'stuck' | 'contradiction' | 'budget'.
  propagate(grid, rowDirty, colDirty) {
    const W = this.W;
    const H = this.H;
    let more = true;
    while (more) {
      more = false;
      for (let y = 0; y < H; y++) {
        if (rowDirty[y] === 0) continue;
        rowDirty[y] = 0;
        let unk = 0;
        for (let x = 0; x < W; x++) {
          const v = grid[y * W + x];
          this.rowBuf[x] = v;
          if (v === UNKNOWN) unk++;
        }
        if (unk === 0) {
          if (!this.lineMatches(this.rowBuf.subarray(0, W), this.rows[y])) return 'contradiction';
          continue;
        }
        if (++this.work > this.workLimit) return 'budget';
        if (!this.solveLine(this.rowBuf.subarray(0, W), this.rows[y], this.rowOut)) return 'contradiction';
        for (let x = 0; x < W; x++) {
          if (this.rowOut[x] !== this.rowBuf[x]) {
            grid[y * W + x] = this.rowOut[x];
            colDirty[x] = 1;
            more = true;
          }
        }
      }
      for (let x = 0; x < W; x++) {
        if (colDirty[x] === 0) continue;
        colDirty[x] = 0;
        let unk = 0;
        for (let y = 0; y < H; y++) {
          const v = grid[y * W + x];
          this.colBuf[y] = v;
          if (v === UNKNOWN) unk++;
        }
        if (unk === 0) {
          if (!this.lineMatches(this.colBuf.subarray(0, H), this.cols[x])) return 'contradiction';
          continue;
        }
        if (++this.work > this.workLimit) return 'budget';
        if (!this.solveLine(this.colBuf.subarray(0, H), this.cols[x], this.colOut)) return 'contradiction';
        for (let y = 0; y < H; y++) {
          if (this.colOut[y] !== this.colBuf[y]) {
            grid[y * W + x] = this.colOut[y];
            rowDirty[y] = 1;
            more = true;
          }
        }
      }
    }
    for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
    return this.verify(grid) ? 'solved' : 'contradiction';
  }

  // One line's filled marginals by counting placements: `marg[c]` is the
  // fraction of block placements consistent with the known cells and the
  // clue that fill cell c. Answers false when no placement fits.
  lineMarginals(line, clue, marg) {
    const L = line.length;
    const k = clue.length;
    const W1 = L + 1;
    const W2 = L + 2;
    this.prefix(line);
    const eb = this.eb;
    const fb = this.fb;
    const noEmpty = (a, b) => eb[b] - eb[a] === 0;
    const noFilled = (a, b) => fb[b] - fb[a] === 0;
    const cfwd = this.cfwd;
    const cbwd = this.cbwd;
    cfwd.fill(0, 0, (k + 1) * W1);
    cbwd.fill(0, 0, (k + 1) * W2);
    // cfwd[j * W1 + i]: placements of blocks 0..j-1 inside cells [0, i).
    for (let i = 0; i <= L; i++) cfwd[i] = noFilled(0, i) ? 1 : 0;
    for (let j = 1; j <= k; j++) {
      const len = clue[j - 1];
      const base = j * W1;
      const prev = (j - 1) * W1;
      for (let i = 1; i <= L; i++) {
        let v = 0;
        // Cell i-1 empty: the same j blocks fit in [0, i).
        if (line[i - 1] !== FILLED) v += cfwd[base + i - 1];
        // Or block j-1 ends at i: it spans [i-len, i).
        const s = i - len;
        if (s >= 0 && noEmpty(s, i)) {
          if (j === 1) v += cfwd[s];
          else if (s >= 1 && line[s - 1] !== FILLED) v += cfwd[prev + s - 1];
        }
        cfwd[base + i] = v;
      }
    }
    const total = cfwd[k * W1 + L];
    if (total === 0) return false;
    // cbwd[j * W2 + i]: placements of blocks j..k-1 inside cells [i, L).
    for (let i = 0; i <= L; i++) cbwd[k * W2 + i] = noFilled(i, L) ? 1 : 0;
    for (let j = k - 1; j >= 0; j--) {
      const len = clue[j];
      const base = j * W2;
      const next = (j + 1) * W2;
      for (let i = L - 1; i >= 0; i--) {
        let v = 0;
        // Cell i empty: blocks j.. fit from i+1.
        if (line[i] !== FILLED) v += cbwd[base + i + 1];
        // Or block j starts at i: it spans [i, i+len).
        const e = i + len;
        if (e <= L && noEmpty(i, e)) {
          if (j === k - 1) v += cbwd[k * W2 + e];
          else if (e < L && line[e] !== FILLED) v += cbwd[next + e + 1];
        }
        cbwd[base + i] = v;
      }
    }
    for (let c = 0; c < L; c++) {
      if (line[c] === FILLED) {
        marg[c] = 1;
        continue;
      }
      if (line[c] === EMPTY) {
        marg[c] = 0;
        continue;
      }
      let filled = 0;
      for (let j = 0; j < k; j++) {
        const len = clue[j];
        const prev = j * W1;
        const next = (j + 1) * W2;
        const s0 = c - len + 1 < 0 ? 0 : c - len + 1;
        const s1 = c < L - len ? c : L - len;
        for (let s = s0; s <= s1; s++) {
          const e = s + len;
          if (!noEmpty(s, e)) continue;
          let left;
          if (j === 0) left = noFilled(0, s) ? 1 : 0;
          else left = s >= 1 && line[s - 1] !== FILLED ? cfwd[prev + s - 1] : 0;
          if (left === 0) continue;
          let right;
          if (j === k - 1) right = noFilled(e, L) ? 1 : 0;
          else right = e < L && line[e] !== FILLED ? cbwd[next + e + 1] : 0;
          if (right === 0) continue;
          filled += left * right;
        }
      }
      let p = filled / total;
      if (p < 0) p = 0;
      if (p > 1) p = 1;
      marg[c] = p;
    }
    return true;
  }

  // One line's filled marginals by counting placements weighted by
  // per-cell odds: `odds[c]` is the prior odds that cell c is filled
  // (only unknown cells use it; a known cell contributes factor 1, its
  // value being fixed in every placement counted). Answers false when no
  // placement fits. Odds are clamped by the caller to [0.01, 100], which
  // keeps every partial product inside float64 range.
  lineWeightedMarginals(line, clue, odds, marg) {
    const L = line.length;
    const k = clue.length;
    const W1 = L + 1;
    const W2 = L + 2;
    this.prefix(line);
    const eb = this.eb;
    const fb = this.fb;
    const noEmpty = (a, b) => eb[b] - eb[a] === 0;
    const noFilled = (a, b) => fb[b] - fb[a] === 0;
    // Prefix products of the cell weights.
    const pw = this.wPrefix;
    pw[0] = 1;
    for (let i = 0; i < L; i++) pw[i + 1] = pw[i] * (line[i] === UNKNOWN ? odds[i] : 1);
    const blockW = (s, e) => pw[e] / pw[s];
    const cfwd = this.cfwd;
    const cbwd = this.cbwd;
    cfwd.fill(0, 0, (k + 1) * W1);
    cbwd.fill(0, 0, (k + 1) * W2);
    // cfwd[j * W1 + i]: weight of the placements of blocks 0..j-1 inside
    // cells [0, i).
    for (let i = 0; i <= L; i++) cfwd[i] = noFilled(0, i) ? 1 : 0;
    for (let j = 1; j <= k; j++) {
      const len = clue[j - 1];
      const base = j * W1;
      const prev = (j - 1) * W1;
      for (let i = 1; i <= L; i++) {
        let v = 0;
        // Cell i-1 empty: the same j blocks fit in [0, i).
        if (line[i - 1] !== FILLED) v += cfwd[base + i - 1];
        // Or block j-1 ends at i: it spans [i-len, i).
        const s = i - len;
        if (s >= 0 && noEmpty(s, i)) {
          const bw = blockW(s, i);
          if (j === 1) v += bw * cfwd[s];
          else if (s >= 1 && line[s - 1] !== FILLED) v += bw * cfwd[prev + s - 1];
        }
        cfwd[base + i] = v;
      }
    }
    const total = cfwd[k * W1 + L];
    if (total === 0 || !Number.isFinite(total)) return false;
    // cbwd[j * W2 + i]: weight of the placements of blocks j..k-1 inside
    // cells [i, L).
    for (let i = 0; i <= L; i++) cbwd[k * W2 + i] = noFilled(i, L) ? 1 : 0;
    for (let j = k - 1; j >= 0; j--) {
      const len = clue[j];
      const base = j * W2;
      const next = (j + 1) * W2;
      for (let i = L - 1; i >= 0; i--) {
        let v = 0;
        // Cell i empty: blocks j.. fit from i+1.
        if (line[i] !== FILLED) v += cbwd[base + i + 1];
        // Or block j starts at i: it spans [i, i+len).
        const e = i + len;
        if (e <= L && noEmpty(i, e)) {
          const bw = blockW(i, e);
          if (j === k - 1) v += bw * cbwd[k * W2 + e];
          else if (e < L && line[e] !== FILLED) v += bw * cbwd[next + e + 1];
        }
        cbwd[base + i] = v;
      }
    }
    for (let c = 0; c < L; c++) {
      if (line[c] === FILLED) {
        marg[c] = 1;
        continue;
      }
      if (line[c] === EMPTY) {
        marg[c] = 0;
        continue;
      }
      let filled = 0;
      for (let j = 0; j < k; j++) {
        const len = clue[j];
        const prev = j * W1;
        const next = (j + 1) * W2;
        const s0 = c - len + 1 < 0 ? 0 : c - len + 1;
        const s1 = c < L - len ? c : L - len;
        for (let s = s0; s <= s1; s++) {
          const e = s + len;
          if (!noEmpty(s, e)) continue;
          let left;
          if (j === 0) left = noFilled(0, s) ? 1 : 0;
          else left = s >= 1 && line[s - 1] !== FILLED ? cfwd[prev + s - 1] : 0;
          if (left === 0) continue;
          let right;
          if (j === k - 1) right = noFilled(e, L) ? 1 : 0;
          else right = e < L && line[e] !== FILLED ? cbwd[next + e + 1] : 0;
          if (right === 0) continue;
          filled += left * blockW(s, e) * right;
        }
      }
      let p = filled / total;
      if (!(p >= 0)) p = 0;
      if (p > 1) p = 1;
      marg[c] = p;
    }
    return true;
  }

  // Belief-propagation refresh of the marginals, then the ranking of the
  // unknown cells, most confident first. One iteration is a row pass and
  // a column pass of weighted marginals: a row's weights are the column
  // beliefs of its cells, a column's the row beliefs, so each direction
  // sees the other's evidence but not its own. Beliefs are damped and the
  // loop stops when the combined belief stops moving. The beliefs are
  // warm-started from the previous refresh, so a later refresh converges
  // in a few iterations. Answers false when some line has no consistent
  // placement or the work budget runs out.
  bpRefresh(grid) {
    const W = this.W;
    const H = this.H;
    const rowMarg = this.rowMarg;
    const colMarg = this.colMarg;
    const rowBel = this.rowBel;
    const colBel = this.colBel;
    const bel = this.bel;
    const odds = this.odds;
    const clampP = (p) => (p < 0.01 ? 0.01 : p > 0.99 ? 0.99 : p);
    const clampOdds = (p) => {
      const q = clampP(p);
      return q / (1 - q);
    };
    let maxChange = Infinity;
    for (let it = 0; it < 10 && maxChange > 0.01; it++) {
      maxChange = 0;
      // Row pass: weights from the column beliefs.
      for (let y = 0; y < H; y++) {
        let unk = 0;
        for (let x = 0; x < W; x++) {
          const v = grid[y * W + x];
          this.rowBuf[x] = v;
          if (v === UNKNOWN) {
            unk++;
            odds[x] = clampOdds(colBel[y * W + x]);
          }
        }
        if (unk === 0) continue;
        if (++this.work > this.workLimit) return false;
        if (!this.lineWeightedMarginals(this.rowBuf.subarray(0, W), this.rows[y], odds, this.margBuf)) return false;
        for (let x = 0; x < W; x++) {
          const nm = this.margBuf[x];
          const old = rowMarg[y * W + x];
          rowMarg[y * W + x] = old < 0 ? nm : 0.5 * old + 0.5 * nm;
        }
      }
      // Column pass: weights from the row beliefs.
      for (let x = 0; x < W; x++) {
        let unk = 0;
        for (let y = 0; y < H; y++) {
          const v = grid[y * W + x];
          this.colBuf[y] = v;
          if (v === UNKNOWN) {
            unk++;
            odds[y] = clampOdds(rowBel[y * W + x]);
          }
        }
        if (unk === 0) continue;
        if (++this.work > this.workLimit) return false;
        if (!this.lineWeightedMarginals(this.colBuf.subarray(0, H), this.cols[x], odds, this.margBuf)) return false;
        for (let y = 0; y < H; y++) {
          const nm = this.margBuf[y];
          const old = colMarg[y * W + x];
          colMarg[y * W + x] = old < 0 ? nm : 0.5 * old + 0.5 * nm;
        }
      }
      // Combined belief, as a product of odds, and how far it moved.
      for (let i = 0; i < grid.length; i++) {
        if (grid[i] !== UNKNOWN) continue;
        let pr = rowMarg[i];
        let pc = colMarg[i];
        if (pr < 0.001) pr = 0.001;
        if (pr > 0.999) pr = 0.999;
        if (pc < 0.001) pc = 0.001;
        if (pc > 0.999) pc = 0.999;
        const lo = Math.log(pr / (1 - pr)) + Math.log(pc / (1 - pc));
        let p = 1 / (1 + Math.exp(-lo));
        if (p < 0.001) p = 0.001;
        if (p > 0.999) p = 0.999;
        const d = Math.abs(p - bel[i]);
        if (d > maxChange) maxChange = d;
        bel[i] = p;
      }
    }
    // Rank the unknown cells by confidence, ties broken by cell index so
    // the order is fixed.
    const favored = this.favored;
    const conf = this.conf;
    const rank = this.rank;
    let n = 0;
    for (let i = 0; i < grid.length; i++) {
      if (grid[i] !== UNKNOWN) continue;
      const p = bel[i];
      favored[i] = p >= 0.5 ? FILLED : EMPTY;
      conf[i] = p >= 0.5 ? p : 1 - p;
      rank[n++] = i;
    }
    // Sort by confidence descending, then cell index ascending. The list
    // is short enough that a plain sort is fine; it is rebuilt often.
    const sub = Array.from(rank.subarray(0, n));
    sub.sort((a, b) => conf[b] - conf[a] || a - b);
    for (let i = 0; i < n; i++) rank[i] = sub[i];
    this.rankLen = n;
    return true;
  }

  propagateAll(grid) {
    this.rdAll.fill(1);
    this.cdAll.fill(1);
    return this.propagate(grid, this.rdAll, this.cdAll);
  }

  // One trial: `grid` copied to a trial buffer with `cell` set to `value`,
  // then line solving from that cell's row and column only. Returns the
  // trial's status; the trial grid is left in `trial`.
  trial(grid, cell, value, trial) {
    trial.set(grid);
    trial[cell] = value;
    this.rdT.fill(0);
    this.cdT.fill(0);
    this.rdT[(cell / this.W) | 0] = 1;
    this.cdT[cell % this.W] = 1;
    return this.propagate(trial, this.rdT, this.cdT);
  }

  // Whether a trial changed anything in the branch cell's row or column
  // beyond the cell itself. When it changed nothing there, its
  // propagation stopped at once, so the trial grid matches `grid`
  // everywhere else and no agreement scan over the whole grid can find
  // anything.
  trialMovedRowCol(grid, trial, cell) {
    const W = this.W;
    const H = this.H;
    const y = (cell / W) | 0;
    const x = cell % W;
    for (let xx = 0; xx < W; xx++) {
      if (xx !== x && trial[y * W + xx] !== grid[y * W + xx]) return true;
    }
    for (let yy = 0; yy < H; yy++) {
      if (yy !== y && trial[yy * W + x] !== grid[yy * W + x]) return true;
    }
    return false;
  }

  // The cells both trial grids agree on, written into `grid`. Answers
  // whether anything was set.
  applyAgreement(grid, trialA, trialB) {
    let changed = false;
    for (let i = 0; i < grid.length; i++) {
      if (grid[i] === UNKNOWN && trialA[i] !== UNKNOWN && trialA[i] === trialB[i]) {
        grid[i] = trialA[i];
        changed = true;
      }
    }
    return changed;
  }

  // Probing on `grid` (changed in place): line solving, then each unknown
  // cell tried filled and empty; a value that contradicts is ruled out,
  // the cells both trials agree on are set, and it goes on until a full
  // pass moves nothing. 'solved' | 'stuck' | 'contradiction' | 'budget'.
  probe(grid) {
    for (let pass = 0; ; pass++) {
      let moved = false;
      let before = 0;
      for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) before++;
      for (let cell = 0; cell < grid.length; cell++) {
        if (grid[cell] !== UNKNOWN) continue;
        if (this.work > this.workLimit) return 'budget';
        const sA = this.trial(grid, cell, FILLED, this.trialA);
        if (sA === 'solved') {
          grid.set(this.trialA);
          return 'solved';
        }
        const sB = this.trial(grid, cell, EMPTY, this.trialB);
        if (sB === 'solved' && sA === 'contradiction') {
          grid.set(this.trialB);
          return 'solved';
        }
        if (sA === 'budget' || sB === 'budget') return 'budget';
        if (sA === 'contradiction' && sB === 'contradiction') return 'contradiction';
        if (sA === 'contradiction') {
          grid.set(this.trialB);
          moved = true;
        } else if (sB === 'contradiction') {
          grid.set(this.trialA);
          moved = true;
        } else if (
          (this.trialMovedRowCol(grid, this.trialA, cell) || this.trialMovedRowCol(grid, this.trialB, cell)) &&
          this.applyAgreement(grid, this.trialA, this.trialB)
        ) {
          const s = this.propagateAll(grid);
          if (s !== 'stuck') return s;
          moved = true;
        }
      }
      if (!moved) break;
      let after = 0;
      for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) after++;
      // A pass that resolves under 1% of the unknowns is not productive:
      // on loose puzzles the trials almost all agree on nothing, so stop
      // instead of burning the budget on empty passes.
      if (before - after < Math.max(1, before * 0.01)) break;
    }
    for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
    return this.verify(grid) ? 'solved' : 'contradiction';
  }

  // Probing restricted to `cells`: tries each both ways and sets what the
  // trials prove. Returns {status, forced, bestCell}: status as in probe,
  // forced whether any cell was set, bestCell the first candidate still
  // unknown (the branch cell, from the most constrained lines).
  probeCells(grid, cells) {
    let forced = false;
    for (const cell of cells) {
      if (grid[cell] !== UNKNOWN) continue;
      if (this.work > this.workLimit) return { status: 'budget', forced, bestCell: -1 };
      const sA = this.trial(grid, cell, FILLED, this.trialA);
      if (sA === 'solved') {
        grid.set(this.trialA);
        return { status: 'solved', forced: true, bestCell: cell };
      }
      const sB = this.trial(grid, cell, EMPTY, this.trialB);
      if (sB === 'solved' && sA === 'contradiction') {
        grid.set(this.trialB);
        return { status: 'solved', forced: true, bestCell: cell };
      }
      if (sA === 'budget' || sB === 'budget') return { status: 'budget', forced, bestCell: -1 };
      if (sA === 'contradiction' && sB === 'contradiction') return { status: 'contradiction', forced, bestCell: -1 };
      if (sA === 'contradiction') {
        grid.set(this.trialB);
        forced = true;
        continue;
      }
      if (sB === 'contradiction') {
        grid.set(this.trialA);
        forced = true;
        continue;
      }
      if (
        (this.trialMovedRowCol(grid, this.trialA, cell) || this.trialMovedRowCol(grid, this.trialB, cell)) &&
        this.applyAgreement(grid, this.trialA, this.trialB)
      ) {
        forced = true;
        const s = this.propagateAll(grid);
        if (s !== 'stuck') return { status: s, forced, bestCell: -1 };
      }
    }
    let bestCell = -1;
    for (const cell of cells) {
      if (grid[cell] === UNKNOWN) {
        bestCell = cell;
        break;
      }
    }
    return { status: 'stuck', forced, bestCell };
  }

  // Line solving to a fixed point from the empty grid, once.
  // Returns {grid, status}.
  rootPropagate() {
    const grid = new Int8Array(this.cells);
    this.rd.fill(1);
    this.cd.fill(1);
    const status = this.propagate(grid, this.rd, this.cd);
    return { grid, status };
  }

  // Unknown cells of the most constrained lines (fewest unknown cells),
  // rows first then columns, at most `max` of them, in a fixed order.
  constrainedCells(grid, max) {
    const W = this.W;
    const H = this.H;
    const rowCount = new Int32Array(H);
    const colCount = new Int32Array(W);
    for (let y = 0; y < H; y++) {
      let n = 0;
      for (let x = 0; x < W; x++) if (grid[y * W + x] === UNKNOWN) n++;
      rowCount[y] = n;
    }
    for (let x = 0; x < W; x++) {
      let n = 0;
      for (let y = 0; y < H; y++) if (grid[y * W + x] === UNKNOWN) n++;
      colCount[x] = n;
    }
    const rowOrder = Array.from({ length: H }, (_, i) => i).sort((a, b) => rowCount[a] - rowCount[b] || a - b);
    const colOrder = Array.from({ length: W }, (_, i) => i).sort((a, b) => colCount[a] - colCount[b] || a - b);
    const out = [];
    const seen = new Uint8Array(this.cells);
    for (const y of rowOrder) {
      if (rowCount[y] === 0) continue;
      if (out.length >= max) break;
      for (let x = 0; x < W && out.length < max; x++) {
        const c = y * W + x;
        if (grid[c] === UNKNOWN && seen[c] === 0) {
          seen[c] = 1;
          out.push(c);
        }
      }
    }
    for (const x of colOrder) {
      if (colCount[x] === 0) continue;
      if (out.length >= max) break;
      for (let y = 0; y < H && out.length < max; y++) {
        const c = y * W + x;
        if (grid[c] === UNKNOWN && seen[c] === 0) {
          seen[c] = 1;
          out.push(c);
        }
      }
    }
    return out;
  }

  // Solve one puzzle inside the given work and node budgets.
  // Returns {grid, solved}.
  solve(workLimit, nodeLimit) {
    this.workLimit = workLimit;
    this.nodeLimit = nodeLimit;
    this.refreshEvery = this.cells > 2500 ? REFRESH_LARGE : REFRESH_SMALL;
    const grid = new Int8Array(this.cells);
    const W = this.W;
    const H = this.H;
    this.rd.fill(1);
    this.cd.fill(1);
    let status = this.propagate(grid, this.rd, this.cd);
    if (status === 'solved') { this.exitReason = 'root-solved'; return { grid, solved: true }; }
    if (status !== 'stuck') { this.exitReason = 'root-' + status; return { grid, solved: false }; }
    // The full probe cracks small and mid-size puzzles; on large ones it
    // burns work while resolving almost nothing, so those go straight to
    // the search, which probes a small candidate set at every node. The
    // probe's own yield decides whether the search keeps probing: when
    // the full probe resolved under a fifth of the unknowns the puzzle is
    // loose, the trials prove almost nothing there either, and the
    // search is cheaper leaning on the belief ranking alone.
    let probeInSearch = false;
    if (this.cells <= FULL_PROBE_MAX_CELLS) {
      let before = 0;
      for (let i = 0; i < this.cells; i++) if (grid[i] === UNKNOWN) before++;
      const probed = this.probe(grid);
      if (probed === 'solved') { this.exitReason = 'probe-solved'; return { grid, solved: true }; }
      if (probed === 'contradiction' || probed === 'budget') { this.exitReason = 'probe-' + probed; return { grid, solved: false }; }
      let after = 0;
      for (let i = 0; i < this.cells; i++) if (grid[i] === UNKNOWN) after++;
      probeInSearch = before > 0 && (before - after) / before > 0.2;
    }
    // Choice points: {snap, cell, value, flipped}. snap is the grid before
    // the choice; flipping restores it and sets the other value.
    const choices = [];
    // Backtrack: flip the most recent choice whose other value is untried;
    // discard choices exhausted on both values. Answers false when no
    // choice is left to flip.
    const doBacktrack = () => {
      while (choices.length > 0) {
        const ch = choices.pop();
        if (ch.flipped) continue;
        grid.set(ch.snap);
        grid[ch.cell] = ch.value === FILLED ? EMPTY : FILLED;
        ch.flipped = true;
        ch.snap = null;
        choices.push(ch);
        this.rd.fill(1);
        this.cd.fill(1);
        // Pull the beliefs back toward 0.5, so the next refresh does not
        // walk straight back into the fixed point that just failed.
        for (let i = 0; i < this.cells; i++) {
          this.rowBel[i] = 0.5 + 0.6 * (this.rowBel[i] - 0.5);
          this.colBel[i] = 0.5 + 0.6 * (this.colBel[i] - 0.5);
          this.bel[i] = 0.5 + 0.6 * (this.bel[i] - 0.5);
        }
        fixesSinceRefresh = Infinity;
        return true;
      }
      return false;
    };
    let rankIdx = 0;
    let fixesSinceRefresh = Infinity;
    while (true) {
      if (this.work > this.workLimit || this.nodes >= this.nodeLimit) { this.exitReason = 'budget'; return { grid, solved: false }; }
      status = this.propagate(grid, this.rd, this.cd);
      if (status === 'solved') { this.exitReason = 'solved'; return { grid, solved: true }; }
      if (status === 'budget') { this.exitReason = 'propagate-budget'; return { grid, solved: false }; }
      if (status === 'contradiction') {
        if (!doBacktrack()) { this.exitReason = 'backtrack-exhausted'; return { grid, solved: false }; }
        continue;
      }
      // Probe a small set of cells from the most constrained lines: what
      // the trials prove is set, and the first candidate still unknown
      // becomes the branch cell. Up to two rounds while probing forces
      // cells. On large puzzles the trials prove almost nothing and cost
      // far more than they save, so those skip probing and lean on the
      // belief ranking instead.
      let bestCell = -1;
      let probed = false;
      if (probeInSearch) {
        for (let round = 0; round < PROBE_ROUNDS; round++) {
        const cells = this.constrainedCells(grid, CANDIDATE_CELLS);
        if (cells.length === 0) break;
        const r = this.probeCells(grid, cells);
        if (r.status === 'solved') { this.exitReason = 'probe-solved'; return { grid, solved: true }; }
        if (r.status === 'budget') { this.exitReason = 'probe-budget'; return { grid, solved: false }; }
        if (r.status === 'contradiction') {
          if (!doBacktrack()) { this.exitReason = 'probe-backtrack-exhausted'; return { grid, solved: false }; }
          probed = true;
          bestCell = -1;
          break;
        }
        probed = true;
        if (r.bestCell >= 0) bestCell = r.bestCell;
        if (!r.forced) break;
        status = this.propagate(grid, this.rd, this.cd);
        if (status === 'solved') { this.exitReason = 'solved'; return { grid, solved: true }; }
        if (status === 'budget') { this.exitReason = 'propagate-budget'; return { grid, solved: false }; }
        if (status === 'contradiction') {
          if (!doBacktrack()) { this.exitReason = 'backtrack-exhausted'; return { grid, solved: false }; }
          bestCell = -1;
          break;
        }
        }
      }
      if (probed && bestCell < 0) continue;
      // Branch cell: the probe's candidate when there is one, else the
      // most confident unknown cell from the belief ranking. The value is
      // the belief's favored value; the ranking is refreshed first so
      // favored is set for the cell (it is only written by a refresh).
      let cell = bestCell;
      if (cell < 0 || grid[cell] !== UNKNOWN) cell = -1;
      if (rankIdx >= this.rankLen || fixesSinceRefresh >= this.refreshEvery) {
        if (!this.bpRefresh(grid)) {
          // A failed refresh means the marginal machinery found a line
          // with no consistent placement: treat it as a contradiction
          // and backtrack rather than abandoning the puzzle.
          if (!doBacktrack()) { this.exitReason = 'rank-failed work=' + this.work; return { grid, solved: false }; }
          continue;
        }
        rankIdx = 0;
        fixesSinceRefresh = 0;
      }
      if (cell < 0) {
        while (rankIdx < this.rankLen) {
          const c = this.rank[rankIdx++];
          if (grid[c] === UNKNOWN) {
            cell = c;
            break;
          }
        }
      }
      if (cell < 0) { this.exitReason = 'no-cell'; return { grid, solved: false }; }
      const value = this.favored[cell];
      choices.push({ snap: grid.slice(), cell, value, flipped: false });
      this.nodes++;
      grid[cell] = value;
      this.rd[(cell / W) | 0] = 1;
      this.cd[cell % W] = 1;
      fixesSinceRefresh++;
    }
  }
}

// The automaton of one clue: states are (block index j, current run r),
// r = 0 meaning between blocks. trans[v][s] is the state after a cell of
// value v (0 empty, 1 filled), or -1 when the value cannot follow.
class Automaton {
  constructor(clue) {
    this.clue = clue;
    this.k = clue.length;
    this.M = 0;
    for (const l of clue) if (l > this.M) this.M = l;
    this.S = (this.k + 1) * (this.M + 1);
    this.trans = [new Int16Array(this.S).fill(-1), new Int16Array(this.S).fill(-1)];
    for (let j = 0; j <= this.k; j++) {
      const maxR = j < this.k ? clue[j] : 0;
      for (let r = 0; r <= maxR; r++) {
        const s = j * (this.M + 1) + r;
        // Empty: stay between blocks, or close a finished block.
        if (r === 0) this.trans[0][s] = s;
        else if (r === clue[j]) this.trans[0][s] = (j + 1) * (this.M + 1);
        // Filled: start block j, or extend the open run.
        if (j < this.k && r < clue[j]) this.trans[1][s] = j * (this.M + 1) + (r + 1);
      }
    }
    this.start = 0;
    this.accept = new Uint8Array(this.S);
    this.accept[this.k * (this.M + 1)] = 1;
    if (this.k > 0) this.accept[(this.k - 1) * (this.M + 1) + clue[this.k - 1]] = 1;
  }
}

function gridText(puzzle, grid) {
  const out = [];
  for (let y = 0; y < puzzle.height; y++) {
    let row = '';
    for (let x = 0; x < puzzle.width; x++) row += grid[y * puzzle.width + x] === FILLED ? '#' : '.';
    out.push(row);
  }
  return out.join('\n') + '\n';
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const ids = readdirSync(I).sort();
// The work budget is shared across the set: each puzzle takes at most its
// tier's cap out of what is left, so unused work flows to later puzzles.
// Small and mid-size puzzles are cheap and usually solve; the large ones
// get a bounded attempt each. Shares are whole numbers, computed without
// the clock.
const capFor = (cells) => (cells <= 900 ? 40000 : cells <= 2500 ? 150000 : 70000);
const nodeCapFor = (cells) => (cells <= 900 ? 3000 : cells <= 2500 ? 10000 : 8000);
let workLeft = TOTAL_WORK;
let nodesLeft = TOTAL_NODES;
for (const id of ids) {
  const puzzle = parsePuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
  const cells = puzzle.width * puzzle.height;
  const share = Math.min(capFor(cells), workLeft);
  const nodeShare = Math.min(nodeCapFor(cells), nodesLeft);
  const solver = new Solver(puzzle);
  const { grid, solved } = solver.solve(Math.max(1, share), Math.max(1, nodeShare));
  if (process.env.MAKEFUN_DEBUG) {
    console.error(id, puzzle.width + 'x' + puzzle.height, 'solved=' + solved, 'work=' + solver.work + '/' + share, 'nodes=' + solver.nodes + '/' + nodeShare, 'exit=' + solver.exitReason);
  }
  workLeft -= solver.work;
  nodesLeft -= solver.nodes;
  if (workLeft < 0) workLeft = 0;
  if (nodesLeft < 0) nodesLeft = 0;
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), gridText(puzzle, grid));
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeWorkouts, renderReport } from './strong_muse.mjs';

function makeWorkout(id, startDate, name, exercises) {
  return { id, startDate, endDate: startDate, timezoneId: 'America/New_York', logType: 'WORKOUT', name, exercises };
}

function makeSet(weightKg, reps, rpe = null) {
  return { weight: weightKg, reps, rpe, distance: null, duration: null, types: ['BARBELL_WEIGHT', 'REPS'] };
}

const KG_FOR_100_LB = 100 / 2.2046226218;
const KG_FOR_135_LB = 135 / 2.2046226218;
const KG_FOR_185_LB = 185 / 2.2046226218;
const KG_FOR_225_LB = 225 / 2.2046226218;

test('analyzes PRs, rep thresholds, 8-session progression, 28d volume, and same-weight rep gains', () => {
  const now = '2026-12-22T12:00:00.000Z';
  const exportData = {
    weightUnit: 'POUNDS',
    workouts: [
      // Previous 28d window (2026-10-27 to 2026-11-24)
      makeWorkout('w1', '2026-11-01T10:00:00Z', 'Push A', [
        {
          id: 'ex-bench',
          name: 'Bench Press (Barbell)',
          sets: [
            makeSet(KG_FOR_135_LB, 12),
            makeSet(KG_FOR_185_LB, 6),
          ],
          skippedSets: [],
        },
      ]),
      makeWorkout('w2', '2026-11-10T10:00:00Z', 'Push B', [
        {
          id: 'ex-bench',
          name: 'Bench Press (Barbell)',
          sets: [
            makeSet(KG_FOR_185_LB, 8),
            makeSet(KG_FOR_225_LB, 5),
          ],
          skippedSets: [],
        },
      ]),
      // Current 28d window (2026-11-24 to 2026-12-22)
      makeWorkout('w3', '2026-12-05T10:00:00Z', 'Push A', [
        {
          id: 'ex-bench',
          name: 'Bench Press (Barbell)',
          sets: [
            makeSet(KG_FOR_135_LB, 14),
            makeSet(KG_FOR_185_LB, 10),
            makeSet(KG_FOR_225_LB, 6),
          ],
          skippedSets: [],
        },
      ]),
    ],
  };

  const analysis = analyzeWorkouts(exportData, { now });
  assert.equal(analysis.unit, 'POUNDS');
  assert.equal(analysis.totalWorkouts, 3);

  const bench = analysis.exercises.find((e) => e.id === 'ex-bench');
  assert.ok(bench);
  assert.equal(Math.round(bench.maxWeight.weight), 225);
  assert.equal(bench.maxWeight.reps, 6);
  assert.equal(Math.round(bench.repThresholds[5].weight), 225);
  assert.equal(Math.round(bench.repThresholds[8].weight), 185);
  assert.equal(Math.round(bench.repThresholds[12].weight), 135);
  assert.equal(bench.sessions.length, 3);

  // Previous 28d: (135*12 + 185*6) + (185*8 + 225*5) = 2730 + 2605 = 5335
  assert.equal(Math.round(analysis.volume28d.previousWindow.volume), 5335);
  // Current 28d: 135*14 + 185*10 + 225*6 = 1890 + 1850 + 1350 = 5090
  assert.equal(Math.round(analysis.volume28d.currentWindow.volume), 5090);

  const bench225Change = analysis.repChanges.find(
    (r) => r.exercise === 'Bench Press (Barbell)' && Math.round(r.weight) === 225,
  );
  assert.ok(bench225Change);
  assert.equal(bench225Change.priorBestReps, 5);
  assert.equal(bench225Change.latestReps, 6);
  assert.equal(bench225Change.delta, 1);

  const report = renderReport(analysis);
  assert.match(report, /1\. 28-DAY TRAINING VOLUME COMPARISON/);
  assert.match(report, /2\. PERSONAL RECORDS BY EXERCISE/);
  assert.match(report, /3\. HEAVIEST SETS AT 5\+, 8\+, AND 12\+ REPS/);
  assert.match(report, /4\. REP CHANGES AT THE SAME WEIGHT/);
  assert.match(report, /5\. PROGRESSION ACROSS LAST 8 SESSIONS/);
  assert.match(report, /Bench Press \(Barbell\)/);
  assert.match(report, /\+1, IMPROVED/);
});

test('supports KILOGRAMS and bodyweight-only exercises cleanly', () => {
  const exportData = {
    weightUnit: 'KILOGRAMS',
    workouts: [
      makeWorkout('w1', '2026-12-01T10:00:00Z', 'Pull', [
        {
          id: 'ex-pullup',
          name: 'Pull Up',
          sets: [{ weight: null, reps: 10, rpe: 8, distance: null, duration: null, types: ['REPS'] }],
          skippedSets: [],
        },
        {
          id: 'ex-row',
          name: 'Barbell Row',
          sets: [makeSet(80, 8)],
          skippedSets: [],
        },
      ]),
    ],
  };

  const analysis = analyzeWorkouts(exportData, { now: '2026-12-22T12:00:00Z' });
  assert.equal(analysis.unit, 'KILOGRAMS');
  const pullup = analysis.exercises.find((e) => e.id === 'ex-pullup');
  assert.equal(pullup.mostReps.reps, 10);
  const report = renderReport(analysis);
  assert.match(report, /80 kg × 8 reps/);
  assert.match(report, /Most Reps: 10 reps/);
});

test('CLI end-to-end with --input and --out writes Strong-Progress.txt', () => {
  const dir = mkdtempSync(join(tmpdir(), 'strong-muse-'));
  try {
    const inputPath = join(dir, 'export.json');
    const outDir = join(dir, 'dropbox');
    writeFileSync(
      inputPath,
      JSON.stringify({
        weightUnit: 'POUNDS',
        workouts: [
          makeWorkout('w1', '2026-12-20T10:00:00Z', 'Full Body', [
            { id: 'ex-sq', name: 'Squat (Barbell)', sets: [makeSet(KG_FOR_100_LB, 5)], skippedSets: [] },
          ]),
        ],
      }),
    );

    execFileSync('node', ['strong_muse.mjs', '--once', '--input', inputPath, '--out', outDir], {
      cwd: process.cwd(),
    });

    const txt = readFileSync(join(outDir, 'Strong-Progress.txt'), 'utf8');
    assert.match(txt, /Squat \(Barbell\)/);
    assert.match(txt, /100 lb × 5 reps/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

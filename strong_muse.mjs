#!/usr/bin/env node
/**
 * strong_muse.mjs — Pulls workout history via `strong export --json`
 * and writes Strong-Progress.txt analytics for Meta Muse / Dropbox.
 */

import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';

const LB_PER_KG = 2.2046226218;
const DAY_MS = 24 * 60 * 60 * 1000;
const OUTPUT_FILENAME = 'Strong-Progress.txt';
const CONFIG_PATH = join(homedir(), '.config', 'strong-muse', 'config.json');

export function resolveUnit(exportData, unitOverride) {
  if (unitOverride === 'kg') return 'KILOGRAMS';
  if (unitOverride === 'lb') return 'POUNDS';
  return exportData?.weightUnit === 'KILOGRAMS' ? 'KILOGRAMS' : 'POUNDS';
}

export function toDisplayWeight(kg, unit) {
  if (kg === null || kg === undefined || !Number.isFinite(kg)) return null;
  return unit === 'KILOGRAMS' ? kg : kg * LB_PER_KG;
}

export function roundNum(val, decimals = 1) {
  if (val === null || val === undefined || !Number.isFinite(val)) return null;
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

export function formatWeight(displayWeight, unit) {
  if (displayWeight === null || displayWeight === undefined || !Number.isFinite(displayWeight)) {
    return 'BW';
  }
  const rounded = roundNum(displayWeight, 1);
  const label = unit === 'KILOGRAMS' ? 'kg' : 'lb';
  return `${rounded} ${label}`;
}

export function formatVolume(volume, unit) {
  const label = unit === 'KILOGRAMS' ? 'kg' : 'lb';
  return `${Math.round(volume).toLocaleString('en-US')} ${label}`;
}

function formatDate(iso) {
  if (!iso) return 'unknown-date';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'unknown-date';
  return d.toISOString().slice(0, 10);
}

function epley1RM(weight, reps) {
  if (!weight || weight <= 0 || !reps || reps <= 0) return 0;
  if (reps === 1) return weight;
  return weight * (1 + reps / 30);
}

function pickBetterSet(current, candidate, comparator) {
  if (!current) return candidate;
  return comparator(candidate, current) > 0 ? candidate : current;
}

/**
 * Analyze an export object produced by `strong export --json` and return
 * structured analytics across all 5 requested metrics.
 */
export function analyzeWorkouts(exportData, options = {}) {
  const unit = resolveUnit(exportData, options.unit);
  const now = options.now ? new Date(options.now) : new Date();
  const nowMs = now.getTime();
  const currentStartMs = nowMs - 28 * DAY_MS;
  const prevStartMs = nowMs - 56 * DAY_MS;

  const rawWorkouts = Array.isArray(exportData?.workouts) ? exportData.workouts : [];
  const workouts = rawWorkouts
    .filter((w) => w && w.startDate && !Number.isNaN(new Date(w.startDate).getTime()))
    .map((w) => ({ ...w, _ms: new Date(w.startDate).getTime(), _date: formatDate(w.startDate) }))
    .sort((a, b) => a._ms - b._ms);

  const exerciseMap = new Map();

  let current28Workouts = 0;
  let prev28Workouts = 0;
  let current28Sets = 0;
  let prev28Sets = 0;
  let current28Volume = 0;
  let prev28Volume = 0;

  for (const workout of workouts) {
    const inCurrent28 = workout._ms >= currentStartMs && workout._ms <= nowMs;
    const inPrev28 = workout._ms >= prevStartMs && workout._ms < currentStartMs;
    if (inCurrent28) current28Workouts += 1;
    if (inPrev28) prev28Workouts += 1;

    for (const ex of workout.exercises ?? []) {
      const sets = Array.isArray(ex.sets) ? ex.sets : [];
      if (sets.length === 0) continue;

      const key = ex.id || ex.name;
      if (!exerciseMap.has(key)) {
        exerciseMap.set(key, {
          id: key,
          name: ex.name || key,
          sessions: [],
          maxWeight: null,
          bestE1RM: null,
          bestSetVolume: null,
          mostReps: null,
          repThresholds: { 5: null, 8: null, 12: null },
          weightHistory: new Map(), // bucketWeight -> [{ date, ms, maxReps }]
          current28: { sessions: 0, sets: 0, volume: 0 },
          prev28: { sessions: 0, sets: 0, volume: 0 },
        });
      }

      const rec = exerciseMap.get(key);
      if (ex.name && rec.name === rec.id) rec.name = ex.name;

      let sessionVolume = 0;
      let topSet = null;
      const sessionMaxRepsByBucket = new Map();

      for (const s of sets) {
        const displayWeight = toDisplayWeight(s.weight, unit);
        const reps = typeof s.reps === 'number' && Number.isFinite(s.reps) ? s.reps : null;
        const hasWeight = displayWeight !== null && displayWeight > 0;
        const hasReps = reps !== null && reps > 0;
        const vol = hasWeight && hasReps ? displayWeight * reps : 0;
        sessionVolume += vol;

        const entry = {
          weight: displayWeight,
          reps,
          rpe: s.rpe ?? null,
          volume: vol,
          e1rm: hasWeight && hasReps ? epley1RM(displayWeight, reps) : 0,
          date: workout._date,
          ms: workout._ms,
        };

        if (hasWeight) {
          rec.maxWeight = pickBetterSet(rec.maxWeight, entry, (a, b) => {
            if (a.weight !== b.weight) return a.weight - b.weight;
            return (a.reps ?? 0) - (b.reps ?? 0);
          });
        }
        if (entry.e1rm > 0) {
          rec.bestE1RM = pickBetterSet(rec.bestE1RM, entry, (a, b) => a.e1rm - b.e1rm);
        }
        if (vol > 0) {
          rec.bestSetVolume = pickBetterSet(rec.bestSetVolume, entry, (a, b) => a.volume - b.volume);
        }
        if (hasReps) {
          rec.mostReps = pickBetterSet(rec.mostReps, entry, (a, b) => {
            if (a.reps !== b.reps) return a.reps - b.reps;
            return (a.weight ?? 0) - (b.weight ?? 0);
          });
        }

        if (hasWeight && hasReps) {
          for (const threshold of [5, 8, 12]) {
            if (reps >= threshold) {
              rec.repThresholds[threshold] = pickBetterSet(
                rec.repThresholds[threshold],
                entry,
                (a, b) => {
                  if (a.weight !== b.weight) return a.weight - b.weight;
                  if (a.reps !== b.reps) return a.reps - b.reps;
                  return a.ms - b.ms;
                },
              );
            }
          }

          const bucket = roundNum(displayWeight, 1);
          const prevMax = sessionMaxRepsByBucket.get(bucket) ?? 0;
          if (reps > prevMax) sessionMaxRepsByBucket.set(bucket, reps);
        }

        topSet = pickBetterSet(topSet, entry, (a, b) => {
          const aw = a.weight ?? 0;
          const bw = b.weight ?? 0;
          if (aw !== bw) return aw - bw;
          return (a.reps ?? 0) - (b.reps ?? 0);
        });
      }

      for (const [bucket, maxReps] of sessionMaxRepsByBucket.entries()) {
        if (!rec.weightHistory.has(bucket)) rec.weightHistory.set(bucket, []);
        rec.weightHistory.get(bucket).push({
          date: workout._date,
          ms: workout._ms,
          maxReps,
        });
      }

      rec.sessions.push({
        date: workout._date,
        ms: workout._ms,
        workoutName: workout.name || 'Workout',
        setCount: sets.length,
        volume: sessionVolume,
        topSet,
      });

      if (inCurrent28) {
        rec.current28.sessions += 1;
        rec.current28.sets += sets.length;
        rec.current28.volume += sessionVolume;
        current28Sets += sets.length;
        current28Volume += sessionVolume;
      } else if (inPrev28) {
        rec.prev28.sessions += 1;
        rec.prev28.sets += sets.length;
        rec.prev28.volume += sessionVolume;
        prev28Sets += sets.length;
        prev28Volume += sessionVolume;
      }
    }
  }

  const exercises = Array.from(exerciseMap.values()).sort((a, b) => {
    const aLast = a.sessions.at(-1)?.ms ?? 0;
    const bLast = b.sessions.at(-1)?.ms ?? 0;
    return bLast - aLast || a.name.localeCompare(b.name);
  });

  const repChanges = [];
  for (const ex of exercises) {
    for (const [bucket, entries] of ex.weightHistory.entries()) {
      if (entries.length < 2) continue;
      const latest = entries[entries.length - 1];
      const priorEntries = entries.slice(0, -1);
      const priorBest = priorEntries.reduce((m, e) => (e.maxReps > m.maxReps ? e : m), priorEntries[0]);
      const delta = latest.maxReps - priorBest.maxReps;
      repChanges.push({
        exercise: ex.name,
        weight: bucket,
        latestReps: latest.maxReps,
        latestDate: latest.date,
        priorBestReps: priorBest.maxReps,
        priorBestDate: priorBest.date,
        delta,
        sessionCount: entries.length,
      });
    }
  }
  repChanges.sort((a, b) => b.delta - a.delta || b.latestDate.localeCompare(a.latestDate));

  return {
    generatedAt: now.toISOString(),
    unit,
    totalWorkouts: workouts.length,
    dateRange: workouts.length
      ? { start: workouts[0]._date, end: workouts[workouts.length - 1]._date }
      : null,
    volume28d: {
      currentWindow: {
        start: formatDate(new Date(currentStartMs).toISOString()),
        end: formatDate(now.toISOString()),
        workouts: current28Workouts,
        sets: current28Sets,
        volume: current28Volume,
      },
      previousWindow: {
        start: formatDate(new Date(prevStartMs).toISOString()),
        end: formatDate(new Date(currentStartMs - 1).toISOString()),
        workouts: prev28Workouts,
        sets: prev28Sets,
        volume: prev28Volume,
      },
    },
    exercises,
    repChanges,
  };
}

function pctChange(curr, prev) {
  if (prev === 0) return curr > 0 ? '+∞%' : '0.0%';
  const pct = ((curr - prev) / prev) * 100;
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(1)}%`;
}

function formatSetLabel(set, unit) {
  if (!set) return '—';
  const w = set.weight !== null && set.weight > 0 ? formatWeight(set.weight, unit) : 'BW';
  const r = set.reps !== null ? `${set.reps} reps` : '—';
  return `${w} × ${r} (${set.date})`;
}

function summarizeTrend(sessions, unit) {
  if (sessions.length < 2) return 'single session';
  const first = sessions[0];
  const last = sessions[sessions.length - 1];
  const firstE1RM = first.topSet?.e1rm ?? 0;
  const lastE1RM = last.topSet?.e1rm ?? 0;
  if (firstE1RM > 0 && lastE1RM > 0) {
    const diff = roundNum(lastE1RM - firstE1RM, 1);
    const label = unit === 'KILOGRAMS' ? 'kg' : 'lb';
    if (Math.abs(diff) < 0.5) return `flat est. 1RM (${roundNum(lastE1RM, 1)} ${label})`;
    return `${diff > 0 ? '+' : ''}${diff} ${label} est. 1RM (${roundNum(firstE1RM, 1)} → ${roundNum(lastE1RM, 1)} ${label})`;
  }
  const firstVol = first.volume;
  const lastVol = last.volume;
  if (firstVol > 0 || lastVol > 0) {
    return `volume ${pctChange(lastVol, firstVol)}`;
  }
  const firstReps = first.topSet?.reps ?? 0;
  const lastReps = last.topSet?.reps ?? 0;
  const repDiff = lastReps - firstReps;
  return `${repDiff >= 0 ? '+' : ''}${repDiff} top-set reps`;
}

/**
 * Render the analyzed workout metrics as a clean Strong-Progress.txt report.
 */
export function renderReport(analysis) {
  const { unit, volume28d, exercises, repChanges } = analysis;
  const lines = [];

  lines.push('STRONG WORKOUT ANALYTICS — PROGRESS REPORT');
  lines.push('='.repeat(44));
  lines.push(`Generated: ${analysis.generatedAt}`);
  lines.push(`Display Unit: ${unit === 'KILOGRAMS' ? 'kg' : 'lb'}`);
  lines.push(`Total Workouts Analyzed: ${analysis.totalWorkouts}`);
  if (analysis.dateRange) {
    lines.push(`History Range: ${analysis.dateRange.start} to ${analysis.dateRange.end}`);
  }
  lines.push('Note: strong-cli exports completed sets without a warm-up flag, so warm-up sets may appear in set counts/volume.');
  lines.push('');

  if (analysis.totalWorkouts === 0) {
    lines.push('No completed workouts found.');
    return `${lines.join('\n')}\n`;
  }

  // 1. Training volume changes between 28-day periods
  lines.push('1. 28-DAY TRAINING VOLUME COMPARISON');
  lines.push('-'.repeat(37));
  const cur = volume28d.currentWindow;
  const prev = volume28d.previousWindow;
  lines.push(`Current 28d  (${cur.start} .. ${cur.end}): ${cur.workouts} workouts | ${cur.sets} sets | ${formatVolume(cur.volume, unit)}`);
  lines.push(`Previous 28d (${prev.start} .. ${prev.end}): ${prev.workouts} workouts | ${prev.sets} sets | ${formatVolume(prev.volume, unit)}`);
  lines.push(`Overall Volume Change: ${pctChange(cur.volume, prev.volume)} | Sets Change: ${pctChange(cur.sets, prev.sets)}`);
  lines.push('');
  const active28 = exercises.filter((e) => e.current28.volume > 0 || e.prev28.volume > 0);
  if (active28.length > 0) {
    lines.push('By Exercise (28d vs prior 28d):');
    for (const ex of active28) {
      const cVol = formatVolume(ex.current28.volume, unit);
      const pVol = formatVolume(ex.prev28.volume, unit);
      lines.push(
        `  - ${ex.name}: ${pVol} (${ex.prev28.sessions}d) -> ${cVol} (${ex.current28.sessions}d) [${pctChange(ex.current28.volume, ex.prev28.volume)}]`,
      );
    }
  } else {
    lines.push('No workouts recorded in the last 56 days.');
  }
  lines.push('');

  // 2. Personal records by exercise
  lines.push('2. PERSONAL RECORDS BY EXERCISE');
  lines.push('-'.repeat(31));
  for (const ex of exercises) {
    const parts = [];
    if (ex.maxWeight) parts.push(`Max Weight: ${formatSetLabel(ex.maxWeight, unit)}`);
    if (ex.bestE1RM) parts.push(`Est. 1RM: ${formatWeight(ex.bestE1RM.e1rm, unit)} (${ex.bestE1RM.date})`);
    if (ex.bestSetVolume) {
      parts.push(`Best Set Vol: ${formatVolume(ex.bestSetVolume.volume, unit)} (${formatSetLabel(ex.bestSetVolume, unit)})`);
    }
    if (!ex.maxWeight && ex.mostReps) {
      parts.push(`Most Reps: ${ex.mostReps.reps} reps (${ex.mostReps.date})`);
    }
    if (parts.length > 0) {
      lines.push(`- ${ex.name}: ${parts.join(' | ')}`);
    }
  }
  lines.push('');

  // 3. Heaviest sets at 5+, 8+, and 12+ reps
  lines.push('3. HEAVIEST SETS AT 5+, 8+, AND 12+ REPS');
  lines.push('-'.repeat(40));
  for (const ex of exercises) {
    const r5 = ex.repThresholds[5];
    const r8 = ex.repThresholds[8];
    const r12 = ex.repThresholds[12];
    if (!r5 && !r8 && !r12) continue;
    lines.push(
      `- ${ex.name}: 5+ reps: ${formatSetLabel(r5, unit)} | 8+ reps: ${formatSetLabel(r8, unit)} | 12+ reps: ${formatSetLabel(r12, unit)}`,
    );
  }
  lines.push('');

  // 4. Rep improvements at the same weight
  lines.push('4. REP CHANGES AT THE SAME WEIGHT (LATEST VS PRIOR BEST)');
  lines.push('-'.repeat(55));
  if (repChanges.length === 0) {
    lines.push('Not enough repeat-weight sessions yet to compare.');
  } else {
    for (const rc of repChanges) {
      const sign = rc.delta > 0 ? '+' : '';
      const status = rc.delta > 0 ? 'IMPROVED' : rc.delta < 0 ? 'DOWN' : 'PLATEAU';
      lines.push(
        `- ${rc.exercise} @ ${formatWeight(rc.weight, unit)}: ${rc.priorBestReps} -> ${rc.latestReps} reps (${sign}${rc.delta}, ${status}) [${rc.priorBestDate} -> ${rc.latestDate}]`,
      );
    }
  }
  lines.push('');

  // 5. Progression across last 8 sessions
  lines.push('5. PROGRESSION ACROSS LAST 8 SESSIONS');
  lines.push('-'.repeat(37));
  for (const ex of exercises) {
    const recent = ex.sessions.slice(-8);
    lines.push(`- ${ex.name} (last ${recent.length} session${recent.length === 1 ? '' : 's'} — ${summarizeTrend(recent, unit)}):`);
    for (const s of recent) {
      const topStr = s.topSet
        ? `${s.topSet.weight !== null && s.topSet.weight > 0 ? formatWeight(s.topSet.weight, unit) : 'BW'} × ${s.topSet.reps ?? '?'} `
        : '—';
      const volStr = s.volume > 0 ? ` | vol ${formatVolume(s.volume, unit)}` : '';
      lines.push(`    ${s.date}: top ${topStr.trim()} | ${s.setCount} sets${volStr} (${s.workoutName})`);
    }
  }

  return `${lines.join('\n')}\n`;
}

function getStrongCliSessionPath() {
  if (process.env.XDG_CONFIG_HOME) {
    return join(process.env.XDG_CONFIG_HOME, 'strong-cli', 'session.json');
  }
  if (platform() === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'strong-cli', 'session.json');
  }
  return join(homedir(), '.config', 'strong-cli', 'session.json');
}

function bridgeStrongMcpSessionIfNeeded() {
  const cliSessionPath = getStrongCliSessionPath();
  if (existsSync(cliSessionPath)) return;
  const mcpTokenPath = join(process.env.STRONG_DATA_DIR || join(homedir(), '.strong-mcp'), 'token.json');
  if (!existsSync(mcpTokenPath)) return;
  try {
    const token = JSON.parse(readFileSync(mcpTokenPath, 'utf8'));
    if (!token?.accessToken || !token?.refreshToken || !token?.userId) return;
    const dir = dirname(cliSessionPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    writeFileSync(
      cliSessionPath,
      JSON.stringify(
        {
          accessToken: token.accessToken,
          refreshToken: token.refreshToken,
          userId: token.userId,
          deviceId: token.deviceId,
          expiresAt: token.expiresAt,
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    chmodSync(cliSessionPath, 0o600);
  } catch {
    // ignore and let strong export report the auth error
  }
}

export function fetchStrongExport() {
  bridgeStrongMcpSessionIfNeeded();
  try {
    const stdout = execFileSync('strong', ['export', '--json'], {
      encoding: 'utf8',
      maxBuffer: 50 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  } catch (err) {
    const stderr = err?.stderr ? String(err.stderr).trim() : '';
    const msg = stderr || err?.message || String(err);
    throw new Error(
      `Failed to run \`strong export --json\`. Make sure you are logged in (\`strong auth login --use-config\` or \`strong-mcp login\`).\nDetails: ${msg}`,
    );
  }
}

function loadSavedConfig() {
  try {
    if (existsSync(CONFIG_PATH)) {
      return JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
    }
  } catch {
    // ignore corrupt config
  }
  return {};
}

function saveConfig(cfg) {
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  writeFileSync(CONFIG_PATH, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
}

function detectDropboxDir() {
  const candidates = [
    join(homedir(), 'Dropbox'),
    join(homedir(), 'Library', 'CloudStorage', 'Dropbox'),
  ];
  return candidates.find((p) => existsSync(p)) ?? null;
}

async function resolveOutputPath(cliOut) {
  if (cliOut) {
    const resolved = resolve(cliOut);
    return resolved.endsWith('.txt') ? resolved : join(resolved, OUTPUT_FILENAME);
  }
  if (process.env.STRONG_MUSE_OUT) {
    const resolved = resolve(process.env.STRONG_MUSE_OUT);
    return resolved.endsWith('.txt') ? resolved : join(resolved, OUTPUT_FILENAME);
  }

  const saved = loadSavedConfig();
  if (saved.outputPath) return saved.outputPath;

  const detectedDropbox = detectDropboxDir();
  const defaultDir = detectedDropbox ? join(detectedDropbox, 'Strong') : process.cwd();

  if (!process.stdin.isTTY) {
    return join(defaultDir, OUTPUT_FILENAME);
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(
      `Enter private Dropbox folder (or output path) [${defaultDir}]: `,
    );
    const chosen = answer.trim() || defaultDir;
    const resolved = resolve(chosen.replace(/^~(?=\/|$)/, homedir()));
    const outputPath = resolved.endsWith('.txt') ? resolved : join(resolved, OUTPUT_FILENAME);
    saveConfig({ outputPath });
    return outputPath;
  } finally {
    rl.close();
  }
}

function parseArgs(argv) {
  const args = { daily: false, once: false, input: null, out: null, unit: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--daily') args.daily = true;
    else if (a === '--once') args.once = true;
    else if (a === '--input' && argv[i + 1]) args.input = argv[++i];
    else if ((a === '--out' || a === '-o') && argv[i + 1]) args.out = argv[++i];
    else if (a === '--unit' && argv[i + 1]) args.unit = argv[++i];
    else if (a === '--help' || a === '-h') args.help = true;
  }
  return args;
}

function printHelp() {
  console.log(`Usage: node strong_muse.mjs [options]

Options:
  --once             Run once and exit (default)
  --daily            Run now, then refresh every 24 hours while running
  --out, -o <path>   Destination folder or .txt file path (default: saved config / Dropbox / cwd)
  --input <file>     Read an existing \`strong export --json\` file instead of calling \`strong\`
  --unit <kg|lb>     Override display unit (defaults to Strong account preference)
  -h, --help         Show help`);
}

async function runOnce(args, outputPath) {
  const exportData = args.input
    ? JSON.parse(readFileSync(resolve(args.input), 'utf8'))
    : fetchStrongExport();
  const analysis = analyzeWorkouts(exportData, { unit: args.unit });
  const report = renderReport(analysis);
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, report, 'utf8');
  console.log(
    `[${new Date().toISOString()}] Wrote ${outputPath} (${analysis.totalWorkouts} workouts, ${analysis.exercises.length} exercises)`,
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const outputPath = await resolveOutputPath(args.out);
  await runOnce(args, outputPath);

  if (args.daily) {
    console.log('Daily mode active: refreshing every 24 hours. Press Ctrl+C to stop.');
    const timer = setInterval(() => {
      runOnce(args, outputPath).catch((err) => {
        console.error(`[${new Date().toISOString()}] Sync failed: ${err.message}`);
      });
    }, DAY_MS);

    const stop = () => {
      clearInterval(timer);
      process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

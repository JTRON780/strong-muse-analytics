# strong-muse-analytics

Syncs workout history from Strong via `@crcatala/strong-cli` and generates `Strong-Progress.txt` analytics for Meta Muse (or any Dropbox-connected AI assistant).

## Metrics Calculated

1. **28-Day Training Volume Comparison** — current 28 days vs. previous 28 days (overall and per exercise)
2. **Personal Records by Exercise** — max weight, Epley estimated 1RM, best single-set volume, and max reps for bodyweight movements
3. **Heaviest Sets at 5+, 8+, and 12+ Reps**
4. **Rep Changes at the Same Weight** — latest session vs. prior best (`IMPROVED`, `PLATEAU`, `DOWN`)
5. **Progression Across Last 8 Sessions** — chronological top set, working set count, volume, and trend per exercise

## Usage

```bash
# Run once (writes Strong-Progress.txt to configured Dropbox folder or --out)
node strong_muse.mjs --once

# Run continuously, refreshing every 24 hours
node strong_muse.mjs --daily

# Specify destination or test against an existing `strong export --json` file
node strong_muse.mjs --once --out ~/Dropbox/Strong
node strong_muse.mjs --once --input strong-export.json --out ./out
```

## Tests

```bash
npm test
```

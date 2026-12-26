# Proxy micro-benchmarks

The proxy benchmarks live beside the source in `src/bench/` and are run by
Vitest's benchmark runner. They measure request-preparation hot paths without
starting a server or making network requests.

## Run

From the repository root:

```bash
pnpm --filter @keylease/proxy bench
```

To generate the repository-level trend report and compare results with the
checked-in baseline:

```bash
pnpm benchmark
```

The report is written to `benchmark-trend.md` and appended to the GitHub
Actions step summary when `GITHUB_STEP_SUMMARY` is set.

## Reading the output

Vitest reports throughput in operations per second (`ops/sec`). Higher
throughput generally means more operations completed in the same time. Compare
results on the same machine and Node.js version; CPU load, runtime version and
hardware can materially affect micro-benchmark numbers.

The trend report shows the current throughput and percentage change from the
checked-in baseline. A positive percentage means throughput increased; a
negative percentage means it decreased. Treat small changes as noise rather
than regressions. These benchmarks are informational and intentionally do not
enforce tight performance thresholds in CI.

## Updating the baseline

Only update the baseline intentionally, after reviewing the benchmark output
on a quiet, representative machine:

```bash
UPDATE_BENCHMARK_BASELINE=1 pnpm benchmark
```

Review `packages/proxy/benchmark-baseline.json` before committing it. Do not
replace the baseline with results collected while the machine is under heavy
load.

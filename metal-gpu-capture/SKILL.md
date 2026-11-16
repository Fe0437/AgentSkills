---
name: metal-gpu-capture
description: Capture headless Metal workloads through LLDB, query compiled compute pipeline limits and summarize collected Instruments GPU tables or Xcode counter exports. Use for GPU diagnosis without editing target code; these tools do not replace hardware counters or normal timing benchmarks.
---

# Headless Metal capture

Use the installed tools first. Check `xcrun --find gpucapture` and `xcrun --find gpudebug`.
A manual in an SDK does not establish that the executable exists. With those tools, use their installed
help to capture and analyze the workload. Do not install or update tools as an implicit profiling step.

When capture tools are absent, `scripts/capture.py` uses LLDB and MTLCaptureManager to save a GPU trace.
It supports work submitted to the system default Metal device only. The executable needs source-level
debug information, even in an optimized build. It never edits or recompiles the target.

The caller supplies a project-owned JSON file:

```json
{
  "executable": "build/owned/test_binary",
  "arguments": ["--capture-fixture"],
  "begin": {"file": "tests/workload.cpp", "marker": "unique line after device creation"},
  "end": {"file": "tests/workload.cpp", "marker": "unique line after GPU work finishes"}
}
```

Paths are relative to the working directory. Each marker must occur on exactly one source line.
Choose reachable boundaries on one thread. Begin after device creation; end before device destruction,
with submitted work completed. An optional nonnegative `begin.ignore_count` skips that
many breakpoint hits before starting the capture. Keep iteration counts in the project
configuration and check the captured workload whenever its loop changes. Optimized code may move breakpoints: verify the saved log and workload.

Run `python3 scripts/capture.py --config PROJECT_JSON --output NEW_CAPTURE.gputrace`.
It refuses existing output, validates both breakpoint stops and capture API results, and saves debugger
commands and output beside the archive. A captured benchmark's timing or exit 77 is not a normal
performance result. Check that the archive contains the intended resources and dispatches before use.

A `.gputrace` is not an Instruments `.trace`. System tracing with an empty counter table cannot prove
occupancy, bandwidth, cache traffic or barrier stalls. Report which counters were actually collected.
For detailed analysis use available command-line profiling or the Metal debugger; ask before controlling
the screen when project policy requires it. Keep project-specific targets, evidence and permissions in
the project, not this skill. Never infer an optimization win from capture timings.

## Pipeline limits and available public counters

Run `xcrun swift scripts/probe.swift LIBRARY.metallib FUNCTION`. It outputs compact JSON with the default
device's threadgroup memory limit, pipeline thread limit, SIMD width, static shared memory and public
counter sets. It creates a pipeline but dispatches no work. A limit is not achieved occupancy. A missing
public counter set does not prove that Xcode's profiler cannot collect the corresponding metric.

## Existing Instruments trace

Run `python3 scripts/summarize_trace.py --trace INPUT.trace --output-dir NEW_DIRECTORY`.
Use `--run N` for another recorded run. It exports the table of contents and available GPU interval and
counter tables, retaining XML evidence and printing a compact JSON summary. It refuses an existing output
directory. Counts describe recorded rows, not performance or causality. Use this before loading a large
trace into context; read only the evidence needed for the diagnosis.

## Xcode counter export

In the Metal debugger's Performance view, Counters → Share → Export Encoder Counters saves a CSV.
Run `python3 scripts/summarize_counters.py EXPORTED.csv` for a compact JSON summary. It handles Xcode's
unquoted decimal-comma percentages, checks row widths and retains only uniquely named selected columns.
Keep the original CSV: the export can contain other duplicate column names. Zero kernel invocations may
mean missing counter samples, not idle hardware. A small capture of one completed dispatch can avoid
partial counter collection in a larger replay. Record replay errors and verify the dispatch count.

#!/usr/bin/env python3
"""Compare Instruments traces of one process: how long the GPU worked for it, in how many bursts, and what the
GPU counters read while it did. The first trace is the base; the others also get their change from it."""
import argparse
import json
import pathlib
import statistics
import subprocess
import xml.etree.ElementTree as ET

SCHEMAS = ('metal-gpu-intervals', 'gpu-counter-info', 'gpu-counter-value')


def exported(trace, schema, run):
    """The table exported beside the trace, once: later comparisons reuse it."""
    directory = trace.with_name(trace.name + '.export')
    directory.mkdir(exist_ok=True)
    path = directory / f'run{run}-{schema}.xml'
    if not path.exists():
        query = f'/trace-toc/run[@number="{run}"]/data/table[@schema="{schema}"]'
        partial = path.with_suffix('.partial')
        # A run that stopped half way leaves a partial export, which xctrace would not overwrite.
        partial.unlink(missing_ok=True)
        subprocess.run(['xcrun', 'xctrace', 'export', '--input', str(trace), '--xpath', query,
                        '--output', str(partial)], check=True, capture_output=True, text=True, timeout=1800)
        partial.rename(path)
    return path


def rows(path):
    """Each row as {column: (formatted, raw)}, with xctrace's id/ref sharing resolved, in constant memory."""
    shared, columns, node = {}, [], None

    def value(element):
        if 'ref' in element.attrib:
            return shared[element.attrib['ref']]
        result = (element.attrib.get('fmt'), element.text)
        if 'id' in element.attrib:
            shared[element.attrib['id']] = result
        for child in element:
            value(child)
        return result

    for event, element in ET.iterparse(path, events=('start', 'end')):
        if event == 'start':
            if element.tag == 'node':
                node = element
            continue
        if element.tag == 'schema':
            columns = [column.findtext('mnemonic') for column in element.findall('col')]
        elif element.tag == 'row':
            yield dict(zip(columns, (value(child) for child in element), strict=True))
            element.clear()
            if node is not None:
                node.remove(element)


def union(intervals):
    """Overlapping (start, end) intervals joined, in order."""
    joined = []
    for start, end in sorted(intervals):
        if joined and start <= joined[-1][1]:
            joined[-1][1] = max(joined[-1][1], end)
        else:
            joined.append([start, end])
    return joined


def summarize(trace, run, process, gap_ns):
    intervals = []
    for row in rows(exported(trace, 'metal-gpu-intervals', run)):
        if process in (row.get('process', (None, None))[0] or ''):
            start = int(row['start'][1])
            intervals.append((start, start + int(row['duration'][1])))
    if not intervals:
        raise ValueError(f'{trace}: no GPU interval of a process named like {process!r}')
    busy = union(intervals)
    bursts = []
    for start, end in busy:
        if bursts and start - bursts[-1][1] <= gap_ns:
            bursts[-1][1] = end
        else:
            bursts.append([start, end])
    result = {
        'gpu_intervals': len(intervals),
        'gpu_busy_ns': sum(end - start for start, end in busy),
        'bursts': len(bursts),
        'burst_median_ns': statistics.median(end - start for start, end in bursts),
    }
    names = {int(row['counter-id'][1]): row['name'][0]
             for row in rows(exported(trace, 'gpu-counter-info', run))}
    if not names:
        result['counters'] = None
        return result
    samples = {}
    for row in rows(exported(trace, 'gpu-counter-value', run)):
        samples.setdefault(int(row['timestamp'][1]), {})[int(row['counter-id'][1])] = float(row['value'][1])
    inside, index = [], 0
    for time in sorted(samples):
        while index < len(busy) and busy[index][1] < time:
            index += 1
        if index < len(busy) and busy[index][0] <= time:
            inside.append(samples[time])
    result['counter_samples_while_busy'] = len(inside)
    result['counters'] = {}
    for counter, name in sorted(names.items()):
        values = [sample[counter] for sample in inside if counter in sample]
        if values and max(values) > 0:
            result['counters'][name] = {'mean': round(statistics.fmean(values), 2), 'max': round(max(values), 2)}
    return result


def change(base, other):
    """other's numbers relative to base's, in percent."""
    if isinstance(base, dict) and isinstance(other, dict):
        changes = {key: change(base[key], other[key]) for key in other if key in base}
        return {key: value for key, value in changes.items() if value is not None}
    if isinstance(base, (int, float)) and isinstance(other, (int, float)) and base:
        return round(100 * (other - base) / base, 1)
    return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--process', required=True, help='part of the process name whose GPU work is compared')
    parser.add_argument('--run', type=int, default=1)
    parser.add_argument('--burst-gap-us', type=float, default=40,
                        help='GPU work separated by at most this idle time is one burst')
    parser.add_argument('traces', nargs='+', type=pathlib.Path, help='LABEL=PATH or PATH; the first is the base')
    args = parser.parse_args()
    results = {}
    for item in args.traces:
        label, _, path = str(item).rpartition('=')
        path = pathlib.Path(path).resolve(strict=True)
        results[label or path.stem] = summarize(path, args.run, args.process, args.burst_gap_us * 1000)
    labels = list(results)
    output = {'traces': results,
              'change_percent': {label: change(results[labels[0]], results[label]) for label in labels[1:]},
              'note': ('Counters are averaged over the samples taken while the process had GPU work, so other '
                       'processes running then count too. Traced runs are slower than untraced ones.')}
    print(json.dumps(output, indent=1))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError, ET.ParseError, subprocess.SubprocessError) as error:
        detail = getattr(error, 'stderr', '') or str(error)
        raise SystemExit(f'compare traces: {detail}') from error

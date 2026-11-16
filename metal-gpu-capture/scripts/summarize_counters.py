#!/usr/bin/env python3
"""Summarize Xcode's exported encoder counters without treating missing samples as idle."""
import argparse
import csv
import io
import json
import pathlib
import re
import sys


COLUMNS = (
    'Encoder Index', 'Encoder Label', 'GPU Time', 'Kernel Invocations',
    'Kernel Occupancy', 'Kernel ALU Instructions', 'ALU Utilization',
    'Buffer Read Utilization', 'Buffer Write Utilization',
    'Bytes Read From Device Memory', 'Bytes Written To Device Memory',
)


def summarize(text):
    # Xcode can emit an unquoted decimal comma inside a percentage in comma-separated CSV.
    # Repair only that unambiguous numeric form. Reject all other mismatched row widths.
    repaired, replacements = re.subn(r'(?<=\d),(\d+%)', r'.\1', text)
    rows = list(csv.reader(io.StringIO(repaired)))
    if len(rows) < 2 or any(len(row) != len(rows[0]) for row in rows[1:]):
        raise ValueError('expected a header and equally sized encoder rows')
    header = rows[0]
    indices = {}
    for name in COLUMNS:
        if header.count(name) != 1:
            raise ValueError(f'expected exactly one {name!r} column')
        indices[name] = header.index(name)
    samples = [{name: row[index] for name, index in indices.items()} for row in rows[1:]]
    nonzero = [sample for sample in samples if float(sample['Kernel Invocations']) > 0]
    return {
        'encoder_rows': len(samples),
        'rows_with_kernel_invocations': len(nonzero),
        'repaired_decimal_percentages': replacements,
        'samples_with_kernel_invocations': nonzero,
        'notes': [
            'Zero invocation rows may have missing counters; they do not prove an idle GPU.',
            'GPU Time is replay data, not a normal timing benchmark.',
            'Values retain export units; utilization and occupancy are percentages.',
            'Only selected uniquely named columns are summarized; retain the original CSV.',
        ],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('csv', type=pathlib.Path)
    args = parser.parse_args()
    print(json.dumps(summarize(args.csv.read_text()), indent=2))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError) as error:
        print(f'counter summary: {error}', file=sys.stderr)
        sys.exit(1)

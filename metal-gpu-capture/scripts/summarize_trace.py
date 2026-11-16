#!/usr/bin/env python3
"""Export Instruments GPU tables and report actual row counts, without opening its UI."""
import argparse
import json
import pathlib
import subprocess
import xml.etree.ElementTree as ET


def export(trace, destination, selector):
    subprocess.run(['xcrun', 'xctrace', 'export', '--input', str(trace), *selector,
                    '--output', str(destination)], check=True, capture_output=True, text=True, timeout=60)
    return ET.parse(destination).getroot()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--trace', required=True, type=pathlib.Path)
    parser.add_argument('--output-dir', required=True, type=pathlib.Path)
    parser.add_argument('--run', type=int, default=1)
    args = parser.parse_args()
    trace = args.trace.resolve(strict=True)
    args.output_dir.mkdir(parents=True, exist_ok=False)
    toc = export(trace, args.output_dir / 'toc.xml', ['--toc'])
    run = toc.find(f'run[@number="{args.run}"]')
    if run is None:
        raise ValueError(f'trace has no run {args.run}')
    result = {'run': args.run, 'tables': {}}
    for schema in ('metal-gpu-counter-intervals', 'metal-gpu-intervals'):
        tables = run.findall(f'data/table[@schema="{schema}"]')
        if not tables:
            result['tables'][schema] = {'present': False, 'rows': 0}
            continue
        query = f'/trace-toc/run[@number="{args.run}"]/data/table[@schema="{schema}"]'
        rows = export(trace, args.output_dir / f'{schema}.xml', ['--xpath', query])
        result['tables'][schema] = {'present': True, 'rows': len(rows.findall('.//row'))}
    result['counter_configuration'] = [
        table.attrib for table in run.findall('data/table[@schema="gpu-counter-info"]')
    ]
    result['note'] = ('Interval counts cover the recorded trace, not necessarily only the target. '
                      'Empty counter tables do not establish a hardware limitation or a bottleneck.')
    summary = json.dumps(result, sort_keys=True)
    (args.output_dir / 'summary.json').write_text(summary + '\n')
    print(summary)


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, ET.ParseError, subprocess.SubprocessError) as error:
        detail = getattr(error, 'stderr', '') or str(error)
        raise SystemExit(f'trace summary: {detail}') from error

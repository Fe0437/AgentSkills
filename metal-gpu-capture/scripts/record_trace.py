#!/usr/bin/env python3
"""Record an Instruments trace of one command: Metal System Trace, or GPU counters with --counters."""
import argparse
import pathlib
import subprocess

COUNTER_INSTRUMENTS = ('Metal GPU Counters', 'Metal Application', 'GPU')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', required=True, type=pathlib.Path,
                        help='new .trace path; the command output goes beside it, with .stdout')
    parser.add_argument('--counters', action='store_true',
                        help='record GPU counters (occupancy, limiters, bandwidth) instead of the system trace')
    parser.add_argument('command', nargs=argparse.REMAINDER, help='-- EXECUTABLE ARGUMENTS...')
    args = parser.parse_args()
    command = args.command[1:] if args.command[:1] == ['--'] else args.command
    if not command:
        raise ValueError('give the command after --')
    stdout = args.output.with_suffix('.stdout')
    for path in (args.output, stdout):
        if path.exists():
            raise ValueError(f'{path} exists; choose a new name')
    if args.counters:
        recording = [option for name in COUNTER_INSTRUMENTS for option in ('--instrument', name)]
    else:
        recording = ['--template', 'Metal System Trace']
    subprocess.run(['xcrun', 'xctrace', 'record', *recording, '--output', str(args.output),
                    '--target-stdout', str(stdout), '--launch', '--', *command], check=True)
    print(f'{args.output}\n{stdout}')


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        raise SystemExit(f'record trace: {error}') from error

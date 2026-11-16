#!/usr/bin/env python3
"""Save a default-device Metal workload through LLDB; no target source changes."""
import argparse
import json
import pathlib
import plistlib
import shlex
import subprocess
import sys


def boundary(value):
    path = pathlib.Path(value['file']).resolve(strict=True)
    lines = path.read_text().splitlines()
    matches = [index for index, line in enumerate(lines, 1) if value['marker'] in line]
    if len(matches) != 1:
        raise ValueError(f"expected one marker in {path}, found {len(matches)}")
    return path, matches[0]


def expression(code):
    return f'expression -l objc++ -- {code}'


def check_stop(number, label):
    return ('script p = lldb.debugger.GetSelectedTarget().GetProcess(); '
            'assert p.GetState() == lldb.eStateStopped; '
            'assert p.GetSelectedThread().GetStopReason() == lldb.eStopReasonBreakpoint; '
            f'assert p.GetSelectedThread().GetStopReasonDataAtIndex(0) == {number}; '
            f'print("{label}")')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', required=True, type=pathlib.Path)
    parser.add_argument('--output', required=True, type=pathlib.Path)
    args = parser.parse_args()
    config = json.loads(args.config.read_text())
    binary = pathlib.Path(config['executable']).resolve(strict=True)
    arguments = config['arguments']
    if not isinstance(arguments, list) or not all(isinstance(item, str) for item in arguments):
        raise ValueError('arguments must be an array of strings')
    begin_file, begin_line = boundary(config['begin'])
    end_file, end_line = boundary(config['end'])
    ignore_count = config['begin'].get('ignore_count', 0)
    if type(ignore_count) is not int or ignore_count < 0:
        raise ValueError('begin.ignore_count must be a nonnegative integer')
    output = args.output.resolve()
    commands_path = output.with_suffix('.lldb')
    log_path = output.with_suffix('.log')
    if any(path.exists() for path in (output, commands_path, log_path)):
        raise ValueError('capture, commands or log output already exists; choose a new output')
    if output.suffix != '.gputrace':
        raise ValueError('output must end in .gputrace')
    output.parent.mkdir(parents=True, exist_ok=True)
    # Objective-C string literal; subprocess receives an argv array, never shell text.
    destination = '@' + json.dumps(str(output), ensure_ascii=False)
    commands = [
        'settings set target.env-vars MTL_CAPTURE_ENABLED=1',
        f'breakpoint set --file {shlex.quote(str(begin_file))} --line {begin_line}',
        f'breakpoint modify --ignore-count {ignore_count} 1',
        'run',
        check_stop(1, 'METAL_BEGIN_BOUNDARY'),
        expression('@import Metal;'),
        expression('id $captureDevice = MTLCreateSystemDefaultDevice()'),
        expression('MTLCaptureManager *$manager = [MTLCaptureManager sharedCaptureManager]'),
        expression('MTLCaptureDescriptor *$descriptor = [MTLCaptureDescriptor new]'),
        expression('(void)[$descriptor setCaptureObject:$captureDevice]'),
        expression('(void)[$descriptor setDestination:MTLCaptureDestinationGPUTraceDocument]'),
        expression(f'(void)[$descriptor setOutputURL:[NSURL fileURLWithPath:{destination}]]'),
        expression('NSError *$captureError = nil'),
        ('script options = lldb.SBExpressionOptions(); options.SetLanguage(lldb.eLanguageTypeObjC_plus_plus); '
         'v = lldb.debugger.GetSelectedTarget().GetProcess().GetSelectedThread().GetFrameAtIndex(0)'
         '.EvaluateExpression("(bool)[$manager startCaptureWithDescriptor:$descriptor error:&$captureError]", options); '
         'assert v.GetError().Success() and v.GetValueAsUnsigned() == 1; print("METAL_CAPTURE_STARTED")'),
        'breakpoint disable 1',
        f'breakpoint set --file {shlex.quote(str(end_file))} --line {end_line}',
        'continue',
        check_stop(2, 'METAL_END_BOUNDARY'),
        expression('(void)[$manager stopCapture]'),
        'breakpoint disable 2',
        'continue',
        'quit',
    ]
    commands_path.write_text('\n'.join(commands) + '\n')
    try:
        result = subprocess.run(['xcrun', 'lldb', '--batch', '--source', str(commands_path), '--',
                                 str(binary), *arguments], stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                text=True, timeout=180, check=False)
    except subprocess.TimeoutExpired as error:
        captured = error.stdout or b''
        log_path.write_text(captured.decode(errors='replace') if isinstance(captured, bytes) else captured)
        raise
    log_path.write_text(result.stdout)
    required = ['METAL_BEGIN_BOUNDARY', 'METAL_CAPTURE_STARTED', 'METAL_END_BOUNDARY']
    # Match printed markers, not the echoed debugger commands containing them.
    if result.returncode != 0 or any(marker not in result.stdout.splitlines() for marker in required):
        raise RuntimeError(f'debugger did not complete both capture boundaries; inspect {log_path}')
    metadata = plistlib.loads((output / 'metadata').read_bytes())
    frames = metadata.get('DYCaptureEngine.captured_frames_count', 0)
    if frames < 1 or not (output / 'capture').is_file() or not (output / 'index').is_file():
        raise RuntimeError(f'capture archive is incomplete; inspect {log_path}')
    print(f'capture={output}\nframes={frames}\nlog={log_path}')
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, RuntimeError, subprocess.TimeoutExpired) as error:
        print(f'metal capture: {error}', file=sys.stderr)
        sys.exit(1)

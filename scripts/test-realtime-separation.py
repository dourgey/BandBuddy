"""Hardware qualification. Explicitly select source and output endpoints."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'python/worker'))
from realtime_worker import Native, STEMS


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--native', required=True)
    parser.add_argument('--model-root', required=True)
    parser.add_argument('--source-name', required=True)
    parser.add_argument('--output-name', required=True)
    parser.add_argument('--profile', choices=['smooth', 'lowLatency', 'balanced', 'buffered'], default='smooth')
    parser.add_argument('--model', choices=['base', 'sprime-v2', 'demucs'], default='base')
    parser.add_argument('--device')
    parser.add_argument('--rate', type=int, choices=[44100, 48000], default=48000)
    parser.add_argument('--endurance-seconds', type=int, default=0)
    args = parser.parse_args()
    if args.profile == 'balanced' and args.model != 'sprime-v2':
        parser.error('--profile balanced requires --model sprime-v2')
    if not args.device:
        args.device = (('metal' if sys.platform == 'darwin' else 'vulkan') if args.model == 'sprime-v2'
                       else ('mps' if sys.platform == 'darwin' else 'cuda'))
    devices = Native(args.native).command('bb_devices')
    def find(name, direction):
        matches = [d for d in devices if name.lower() in d['name'].lower() and d[direction]]
        if len(matches) != 1:
            raise ValueError(f'Expected exactly one {direction} device matching {name}')
        return matches[0]['id']
    config = {
        'source': find(args.source_name, 'input'),
        'output': find(args.output_name, 'output'),
        'rate': args.rate,
        'profile': args.profile,
        'model': args.model,
        'channels': {name: dict(gain=0, pan=0, low=0, mid=0, high=0, mute=name == 'drums', solo=False)
                     for name in (STEMS + ('guitar', 'piano') if args.model == 'demucs' else STEMS)},
    }
    worker = [sys.executable, str(ROOT/'python/worker/realtime_worker.py'), '--native', str(Path(args.native).resolve())]
    env = {**os.environ, 'PYTHONIOENCODING': 'utf-8', 'PYTHONUTF8': '1', 'OMP_NUM_THREADS': '4', 'OPENBLAS_NUM_THREADS': '1'}
    generator = None
    if args.endurance_seconds:
        probe = {**config, 'source': 'probe', 'output': config['source'], 'probeOnly': True}
        generator = subprocess.Popen(worker + ['--probe', '--config', json.dumps(probe)], env=env, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL)
    child = subprocess.Popen(worker + ['--model-root', args.model_root, '--device', args.device, '--config', json.dumps(config)]
                             + ([] if args.endurance_seconds else ['--test']), env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=sys.stderr, text=True, encoding='utf8')
    timer = None
    requested_stop = threading.Event()
    result = None
    def stop():
        if child.poll() is None:
            requested_stop.set()
            child.stdin.write('{"op":"stop"}\n'); child.stdin.flush()
    last_metrics = None
    meter_reports = 0
    first_meter = last_meter = None
    started = None
    checkpoint = 0
    try:
        for line in child.stdout:
            event = json.loads(line)
            if event['type'] == 'heartbeat':
                continue
            if event['type'] == 'levels':
                last_meter = time.monotonic()
                if first_meter is None:
                    first_meter = last_meter
                meter_reports += 1
                continue
            if event['type'] == 'result':
                result = event['result']
            if event['type'] == 'metrics':
                last_metrics = event['metrics']
                if started and time.monotonic() - started >= checkpoint + 60:
                    checkpoint = int(time.monotonic() - started)
                    print(json.dumps({'runningSeconds': checkpoint, 'metrics': last_metrics}), flush=True)
            else:
                print(line, end='', flush=True)
            if args.endurance_seconds and event.get('phase') == 'running' and timer is None:
                started = time.monotonic()
                timer = threading.Timer(args.endurance_seconds, stop); timer.start()
        code = child.wait(timeout=10)
        meter_hz = (meter_reports - 1) / (last_meter - first_meter) if meter_reports > 1 and last_meter > first_meter else 0
        print(json.dumps({'exitCode': code, 'runningSeconds': time.monotonic()-started if started else 0,
                          'meterReports': meter_reports, 'meterHz': round(meter_hz, 2),
                          'lastMetrics': result if result is not None else last_metrics}), flush=True)
        if code:
            return code
        if args.endurance_seconds:
            return 0 if requested_stop.is_set() else 2
        return 0 if result and result['passed'] else 2
    finally:
        if timer: timer.cancel()
        if child.poll() is None: child.kill(); child.wait()
        if generator:
            generator.stdin.close()
            try:
                generator.wait(timeout=5)
            except subprocess.TimeoutExpired:
                if os.name == 'nt':
                    subprocess.run(['taskkill', '/PID', str(generator.pid), '/T', '/F'], capture_output=True)
                else:
                    generator.kill()
                generator.wait()


if __name__ == '__main__':
    sys.exit(main())

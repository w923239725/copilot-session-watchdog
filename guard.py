"""One local heartbeat observer shared by the configured Copilot sessions."""
import json
from pathlib import Path
import subprocess
import sys
import time


def notify(message):
    try:
        subprocess.run(["/usr/bin/notify-send", "-a", "Copilot Session Watchdog",
                        "会话监控异常", message], check=True, timeout=5)
    except (OSError, subprocess.SubprocessError) as error:
        print("Watchdog notification failed:", error, file=sys.stderr)


def inspect(directory, now, warned, send=notify):
    healthy = set()
    failed = {}
    for path in directory.glob("*.json"):
        if not path.stem.isdecimal():
            continue
        try:
            beat = json.loads(path.read_bytes())
            alive = Path("/proc", path.stem).exists()
            age = now - beat["at"]
            if alive and age < 180000:
                healthy.add(beat["id"])
            elif not alive and age < 90000:
                continue  # Allow a normal replacement to register before alerting.
            else:
                reason = "插件心跳中断" if alive else "会话或插件进程意外退出"
                failed[beat["id"]] = f'{beat["name"]}：{reason}，请检查运行状态。'
                if not alive:
                    path.unlink(missing_ok=True)
        except FileNotFoundError:
            continue
        except (ValueError, KeyError, TypeError, OSError) as error:
            print("Invalid heartbeat:", path.name, error, file=sys.stderr)
    warned.intersection_update(failed.keys() - healthy)
    for session_id in failed.keys() - healthy - warned:
        send(failed[session_id])
        warned.add(session_id)


if __name__ == "__main__":
    directory = Path(sys.argv[1])
    warned = set()
    while any(directory.glob("*.json")):
        inspect(directory, time.monotonic_ns() // 1000000, warned)
        time.sleep(30)

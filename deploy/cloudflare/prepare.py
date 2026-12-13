"""Build the practice site from this checkout, including its navigation payloads."""
import http.client
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time

base = Path(__file__).resolve().parent
root = base.parents[1]
routes = ["/", "/buy/SOL", "/buy/BTC", "/buy/TSLA", "/how", "/status", "/earn", "/positions"]
# Next.js reads dotenv files even when invoked with a clean environment.
# Explicitly clear public configuration to keep the preview in practice mode.
env = {
    "PATH": os.environ["PATH"], "HOME": os.environ["HOME"],
    "NEXT_TELEMETRY_DISABLED": "1", "CIRCLE_NODE_TOTAL": "2",
    **{"NEXT_PUBLIC_" + name: "" for name in (
        "PRIVY_APP_ID", "BUFFER_PROGRAM_ID", "BUFFER_MINT", "MAGICBLOCK_VALIDATOR",
        "CLUSTER", "L1_RPC_URL", "ER_RPC_URL", "BUFFERD_STATUS_URL", "ENABLE_FAUCET",
    )},
}
next_cli = root / "node_modules/.bin/next"
subprocess.run([next_cli, "build", "--webpack"], check=True, cwd=root, env=env)
subprocess.run(["bash", "scripts/check-bundle.sh"], check=True, cwd=root, env=env)


def capture(folder):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    server = subprocess.Popen(
        [next_cli, "start", "-H", "127.0.0.1", "-p", str(port)], cwd=root, env=env
    )
    try:
        for _ in range(120):
            if server.poll() is not None:
                raise RuntimeError("Next.js exited before capture")
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=1):
                    break
            except OSError:
                time.sleep(.25)
        else:
            raise TimeoutError("Next.js failed to start")
        for route in routes:
            for suffix, url, headers, mime in [
                ("html", route, {}, "text/html"),
                ("rsc", route + "?_rsc", {"RSC": "1"}, "text/x-component"),
            ]:
                connection = http.client.HTTPConnection("127.0.0.1", port, timeout=20)
                try:
                    connection.request("GET", url, headers=headers)
                    response = connection.getresponse()
                    data = response.read()
                    if (response.status != 200 or not response.getheader("Content-Type", "").startswith(mime)
                            or len(data) < 1500 or b"NEXT_HTTP_ERROR_FALLBACK" in data):
                        raise ValueError(f"Invalid {suffix} payload for {route}")
                    if suffix == "html" and b"Practice mode." not in data:
                        raise ValueError(f"Missing practice disclosure on {route}")
                    path = folder / ((route[1:] or "index") + "." + suffix)
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_bytes(data)
                finally:
                    connection.close()
    finally:
        server.terminate()
        try:
            server.wait(timeout=10)
        except subprocess.TimeoutExpired:
            server.kill()
            server.wait()


with tempfile.TemporaryDirectory(dir=base) as stage:
    public = Path(stage) / "public"
    capture(public)
    static = root / ".next/static"
    for asset in static.rglob("*"):
        if asset.is_symlink():
            raise ValueError(f"Symlink in static directory: {asset}")
        if not asset.is_file():
            continue
        if asset.suffix not in {".js", ".css", ".woff2"}:
            raise ValueError(f"Unexpected asset: {asset}")
        target = public / "_next/static" / asset.relative_to(static)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(asset, target)
    shutil.copyfile(root / "app/fonts/OFL.txt", public / "OFL.txt")
    destination = base / "public"
    if destination.exists():
        destination.rename(Path(stage) / "previous")
    public.rename(destination)
    print(f"Staged {len(routes)} practice pages in {destination}")

"""Build the devnet site from this checkout, including its navigation payloads."""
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
routes = ["/", "/buy/SOL", "/buy/BTC", "/how", "/status", "/earn", "/positions", "/docs"]


def settings(path):
    """The build's public settings: NAME=value lines, nothing but NEXT_PUBLIC_ names."""
    values = {}
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        name, found, value = line.partition("=")
        name = name.strip()
        if not found or not name.startswith("NEXT_PUBLIC_"):
            raise SystemExit(f"{path.name}: only NEXT_PUBLIC_ settings belong in the build, not {name!r}")
        values[name] = value.strip()
    return values


build = settings(base / "devnet.env")
for name in ("NEXT_PUBLIC_BUFFER_PROGRAM_ID", "NEXT_PUBLIC_BUFFER_MINT"):
    if not build.get(name):
        raise SystemExit(f"devnet.env: {name} is empty; the site cannot be built without it")
# Next.js reads dotenv files even when invoked with a clean environment. A
# name set here, even to nothing, is not overridden by one of them, and no
# secret of the caller's shell reaches the build.
env = {
    "PATH": os.environ["PATH"], "HOME": os.environ["HOME"],
    "NEXT_TELEMETRY_DISABLED": "1", "CIRCLE_NODE_TOTAL": "2",
    **build,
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
                    if suffix == "html" and b"Solana devnet" not in data:
                        raise ValueError(f"Missing the devnet notice on {route}")
                    if b"Practice mode" in data:
                        raise ValueError(f"Practice mode in the {suffix} of {route}")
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
    # The icon every page links, also answered at /favicon.ico (worker/index.ts).
    shutil.copyfile(root / "app/icon.svg", public / "icon.svg")
    destination = base / "public"
    if destination.exists():
        destination.rename(Path(stage) / "previous")
    public.rename(destination)
    print(f"Staged {len(routes)} devnet pages in {destination}")

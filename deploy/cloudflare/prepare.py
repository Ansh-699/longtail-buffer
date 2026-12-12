"""Rebuild one Worker public directory from a verified practice release."""
from hashlib import sha256
from pathlib import Path, PurePosixPath
from stat import S_ISLNK
from tempfile import TemporaryDirectory
from zipfile import ZipFile
import shutil
import sys

base = Path(__file__).resolve().parent
release = Path(sys.argv[1]) if len(sys.argv) > 1 else base.parents[2] / 'releases'
name = 'buffer-practice.zip'
prefix = 'buffer-practice/site/'
expected = {row.split()[1]: row.split()[0] for row in (release/'SHA256SUMS').read_text().splitlines()}[name]
if sha256((release / name).read_bytes()).hexdigest() != expected:
    sys.exit('Release checksum mismatch for ' + name)
with TemporaryDirectory(dir=base) as stage, ZipFile(release / name) as z:
    out = Path(stage) / 'public'
    count = 0
    for member in z.infolist():
        if not member.filename.startswith(prefix) or member.is_dir():
            continue
        path = PurePosixPath(member.filename[len(prefix):])
        if (path.is_absolute() or '..' in path.parts or '\\' in str(path) or S_ISLNK(member.external_attr >> 16)
            or path.suffix not in ('.html', '.js', '.css', '.rsc')):
            sys.exit('Unexpected asset ' + str(path))
        file = out / path
        file.parent.mkdir(parents=True, exist_ok=True)
        with file.open('xb') as f: f.write(z.read(member))
        count += 1
    if not (out/'index.html').is_file(): sys.exit('Missing entry page')
    if (base/'public').exists():
        shutil.rmtree(base/'public')
    out.rename(base/'public')
    print(f'Buffer: {count} assets staged from {name} ({expected})')

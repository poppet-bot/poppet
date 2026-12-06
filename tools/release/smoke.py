import hashlib
import json
import re
import shutil
import socket
import subprocess
import sys
import tarfile
import tempfile
import time
from pathlib import Path
from urllib.error import URLError
from urllib.request import urlopen


def wait_for_page(worker, origin):
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline and worker.poll() is None:
        try:
            with urlopen(f"{origin}/chat/release-smoke", timeout=1) as response:
                return response.read().decode()
        except URLError:
            time.sleep(0.1)
    raise RuntimeError("The packaged worker did not serve web chat")


with tempfile.TemporaryDirectory(prefix="poppet-smoke-", dir="/tmp") as temporary:
    root = Path(temporary)
    with tarfile.open(sys.argv[1], "r:gz") as archive:
        executable = archive.getmember("poppet")
        assert executable.isfile() and executable.mode & 0o100
        assert archive.getmember("LICENSE").isfile()
        with archive.extractfile(executable) as source, (root / "poppet").open("wb") as target:
            shutil.copyfileobj(source, target)
    (root / "poppet").chmod(0o700)

    data = root / "data"
    data.mkdir(mode=0o700)
    home = root / "home"
    home.mkdir(mode=0o700)
    environment = {"HOME": str(home), "PATH": "/usr/bin:/bin", "POPPET_DATA_DIR": str(data)}
    subprocess.run(["./poppet", "--help"], cwd=root, env=environment, check=True, timeout=10)
    subprocess.run(["./poppet", "store", "status"], cwd=root, env=environment, check=True, timeout=10)
    assert (data / "store" / "poppet.sqlite").is_file()

    with socket.socket() as reservation:
        reservation.bind(("127.0.0.1", 0))
        port = reservation.getsockname()[1]
    origin = f"http://127.0.0.1:{port}"
    web = data / "web.json"
    web.write_text(json.dumps({
        "hostname": "127.0.0.1",
        "port": port,
        "origin": origin,
        "accessKeyHash": hashlib.sha256(b"release-smoke").hexdigest(),
    }))
    web.chmod(0o600)

    worker = subprocess.Popen(["./poppet", "worker", "run"], cwd=root, env=environment)
    try:
        page = wait_for_page(worker, origin)
        paths = re.findall(r'(?:src|href)="(/[^" <>]+\.(?:js|css))"', page)
        assert {Path(path).suffix for path in paths} == {".js", ".css"}
        for path in paths:
            with urlopen(origin + path, timeout=2) as response:
                mime = "javascript" if path.endswith(".js") else "css"
                assert mime in response.headers.get_content_type()
                assert response.read()
    finally:
        if worker.poll() is None:
            worker.terminate()
        try:
            worker.wait(timeout=10)
        except subprocess.TimeoutExpired:
            worker.kill()
            worker.wait()

print("Packaged CLI, store, and web chat passed.")

import json
import os
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path


ACTION = Path(__file__).resolve().with_name("deploy.sh")
SHA = "0123456789abcdef" * 2 + "76543210"
BUNDLE = '{ "name": "Fußball" }\r\n\n'.encode()
MAPS = {"index.js": {"sourcesContent": ["export const name = 'Fußball';\n"]}}


class Instance(BaseHTTPRequestHandler):
    def handle_request(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        self.server.calls.append((self.command, self.path, self.headers, body))
        self.send_response(self.server.status[self.command])
        self.end_headers()
        self.wfile.write(self.server.state if self.command == "GET" else self.server.result)

    do_GET = do_POST = handle_request


class Action(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.server = self.enterContext(HTTPServer(("127.0.0.1", 0), Instance))
        self.server.calls = []
        self.server.state = b'{"generation":null}'
        self.server.result = b'{"status":"active","generation":"next"}'
        self.server.status = {"GET": 200, "POST": 200}
        threading.Thread(target=self.server.serve_forever, args=(0.02,), daemon=True).start()
        self.addCleanup(self.server.shutdown)
        self.active = dict(DEPLOY="true", DEPLOY_TOKEN="instance-test",
                           INSTANCE=f"http://127.0.0.1:{self.server.server_port}/")
        self.passive = dict(RELEASE="true", GH_TOKEN="github-test")
        (self.root / "index.ts").touch()
        (self.root / "fixture").write_bytes(BUNDLE)
        (self.root / "maps").write_text(json.dumps(MAPS))
        self.install("node_modules/.bin/scwrap", '''
[[ $1 == build && $2 == --out && -f index.ts ]]
[[ -z ${GH_TOKEN:-} && -z ${DEPLOY_TOKEN:-} ]]
echo build >> builds
cp fixture "$3"
if [[ $# != 3 ]]; then
  [[ $# == 5 && $4 == --source-map-out ]]
  cp maps "$5"
  touch built-maps
fi
''')
        self.install("gh", '''
echo "$2" >> github
[[ $GH_REPO == team/sport && $GH_TOKEN == github-test && -z ${DEPLOY_TOKEN:-} ]]
[[ $1 == release && $3 == scwrap-$GITHUB_SHA ]]
case $2 in
  create)
    [[ ${4##*/} == bundle.scwrap && $5 == --target && $6 == "$GITHUB_SHA" ]]
    [[ $# == 9 && $7 == --latest=false && $8 == --notes && $9 == "$3" ]]
    [[ ! -f published ]]
    cp "$4" published ;;
  view) echo false ;;
  download) [[ $4 == --pattern && $5 == bundle.scwrap && $6 == --output ]]; cp published "$7" ;;
  *) exit 1 ;;
esac
''')

    def install(self, name, script):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("#!/bin/bash\nset -eu\n" + script)
        path.chmod(0o755)

    def invoke(self, success=True, **inputs):
        env = dict(PATH=f"{self.root}:{os.environ['PATH']}", GITHUB_SHA=SHA,
                   GITHUB_REPOSITORY="team/sport", RELEASE="false", DEPLOY="false",
                   UPLOAD_SOURCE="false")
        result = subprocess.run(["bash", ACTION], cwd=self.root, env=env | inputs,
                                capture_output=True, timeout=10)
        self.assertEqual(result.returncode == 0, success, result.stderr)
        for token in (b"instance-test", b"github-test"):
            self.assertNotIn(token, result.stdout + result.stderr)

    def check_deploy(self, generation, upload_source=False):
        get, post = self.server.calls
        self.assertEqual((get[0], get[3]), ("GET", b""))
        self.assertEqual(post[0], "POST")
        self.assertEqual((self.root / "built-maps").exists(), upload_source)
        if upload_source:
            self.assertEqual(json.loads(post[3]), {"package": json.loads(BUNDLE), "sourceMaps": MAPS})
        else:
            self.assertEqual(post[3], BUNDLE)
        for _, path, headers, _ in self.server.calls:
            self.assertEqual(path, "/installations/deploy")
            self.assertEqual(headers["Authorization"], "Bearer instance-test")
            self.assertEqual(headers["X-Scwrap-Repository"], "team/sport")
        self.assertEqual(post[2]["Content-Type"], "application/json")
        self.assertEqual(post[2]["X-Scwrap-Commit"], SHA)
        self.assertEqual(post[2]["X-Scwrap-Generation"], generation)

    def test_release_only(self):
        self.invoke(**self.passive)
        self.assertEqual((self.root / "published").read_bytes(), BUNDLE)
        self.assertEqual(self.server.calls, [])

    def test_deploy_only(self):
        self.invoke(**self.active)
        self.check_deploy("null")
        self.assertFalse((self.root / "github").exists())

    def test_shared_build(self):
        self.server.state = b'{"generation":"rev-007"}'
        self.invoke(**self.active, **self.passive)
        self.check_deploy("rev-007")
        self.assertEqual((self.root / "published").read_bytes(), BUNDLE)
        self.assertEqual((self.root / "builds").read_text(), "build\n")

    def test_source_goes_only_to_instance(self):
        self.invoke(**self.active, **self.passive, UPLOAD_SOURCE="true")
        self.check_deploy("null", upload_source=True)
        self.assertEqual((self.root / "published").read_bytes(), BUNDLE)
        self.assertEqual((self.root / "github").read_text(), "create\n")
        self.assertEqual((self.root / "builds").read_text(), "build\n")

    def test_source_without_release(self):
        self.invoke(**self.active, UPLOAD_SOURCE="true")
        self.check_deploy("null", upload_source=True)
        self.assertFalse((self.root / "github").exists())

    def test_conflict_is_not_retried(self):
        self.server.status["POST"] = 409
        self.invoke(False, **self.active)
        self.check_deploy("null")

    def test_only_active_confirms_deployment(self):
        for result in (b'{"status":"pending"}', b'{}', b'', b'not JSON',
                       b'{"status":"pending"}\n{"status":"active"}'):
            with self.subTest(result=result):
                self.server.calls.clear()
                self.server.result = result
                self.invoke(False, **self.active)
                self.check_deploy("null")

    def test_https_required_before_request_except_loopback(self):
        self.install("curl", "touch requested; exit 1")
        for url in ("http://example.org", "http://127.0.0.1.example.org", "http://localhost@example.org"):
            self.invoke(False, **(self.active | {"INSTANCE": url}))
            self.assertFalse((self.root / "requested").exists())
        self.invoke(False, **(self.active | {"INSTANCE": "https://example.org"}))
        self.assertTrue((self.root / "requested").exists())

    def test_invalid_state_stops_before_post(self):
        for status, state in [(403, self.server.state), (200, b'{}'), (200, b'{"generation":1}')]:
            self.server.status["GET"] = status
            self.server.state = state
            self.invoke(False, **self.active)
        self.assertEqual([call[0] for call in self.server.calls], ["GET"] * 3)

    def test_retry_requires_identical_asset(self):
        self.invoke(**self.passive)
        self.invoke(**self.passive)
        (self.root / "fixture").write_bytes(b"{}")
        self.invoke(False, **self.passive, **self.active)
        self.assertEqual((self.root / "published").read_bytes(), BUNDLE)
        self.assertEqual([call[0] for call in self.server.calls], ["GET"])

    def test_invalid_inputs_stop_before_build(self):
        self.invoke(False)
        self.invoke(False, DEPLOY="true")
        self.invoke(False, GITHUB_SHA="abc", **self.passive)
        self.invoke(False, **self.passive, UPLOAD_SOURCE="true")
        self.invoke(False, **self.active, UPLOAD_SOURCE="yes")
        self.assertEqual(self.server.calls, [])
        self.assertFalse((self.root / "builds").exists())


if __name__ == "__main__":
    unittest.main()

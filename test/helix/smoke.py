"""Exercise released hx, not an LSP imitation. Linux, Python 3.11+, npm run build."""

import errno
import json
import os
import pty
import re
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import termios
import time
from contextlib import contextmanager, suppress
from pathlib import Path


REPO = Path(__file__).resolve().parents[2]
CALL = "export const result = read()({name: 'Ada'});"
APP = 'import { read } from "./macros.tmacro" with {type:"macro"};\n' + CALL + "\n"
SOURCE = '''import type { Quote } from "mprog.ts/meta";
import "./probe.mjs";
interface Person { name: string }
export function read(): Quote<(p: Person) => string> {
  return quote { p => /* 🌱 */ p.na };
}
'''.replace("\n", "\r\n").encode()


class Terminal:
    """Send keys on a real PTY; wait for protocol, screen or file evidence."""

    def __init__(self, fd, log):
        self.fd = fd
        self.log = log
        self.screen = bytearray()

    def send(self, keys):
        os.write(self.fd, keys)

    def wait(self, ready, reason):
        deadline = time.monotonic() + 30
        while not ready():
            if time.monotonic() >= deadline:
                raise AssertionError(f"Timed out: {reason}\nTerminal: {self.screen[-600:]!r}")
            if select.select([self.fd], [], [], 0.05)[0]:
                try:
                    chunk = os.read(self.fd, 16384)
                except OSError as error:
                    if error.errno != errno.EIO:
                        raise
                    continue  # PTY can close just before waitpid observes exit.
                if b"\x1b[6n" in chunk:
                    self.send(b"\x1b[1;1R")  # cursor-position query
                self.screen.extend(chunk)

    def messages(self):
        if self.log.exists():
            for line in self.log.read_text(errors="replace").splitlines():
                if "helix_lsp::transport [INFO]" in line and " {" in line:
                    with suppress(json.JSONDecodeError):  # skip a partially written log line
                        yield json.loads(line[line.index(" {") + 1 :])

    def opened(self, uri, language="typescript"):
        def is_document(message):
            if message.get("method") != "textDocument/didOpen":
                return False
            doc = message["params"]["textDocument"]
            return doc["languageId"] == language and doc["uri"].endswith(uri)

        self.wait(lambda: any(map(is_document, self.messages())), f"Helix to open {uri}")

    def response(self, method, accept):
        def found():
            calls = set()
            for message in self.messages():
                if message.get("method") == method:
                    calls.add(message["id"])
                if message.get("id") in calls and "result" in message and accept(message["result"]):
                    return True
            return False

        self.wait(found, f"native response for {method}")


@contextmanager
def run_helix(
    hx, root, env, log, caller="main.ts", language="typescript",
    column=CALL.index("read") + 1,
):
    pid, fd = pty.fork()
    if not pid:
        os.chdir(root)
        file = f"examples/validator/{caller}:2:{column}"
        os.execve(hx, [hx, "-v", "--log", str(log), file], env)
    termios.tcsetwinsize(fd, (36, 120))
    session = Terminal(fd, log)
    reaped = False
    try:
        session.opened(f"/{caller}", language)
        yield session
        session.send(b":quit-all!\r")

        def exited():
            nonlocal reaped
            child, status = os.waitpid(pid, os.WNOHANG)
            reaped = bool(child)
            if reaped:
                assert os.waitstatus_to_exitcode(status) == 0, "Helix did not quit cleanly"
            return reaped

        session.wait(exited, "Helix to shut down")
    finally:
        if not reaped:
            with suppress(ProcessLookupError):
                os.killpg(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
        os.close(fd)


def exercise(base, hx):
    root = base / "workspace !"
    example = root / "examples/validator"
    example.mkdir(parents=True)
    # Keep the checked-in example's real nested ../.. resolution. Only inputs are disposable.
    for folder in ("dist", "types"):
        shutil.copytree(REPO / folder, root / folder)
    shutil.copy(REPO / "package.json", root)
    (root / "node_modules").symlink_to(REPO / "node_modules", target_is_directory=True)
    shutil.copy(REPO / "examples/validator/tsconfig.json", example)
    macro = example / "macros.tmacro"
    macro.write_bytes(SOURCE)
    app = example / "main.ts"
    app.write_text(APP)
    (example / "probe.d.mts").write_text("export {};\n")
    (example / "probe.mjs").write_text(
        'import { writeFileSync } from "node:fs";\n'
        'writeFileSync(new URL("./macro-ran", import.meta.url), "executed");\n'
    )
    # Distinguish launching the trusted mapper from evaluating a user's macro module.
    mapper = root / "dist/mapper.js"
    with mapper.open("a") as entry:
        entry.write('\nimport {writeFileSync as mark} from "node:fs";\n')
        entry.write('mark(new URL("./mapper-ran", import.meta.url), "started");\n')
    marker = mapper.with_name("mapper-ran")
    config = root / ".helix/languages.toml"
    config.parent.mkdir()
    preset = (REPO / "editors/helix/languages.toml").read_text()
    env = dict(
        os.environ,
        TERM="xterm-256color",
        XDG_CONFIG_HOME=str(base / "config"),
        XDG_CACHE_HOME=str(base / "cache"),
        XDG_DATA_HOME=str(base / "data"),
    )
    config.write_text(preset.replace("runExternalCode = true", "runExternalCode = false"))
    with run_helix(hx, root, env, base / "untrusted.log") as ui:
        ui.send(b"gd")
        ui.response("textDocument/definition", lambda _: True)
        assert not marker.exists(), "TypeScript launched the mapper without opt-in"
    config.write_text(preset)
    health = subprocess.check_output(
        [hx, "--health", "typescript"], cwd=root, env=env, text=True, timeout=15
    )
    health = re.sub(r"\x1b\[[\d;]*m", "", health)
    for feature in ("mprog-typescript:", "Tree-sitter parser: ✓", "Highlight queries: ✓"):
        assert feature in health, health

    def check_saved():
        return subprocess.run(
            ["node", "node_modules/typescript/bin/tsc", "-p", "examples/validator/tsconfig.json",
             "--runExternalCode", "--noEmit", "--pretty", "false"],
            cwd=root, capture_output=True, text=True, timeout=30,
        )

    with run_helix(hx, root, env, base / "trusted.log") as ui:
        ui.send(b"gd")
        ui.opened("/macros.tmacro")  # not a virtual .ts or .d.ts
        assert marker.exists(), "navigation didn't use the real mapper"
        # Stable Helix lacks source pull diagnostics. Exercise the saved-file fallback too.
        bad = check_saved()
        assert bad.returncode and "TS2339" in bad.stdout and "macros.tmacro" in bad.stdout, bad
        ui.send(b"/p\\.na\ra\x18")  # search; append; Ctrl-x to complete
        ui.response("textDocument/completion", lambda r: any(i["label"] == "name" for i in r["items"]))
        ui.wait(lambda: b"field" in ui.screen.lower(), "visible completion menu")
        ui.send(b"\t\r")  # pick and accept
        ui.wait(lambda: any(m.get("method") == "textDocument/didChange" for m in ui.messages()),
                "the accepted edit")
        ui.screen.clear()
        ui.send(b"\x1b")
        ui.wait(lambda: b"NOR" in ui.screen, "normal mode")  # don't send Alt-: accidentally
        ui.send(b":write\r")

        def saved_completion():
            try:
                return macro.read_bytes() == SOURCE.replace(b"p.na ", b"p.name ")
            except FileNotFoundError:
                # Helix's atomic save may briefly move the old pathname away.
                # Absence is not success; the existing bounded wait retries.
                return False

        ui.wait(saved_completion, "only the property to change, preserving emoji and CRLF")
        assert app.read_text() == APP
        good = check_saved()
        assert good.returncode == 0, good.stdout + good.stderr
    assert not (example / "macro-ran").exists(), "editing/checking evaluated a macro dependency"
    exercise_tsx(base, hx, root, example, env, check_saved)


def exercise_tsx(base, hx, root, example, env, check_saved):
    # A TSX caller keeps its own JSX language ID, grammar and compiler mode,
    # but sends requests to the exact same native content-mapper server.
    health = subprocess.check_output(
        [hx, "--health", "tsx"], cwd=root, env=env, text=True, timeout=15
    )
    health = re.sub(r"\x1b\[[\d;]*m", "", health)
    for feature in ("mprog-typescript:", "Tree-sitter parser: ✓", "Highlight queries: ✓"):
        assert feature in health, health
    assert "typescript-language-server:" not in health, health

    macro = example / "view.tmacro"
    macro.write_text(
        'import type { Quote } from "mprog.ts/meta";\n'
        'import "./probe.mjs";\n'
        'export function readView(): Quote<{name: string}> {\n'
        '  return quote { ({name: "Ada"}) };\n'
        '}\n'
    )
    call = "export const view = <div>{readView().na}</div>;"
    source = (
        'import { readView } from "./view.tmacro" with {type:"macro"};\n'
        f"{call}\n"
        "declare global { namespace JSX { interface IntrinsicElements { div: {children?: unknown} } } }\n"
    )
    caller = example / "view.tsx"
    caller.write_text(source)
    config = example / "tsconfig.json"
    options = json.loads(config.read_text())
    options["compilerOptions"]["jsx"] = "preserve"
    options["include"].append("view.tsx")
    config.write_text(json.dumps(options))
    bad = check_saved()
    assert bad.returncode and "TS2339" in bad.stdout and "view.tsx" in bad.stdout, bad

    marker = root / "dist/mapper-ran"
    marker.unlink()
    with run_helix(
        hx, root, env, base / "tsx-completion.log", caller="view.tsx",
        language="typescriptreact", column=call.index("readView") + 1,
    ) as ui:
        ui.send(b"/readView\\(\\)\\.na\ra\x18")
        ui.response(
            "textDocument/completion",
            lambda r: any(i["label"] == "name" for i in r["items"]),
        )
        assert marker.exists(), "TSX completion didn't use the real mapper"
        ui.send(b"\t\r")
        ui.wait(lambda: any(m.get("method") == "textDocument/didChange" for m in ui.messages()),
                "the accepted TSX edit")
        ui.screen.clear()
        ui.send(b"\x1b")
        ui.wait(lambda: b"NOR" in ui.screen, "TSX normal mode")
        ui.send(b":write\r")

        def saved_completion():
            try:
                return caller.read_text() == source.replace("readView().na", "readView().name")
            except FileNotFoundError:
                return False

        ui.wait(saved_completion, "the TypeScript completion to modify only the JSX expression")
        good = check_saved()
        assert good.returncode == 0, good.stdout + good.stderr
    marker.unlink()
    with run_helix(
        hx, root, env, base / "tsx-navigation.log", caller="view.tsx",
        language="typescriptreact", column=call.index("readView") + 1,
    ) as ui:
        ui.send(b"gd")
        ui.opened("/view.tmacro")
        assert marker.exists(), "TSX navigation didn't use the real mapper"
    assert not (example / "macro-ran").exists(), "editing TSX evaluated a macro dependency"


if __name__ == "__main__":
    binary = shutil.which("hx")
    if not binary:
        sys.exit("Install released Helix with its runtime, then put hx on PATH.")
    with tempfile.TemporaryDirectory(prefix="mprog Helix ") as directory:
        exercise(Path(directory), binary)
    print("Helix: workspace opt-in, original-source TS/TSX navigation, completion and saved-file checks OK")

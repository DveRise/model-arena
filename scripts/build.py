"""Assemble the standalone browser game from source and the bundled worker."""
import json
from pathlib import Path
import re

from build_engine import build_physics

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "dist"
SRC = ROOT / "src"


def read(path):
    return path.read_text(encoding="utf-8")


def escape_script(source):
    return re.sub(r"</script", lambda m: "<\\/" + m[0][2:], source, flags=re.I)


def build():
    demos = [
        {"name": name, "style": style, "photo": "",
         "code": read(ROOT / "examples" / f"{name}.js")}
        for name, style in [
            ("赤隼", "进攻型"), ("青禾", "稳健型"),
            ("紫电", "综合型"), ("流金", "追踪型"),
        ]
    ]
    code = "\n".join([
        build_physics(),
        "const DEMO=" + json.dumps(demos, ensure_ascii=False) + ";",
        *(read(SRC / name) for name in ["match.js", "ui.js", "render.js"]),
    ])
    html = (read(SRC / "shell.html")
            .replace("@@WORKER@@", escape_script(read(DIST / "worker.js")))
            .replace("@@CODE@@", escape_script(code)))
    license_paths = [
        "vendor/MultiOgarII/LICENSE.txt",
        "node_modules/@jitl/quickjs-singlefile-cjs-release-sync/LICENSE",
        "node_modules/quickjs-emscripten-core/LICENSE",
    ]
    licenses = "\n".join(read(ROOT / path) for path in license_paths)
    notice = "MultiOgarII: modified offline tournament edition.\n"
    html = html.replace("</head>",
        '<script type="text/plain" id="licenses">' + notice +
        escape_script(licenses) + "</script></head>")
    (DIST / "球场-模型策略竞技场.html").write_text(html, encoding="utf-8")


if __name__ == "__main__":
    build()

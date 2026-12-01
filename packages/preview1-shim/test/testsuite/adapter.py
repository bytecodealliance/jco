"""Adapter for WebAssembly/wasi-testsuite's Preview 1 command suites."""
import json
import os
from pathlib import Path


def get_name():
    return "preview1-shim-node" if os.getenv("PREVIEW1_HOST") == "node" else "preview1-shim"


def get_version():
    package = Path(__file__).resolve().parents[2] / "package.json"
    return json.loads(package.read_text())["version"]


def get_wasi_versions():
    return ["wasm32-wasip1"]


def get_wasi_worlds():
    return ["wasi:cli/command"]


def compute_argv(test_path, args_env_root, proposals, wasi_world, wasi_version):
    args, env, root = args_env_root
    options = {"args": [Path(test_path).name, *args], "env": env, "root": str(root) if root else None}
    return ["node", str(Path(__file__).with_name("run.mjs")), test_path, json.dumps(options)]

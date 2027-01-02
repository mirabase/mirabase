"""Six steps, each in a process of its own: research, plan, review, then new research makes the plan outdated.

    uv run run.py

Without settings it uses the stub model and a stand-in for Mirabase, both on this machine (needs Node 20). With
MIRABASE_API_URL and MIRABASE_API_KEY it uses your engine and, unless MIRABASE_SPACE names one, a Space of its own that it
deletes at the end; with OPENAI_BASE_URL, OPENAI_API_KEY and OPENAI_MODEL, your model. LANGGRAPH_PYTHON and AGENTS_PYTHON
name two Python environments, when the frameworks do not share one.
"""

import os
import socket
import subprocess
import sys
from contextlib import contextmanager
from pathlib import Path

from mirabase import Mirabase, MirabaseError

import handoff

HERE = Path(__file__).parent
STUB_MODEL = Path(os.environ.get("STUB_MODEL", HERE / "../stub-model/server.mjs"))
QUESTION = "Which payment provider supports idempotency keys?"
TASK = "Add safe retries to the payment client with the provider that supports idempotency keys"


@contextmanager
def services():
    """Starts what the environment does not name and yields the environment for the agents."""
    env, started = dict(os.environ), []

    def start(script, **extra):
        process = subprocess.Popen(["node", str(script)], stdout=subprocess.PIPE, text=True, env={**env, **extra})
        started.append(process)
        line = process.stdout.readline()
        if not line:
            raise RuntimeError(f"{script} did not start")
        return next(word for word in line.split() if word.startswith("http"))

    try:
        if not (env.get("MIRABASE_API_URL") and env.get("MIRABASE_API_KEY")):
            env["MIRABASE_API_URL"] = start(HERE / "../stub-mirabase/server.mjs")
            env["MIRABASE_API_KEY"] = "mb_live_stub"
            env["MIRABASE_SPACE"] = "ext:stub"
        if not env.get("OPENAI_BASE_URL"):
            env["OPENAI_BASE_URL"] = start(STUB_MODEL, STUB_MODEL_PORT=str(free_port()))
            env["OPENAI_API_KEY"], env["OPENAI_MODEL"] = "stub", "stub"
        if env.get("MIRABASE_SPACE"):
            yield env
        else:
            with new_space(env) as env["MIRABASE_SPACE"]:
                yield env
    finally:
        for process in started:
            process.terminate()
            process.communicate()


@contextmanager
def new_space(env):
    """Creates a Space and deletes that one at the end, by the id that Mirabase gave it."""
    mb = Mirabase(base_url=env["MIRABASE_API_URL"], api_key=env["MIRABASE_API_KEY"])
    space = mb.spaces.create({"name": "framework-handoff-demo"})["id"]
    try:
        yield space
    finally:
        try:
            mb.spaces.delete(space)
            print(f"\nDeleted the Space of this demo, {space}. Set MIRABASE_SPACE to use one that stays.")
        except MirabaseError as error:
            print(f"\nThe Space of this demo, {space}, is still there: {error}")


def free_port():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def agent(env, name, *args):
    python = env.get("AGENTS_PYTHON" if name == "engineer" else "LANGGRAPH_PYTHON", sys.executable)
    done = subprocess.run(
        [python, str(HERE / f"{name}.py"), *args], env=env, capture_output=True, text=True, timeout=120, check=False
    )
    if done.returncode != 0:
        raise RuntimeError(f"{name} failed\n{done.stderr[-3000:]}")
    print(f"\n{name}\n  " + done.stdout.strip().replace("\n", "\n  "), flush=True)
    return done.stdout


def write_source(mb, path, text):
    """Create a source or replace only the version the demo read."""
    there = handoff.read(mb, path)
    guard = {"if_match": there.version} if there else {"create_only": True}
    mb.files.write(path, text, wait_seconds=10, **guard)


def main(env):
    mb = Mirabase(base_url=env["MIRABASE_API_URL"], api_key=env["MIRABASE_API_KEY"], space=env["MIRABASE_SPACE"])
    print(f"Mirabase: {env['MIRABASE_API_URL']}, Space {env['MIRABASE_SPACE']}")
    write_source(mb, "/sources/lumen.md", "Lumen is a payment provider. Lumen supports idempotency keys.\n")
    write_source(
        mb,
        "/sources/orbit.md",
        "Orbit is a provider with lower fees. Orbit has no way to repeat a request safely.\n",
    )
    steps = [agent(env, "researcher", QUESTION), agent(env, "engineer", TASK), agent(env, "reviewer")]
    write_source(
        mb,
        "/sources/lumen.md",
        "Lumen is a payment provider. Lumen supports idempotency keys for 24 hours only.\n",
    )
    print("\n/sources/lumen.md changes")
    steps += [agent(env, "researcher", QUESTION), agent(env, "reviewer")]
    return steps + [agent(env, "engineer", TASK), agent(env, "reviewer")]


if __name__ == "__main__":
    with services() as environment:
        main(environment)

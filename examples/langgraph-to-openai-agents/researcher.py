"""LangGraph: searches the sources in the Space and hands its finding over."""

import sys
from typing import TypedDict

from langgraph.graph import END, START, StateGraph

import handoff


class State(TypedDict, total=False):
    question: str
    sources: str
    finding: str


mb = handoff.space()
previous = handoff.read(mb, handoff.RESEARCH)


def search(state: State) -> State:
    hits = mb.search(state["question"], path="/sources", limit=5)
    return {"sources": "\n\n".join(f"[c{n}] {hit['path']}\n{hit['text']}" for n, hit in enumerate(hits, 1))}


def summarise(state: State) -> State:
    context = "<mirabase_context>\n" + state["sources"].replace("<", "&lt;") + "\n</mirabase_context>"
    return {"finding": handoff.ask_model(state["question"], context)}


def hand_over(state: State) -> State:
    text = f"{state['finding']}\n\n## Sources\n\n{state['sources']}"
    version = handoff.write(mb, handoff.RESEARCH, state["question"], text, replaces=previous)
    print(f"finding: {state['finding']}\nsaved {handoff.RESEARCH}, version {version}")
    return {}


graph = StateGraph(State)
graph.add_sequence([search, summarise, hand_over])
graph.add_edge(START, "search")
graph.add_edge("hand_over", END)
graph.compile().invoke({"question": sys.argv[1]})

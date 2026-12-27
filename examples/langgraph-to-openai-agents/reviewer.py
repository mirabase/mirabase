"""LangGraph: checks the plan of an OpenAI Agents SDK agent. A plan based on old research goes back."""

from typing import Literal, TypedDict

from langgraph.graph import END, START, StateGraph

import handoff


class State(TypedDict, total=False):
    verdict: str


mb = handoff.space()
plan = handoff.read(mb, handoff.PLAN)
if plan is None:
    raise SystemExit(f"nothing at {handoff.PLAN} yet")


def check(state: State) -> Literal["send_back", "review"]:
    return "send_back" if handoff.outdated(mb, plan) else "review"


def send_back(state: State) -> State:
    path, version = plan.based_on
    return {"verdict": f"send back: {path} has changed since version {version}"}


def review(state: State) -> State:
    return {
        "verdict": f"reviewed: {handoff.ask_model('Which provider and which keys does the plan name?', plan.for_prompt())}"
    }


graph = StateGraph(State)
graph.add_node(send_back)
graph.add_node(review)
graph.add_conditional_edges(START, check)
graph.add_edge("send_back", END)
graph.add_edge("review", END)
print(graph.compile().invoke({})["verdict"])

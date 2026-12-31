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
# Research can stand alone, but a plan needs a reference to this task's research before we follow it.
research_version = plan.based_on[1] if plan.based_on and plan.based_on[0] == handoff.RESEARCH else None


def check(state: State) -> Literal["send_back", "review"]:
    return "send_back" if research_version is None or handoff.outdated(mb, plan) else "review"


def send_back(state: State) -> State:
    if research_version is None:
        return {"verdict": f"send back: {handoff.RESEARCH} and its version must be named in the plan"}
    return {"verdict": f"send back: {handoff.RESEARCH} has changed since version {research_version}"}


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

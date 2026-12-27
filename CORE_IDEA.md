# ŽYREN Errata — Core Idea

## The Problem

When working with AI agents, an agent often tries an approach that fails, tries a second approach that also fails, and keeps iterating until something finally works. Over time, that same agent—or another agent—repeats the exact same failed attempts all over again.

This happens for simple reasons:

- The agent forgot what already failed earlier.
- A new conversation or fresh session started from zero.
- A subagent was spawned without knowing what its parent or sibling agents already tried.
- A different AI coding tool or IDE is being used on the same project or machine.

Every time this happens, time, compute, and focus are wasted re-discovering the exact same dead ends.

## The Vision

**ŽYREN Errata** is a single, shared, dedicated reference system for failures, bugs, dead ends, and pitfalls—accessible by **all** AI agents across sessions, subagents, tools, and decades to come.

Its purpose is simple: when any AI agent is about to repeat a known mistake—or encounters a known failure—it can check this shared reference almost instantly, understand clearly what failed before and why, and avoid falling into the same trap twice.

## Core Requirements

- **Dedicated to Negative Knowledge:** Built specifically to track failures, bugs, dead ends, and verified workarounds—separate from personal memory or general conversation history.
- **Context-Conditioned, Never Blind:** A mistake must never be stored in isolation as a blind rule ("never do X"). Every recorded failure must capture the surrounding conditions and factors that made it fail. Something that was wrong in one situation may be the exact right fix in another situation; blind prohibitions would block valid solutions.
- **Universal Across All AI Agents:** Every AI agent, subagent, fresh session, and development tool shares the same source of truth—no isolated memory silos.
- **Ultra-Fast and Ultra-Lightweight:** Must run with minimal impact on system resources and respond fast enough that checking it never slows down normal work.
- **Accurate, Structured, and Effortless for AI to Understand:** Retrieved information must be cleanly organized, concise, and unambiguous so any AI model can immediately judge whether a past failure applies to the current situation.
- **Canonical English Everywhere:** All project documentation and every recorded bug, failure, condition, and workaround must be written and retrieved strictly in English—even when the human conversation happens in another language—so every AI agent reads from one consistent, high-precision language baseline.
- **Built to Last Decades:** Designed to stay model-agnostic, tool-agnostic, and durable across future generations of AI agents without lock-in.

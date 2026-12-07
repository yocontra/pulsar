---
name: pulsar-handoff
description: Print paste-ready instructions that let another agent, in any harness and on any machine, take over this session's work (or another agent's) through Pulsar's inspect_agent tool. Use when the operator types /pulsar-handoff, or asks for handoff instructions to paste into another agent, for example because this harness hit its usage limit.
argument-hint: "[agent name or id] [note]"
disable-model-invocation: true
---

# Hand off work

Print the handoff instructions and nothing else.

1. Run `pulsar handoff $ARGUMENTS` in a shell. With no arguments it hands off the latest session in the current folder (usually this one). An argument that is an agent name or id hands off that agent; put a note for the next agent after `--note`.
2. Show its output unchanged, in one code block, so the operator can copy it.
3. Do not add a summary, do not call other tools, and do not start the work yourself.

If `pulsar` is not found, say: "Pulsar is not installed here. Install it, or run `pulsar handoff` on a machine that has it."

When this harness is out of quota and cannot run a skill, the operator can run the same command without a model: `! pulsar handoff` in Claude Code, or `pulsar handoff` in any terminal.

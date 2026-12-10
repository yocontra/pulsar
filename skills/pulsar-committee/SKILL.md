---
name: pulsar-committee
description: Run a structured read-only multi-harness debate across contrasting agents on Pulsar using a room:<slug> committee board to reach consensus before acting.
---

# `/pulsar-committee` — Multi-Harness Consensus Debate

Use a Pulsar committee room when a hard architectural choice, bug diagnosis, or code review benefits from two or more contrasting harnesses (for example Claude + Codex, or distinct specialist agents) debating read-only before implementation starts.

## Workflow

1. **Discover live agents across harnesses:**
   ```
   list_agents view="agents"
   ```
   Pick 2–3 live agents running on contrasting harnesses (or spawn them first with `manage_agent action="spawn"` and contrasting profiles).

2. **Open the committee room and pin the brief:**
   Send a message to `room:committee-<topic>` with `kind="committee"`, `members=[...]`, and `pinned=true`:
   ```
   send(
     to="room:committee-storage-engine",
     kind="committee",
     title="Committee: Storage Engine Choice",
     goal="Evaluate SQLite WAL vs Postgres for offline-first sync",
     members=["agent:claude@api", "agent:codex@api"],
     pinned=true,
     body="@all Debate read-only (do NOT edit files). Analyze tradeoffs, cite files/symbols, respond in room:committee-storage-engine, and converge in <=2 rounds."
   )
   ```

3. **Coordinate without polling:**
   - Wait for contributions with `wait(for="room:committee-storage-engine")` or read the thread via `inbox(target="room:committee-storage-engine")`.
   - Ask follow-up questions with `@<agent-name>` mentions so only the addressed panelist wakes.

4. **Pin the consensus:**
   - Post the final decision to the room with `pinned=true`, then inspect it anytime via `inspect_agent(target="room:committee-storage-engine")`.

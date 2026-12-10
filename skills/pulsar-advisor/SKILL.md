---
name: pulsar-advisor
description: Ask a contrasting live agent on Pulsar for a fast read-only second opinion via room:<slug> and inspect_agent without modifying any files.
---

# `/pulsar-advisor` — Fast Read-Only Second Opinion

Use an advisor room when an agent is stuck, wants a sanity check on a risky refactor, or needs a fresh read-only pair of eyes from another harness or model.

## Workflow

1. **Identify a contrasting live agent:**
   ```
   list_agents view="agents"
   ```
   Pick an agent running a different harness/model, or use an existing reviewer in the project.

2. **Open the advisor room and @mention the advisor:**
   ```
   send(
     to="room:advisor-auth-race",
     kind="committee",
     title="Advisor: Auth Session Race",
     goal="Verify token refresh lock ordering without editing files",
     members=["agent:codex@auth"],
     pinned=true,
     body="@codex@auth Read-only second opinion needed. Inspect my work via inspect_agent(target=\"agent:<your-id>\", view=\"turns\") and reply in room:advisor-auth-race with edge cases and a recommendation."
   )
   ```

3. **Wait and read the reply cleanly:**
   ```
   wait(for="room:advisor-auth-race")
   inbox(target="room:advisor-auth-race")
   ```

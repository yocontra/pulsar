# Hosted agents

Open **Hosted** from Agents to view and start work with GitHub Copilot, Codex Cloud, Cursor Cloud, or Claude Managed Agents. Each connected Pulsar machine uses its own provider credentials.

## Connect a provider

Set up access on the machine that will send requests.

| Provider | Set up access | What you can do |
| --- | --- | --- |
| GitHub Copilot | Run `gh auth login` and use a `gh` version with `agent-task`. The account and repository need Copilot coding agent access. | List and view tasks. Start a repository task, which may create a draft PR. |
| Codex Cloud | Run `codex login` with an account that has Codex Cloud access and configure a cloud environment. Requires Codex CLI `< 0.175` (later versions removed `codex cloud` in favor of `codex exec --cloud` with no task-list CLI). | List and view tasks. Start a task in a cloud environment on a branch you select. |
| Cursor Cloud | Set `CURSOR_API_KEY` in the Pulsar daemon environment. Use a key with Cloud Agents access. | List and view tasks, start a task on a repository branch, and follow up when the agent is idle. |
| Claude Managed Agents | Set `ANTHROPIC_MANAGED_AGENTS_API_KEY` (or `PULSAR_CLAUDE_MANAGED=1` with `ANTHROPIC_API_KEY`) in the Pulsar daemon environment. | List and view beta managed sessions, start a session with an agent and environment ID, and send follow-up events. |

## Find a task

Filter by provider or search by task title, ID, or repository. Open a task and select a machine to see the details that machine can read. Use **Refresh** to check reachable machines. If a machine disconnects or a provider read fails, its last result may still appear with that status. When Codex Cloud or Cursor offers another page, select **Load older tasks** for that machine.

You can also read tasks from the local CLI.

```sh
pulsar hosted copilot list
pulsar hosted codex view TASK_ID
pulsar hosted cursor list
pulsar hosted claude-managed list
```

## Start or follow up

Choose **New hosted task**, select the machine and provider, and enter the requested repository or cloud environment. Write the prompt and select **Start task**. Confirm with a passkey on the selected machine. That machine submits the prompt to the provider.

To follow up on a Cursor task, open its details from the machine you want to use. The follow-up form appears after that machine confirms the run has finished. If another run starts before you send, Pulsar keeps your prompt in the form.

## Recover a submission

If Pulsar reports an uncertain result, choose **Check receipt** to look up the same submission. After a reload, open **Recent requests** to recover its receipt. Check the provider and the original machine before resubmitting or switching machines, since the provider may already have accepted the request.

See [GitHub CLI agent tasks](https://cli.github.com/manual/gh_agent-task), [Codex Cloud CLI](https://github.com/openai/codex/tree/main/codex-rs/cloud-tasks), and [Cursor Cloud Agents API](https://cursor.com/docs/cloud-agent/api/endpoints) for provider setup and access details.

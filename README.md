# Agent Delivery Pipeline

Agent Delivery Pipeline is a Canvas extension for the GitHub Copilot app. It gives you a shared local view of development tasks across Copilot sessions and repositories, with stage gates, acceptance criteria, verification evidence, review findings, and linked pull requests.

![Agent Delivery Pipeline preview with three fictional tasks and verification details](assets/preview.png)

## Install

You need a GitHub Copilot app with Canvas extension support, the Copilot CLI, and Node.js 22.16 or later with `node:sqlite`. Pull request status checks use an authenticated GitHub MCP connection in Copilot or an authenticated GitHub CLI (`gh`).

Clone this repository and load the plugin from the parent directory.

```sh
git clone https://github.com/ymuichiro/agent-delivery-pipeline.git
copilot --plugin-dir ./agent-delivery-pipeline
```

Direct installation from a local path is deprecated by Copilot CLI. If you need that workflow, run it from the same parent directory.

```sh
copilot plugin install ./agent-delivery-pipeline
```

In the GitHub Copilot app, enable the plugin and open the **Agent Delivery Pipeline** Canvas.

## Track a task

In a Copilot session or Project, paste the issue or PR URL and name the Canvas in your request.

> Track this in Agent Delivery Pipeline. Plan verification for `<issue URL>`.

> Track this in Agent Delivery Pipeline. Review `<PR URL>` against issue #123.

Open **Agent Delivery Pipeline** to check the plan or review evidence. Use one task per merge. If the task is missing, ask Copilot to save it to the board. To resume a specific task, include its ID.

The Canvas provides a read-only view of approval status.

## Permissions and data

- The extension runs within GitHub Copilot and serves the Canvas on the local loopback address `127.0.0.1`. Tasks are shared across sessions that use the same Copilot home. The board and its tools can read task records in that store.
- Task records and history are stored in SQLite at `$COPILOT_HOME/extensions/agent-delivery-pipeline/artifacts/tasks.sqlite`. The default Copilot home is `~/.copilot`. Records can include original requests, repository and branch names, issue and pull request URLs, session IDs, decisions, and verification evidence. Completed tasks are archived after seven days and stay in the local database.
- For linked pull requests in the Approval stage, the extension queries GitHub with the repository owner, repository name, and pull request number. It uses the existing GitHub MCP connection when available and falls back to `gh`. The extension uses those connections' existing repository access for read-only pull request checks.
- Copilot receives context for linked tasks, including task titles, gate status, and the next action. Use task text appropriate for the Copilot session and keep credentials and personal information out of task fields.

## Support

Use the repository's issue tracker for questions and bug reports. Include the plugin version, the GitHub Copilot app and CLI versions, and steps to reproduce with sample data. Keep task databases, logs, credentials, and private repository or session details out of public reports. [GitHub Issues](https://github.com/ymuichiro/agent-delivery-pipeline/issues)

## Test locally

From the parent directory used above, enter the checkout and run the tests.

```sh
cd agent-delivery-pipeline
node --test com.github.copilot/extensions/agent-delivery-pipeline/state.test.mjs
```

## License

Agent Delivery Pipeline is available under the [MIT License](LICENSE).

# Agent Delivery Pipeline

Agent Delivery Pipeline is a Canvas extension for the GitHub Copilot app. It gives you a shared local view of development tasks across Copilot sessions and repositories, with stage gates, acceptance criteria, verification evidence, review findings, and linked pull requests.

![Agent Delivery Pipeline preview with three fictional tasks and verification details](assets/preview.png)

## Install

You need the GitHub Copilot app with Canvas support, the Copilot CLI, and Node.js 22.16 or later with `node:sqlite`. PR checks use an authenticated GitHub MCP connection in Copilot or authenticated GitHub CLI (`gh`). Issue closure checks require authenticated `gh`.

Clone this repository and load the plugin from the parent directory.

```sh
git clone https://github.com/ymuichiro/agent-delivery-pipeline.git
copilot --plugin-dir ./agent-delivery-pipeline
```

Direct installation from a local path is deprecated by Copilot CLI. If you need that workflow, run it from the same parent directory.

```sh
copilot plugin install ./agent-delivery-pipeline
```

In the GitHub Copilot app, enable the plugin and open the **Agent Delivery Pipeline** Canvas. After upgrading, finish active work and restart the app so older sessions stop running the previous version.

## Track work

In a Copilot session or Project, ask Copilot to track the work in Agent Delivery Pipeline and include the relevant GitHub issue or PR URLs.

> Track this in Agent Delivery Pipeline. Plan verification for `<issue URL>`.

> Track this in Agent Delivery Pipeline. Review `<PR URL>` against issue #123.

> Track issues #12 and #13 in Agent Delivery Pipeline. Both will be resolved by the same PR.

> Track issue #14 in Agent Delivery Pipeline. Investigation only, no PR required.

Each GitHub issue has one task across sessions. When a single PR resolves multiple issues, list them together. Copilot registers a task for each untracked issue and links the PR to each task. If no issue exists, Copilot can create one during planning with your permission.

For a pending request, open **Human decisions** on the task, enter **Your response**, then select **Approve** or **Request changes**.

The running extension completes the task automatically once all checks pass and GitHub confirms the linked PR was merged. No separate final approval is required.

For work that needs no PR, specify **no PR required** when first registering the task. This setting is fixed at registration. Completion requires GitHub to report the issue closed as **Completed**. Closing it as **Not planned** leaves the task open. If a third party must accept the work, add that acceptance as a criterion and record the decision as evidence. GitHub can report a rejected submission as **Completed**.

## Permissions and data

- The extension runs within GitHub Copilot and serves the Canvas on the local loopback address `127.0.0.1`. Tasks are shared across sessions that use the same Copilot home. The board and its tools can read task records in that store.
- Task records and history are stored in SQLite at `$COPILOT_HOME/extensions/agent-delivery-pipeline/artifacts/tasks.sqlite`. The default Copilot home is `~/.copilot`. Records can include original requests, repository and branch names, issue and pull request URLs, session IDs, decisions, and verification evidence. Completed tasks are archived after seven days and stay in the local database.
- In **Completion**, the extension checks GitHub about once a minute using the linked repository and the issue or PR number. These read-only checks use your existing repository access. PR checks fall back to `gh` when GitHub MCP is unavailable.
- Copilot receives context for linked tasks, including task titles, gate status, and the next action. Use task text appropriate for the Copilot session and keep credentials and personal information out of task fields.

## Support

Use the repository's issue tracker for questions and bug reports. Include the plugin version, the GitHub Copilot app and CLI versions, and steps to reproduce with sample data. Keep task databases, logs, credentials, and private repository or session details out of public reports. [GitHub Issues](https://github.com/ymuichiro/agent-delivery-pipeline/issues)

## Test locally

From the parent directory used above, enter the checkout and run the tests.

```sh
cd agent-delivery-pipeline
node --test com.github.copilot/extensions/agent-delivery-pipeline/*.test.mjs
```

## License

Agent Delivery Pipeline is available under the [MIT License](LICENSE). The retained [Notelligent UI 1.1.0 sources](com.github.copilot/extensions/agent-delivery-pipeline/vendor/notelligent-ui/README.md) are identified separately.

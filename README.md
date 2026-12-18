# curupira-bot

Policy-driven contribution governance for open source projects. Version 0.3.1.

> [!NOTE]
> Through version 0.3.1, 100% of the code was developed with AI assistance due to the urgency of creating a governance bot to improve contribution control across the getfloresta ecosystem. This illustrates one benefit of AI as a tool, supporting rapid concept development and deployment to production. Future versions will be curated.

curupira-bot is a GitHub App that evaluates pull request authors against GitHub-native issue assignments. It does not require contributors to become repository collaborators. It never merges a PR or changes issue assignments.

curupira-bot is used in its own repository to govern contributions (dogfooding).

## Workflow

1. Maintainer assigns an open issue to a contributor through GitHub.
2. Contributor opens a PR against the repository with a valid native link, e.g. `Closes #123`.
3. curupira-bot checks all linked issues and their assignees. Authorized PRs stay open and receive an authorization report.
4. The bot updates its existing report rather than creating duplicate reports on later audits.
5. The app revalidates open PRs when an issue is assigned, unassigned, closed or reopened. There is no need to edit the PR to trigger an assignment recheck.
6. In enforce mode, the bot publishes a reason, re-reads configuration and authority, closes only if the PR is still unauthorized and enforcement is still active, and updates the report to confirm closure. A failed closure is never reported as successful. Closed PRs must be reopened manually after authorization is restored.

PR events: opened, reopened, edited, ready_for_review, synchronize. Issue events: assigned, unassigned, closed, reopened. Listing of related open PRs is paginated, deduplicated and restricted to the installation's repository. PR events and issue-triggered checks share the same per-PR serialization. /help lists the commands and policy modes, but does not show the current repository setting.

The issue author cannot bypass assignment checks simply by creating an issue. The bot uses GitHub's native links, not arbitrary #number mentions. Closing keywords only work for PRs targeting the default branch; for another base branch use a GitHub-native manual link if supported. The installation token is scoped to the current repository and may not see other private repositories' links. The app is event-driven and does not periodically scan all existing PRs or react immediately to config-only changes, role changes, or manual link changes without an audited event. No branch protection required check is implemented. GitHub API eventual consistency and concurrent human actions mean validation and closure cannot be atomic. Keep dry-run enabled until live behavior is verified.

## Installation

See the [installation and configuration guide](docs/installation.md) for deployment, configuration and validation instructions.

## API references

- https://docs.github.com/en/graphql/reference/pulls
- https://docs.github.com/en/graphql/reference/issues
- https://docs.github.com/en/rest/repos/contents
- https://docs.github.com/en/rest/collaborators/collaborators
- https://docs.github.com/en/rest/pulls/pulls
- https://docs.github.com/en/webhooks/webhook-events-and-payloads
- https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue

No software license has been selected yet.

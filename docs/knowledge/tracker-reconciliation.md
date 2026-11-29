---
type: Runbook
title: Reconcile tracker relationships
description: Inspect shared issue bindings and recover an interrupted contributor sync.
created: "2026-11-19"
updated: "2026-11-29"
applies_to_version: "0.2"
operations: ["tracker sync", "sync contributions"]
aliases: ["repair the issue mapping", "several local tasks contribute to one tracker issue", "shared tracker issue"]
sources:
  - resource: src/tasks/trackers.ts
---

# Reconcile tracker relationships

Several local Tasks may contribute to one tracker issue under the OKF Tasks 0.2 profile. Open the repository's Task bundle and identify the tracker profile and remote ID before selecting a sync direction.

## Inspect the binding

Use `rke task inspect-external --task <slug> --root <repo>`. A reference observes a remote record. A mirror synchronizes mapped fields. Contributions share an owned progress section and preserve each local Task's lifecycle. An omitted relationship on an older record means mirror.

## Reconcile progress

Check that all contributors use the same writer profile and stable scope. Validate the bundle and inspect any reported conflict. A push requires repository authority. Invoke `rke task tracker sync --task <slug> --direction push --remote-id <id> --root <repo>` only for the selected destination. Preserve the portable ownership file under the bundle's `.tracker-sync/` directory when migrating a project.

If the owned section changed, review the remote description and stored base before retrying. Unlink removes local membership. A subsequent contribution push recomputes the section; removing the final contributor leaves the remote text for human review.

## Recover an uncertain write

Keep the pending state file after a timeout or missing read-back. Retry against the same identity and the same selected scope. RKE compares the current owned section with the pending write before committing a new reconciliation base. A change to contributors, an edited marker, or an unexpected provider response can require manual review. Verify both the remote human text and the local task statuses before proceeding to another issue.

[Tasks and visualisation](../tasks-and-visualisation.md) · [Tracker implementation](../../src/tasks/trackers.ts) · [Code context](code-context.md)

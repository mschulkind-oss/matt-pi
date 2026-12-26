---
title: "The stale-base hold is fixed in tillr, not here"
status: draft
stage: DESIGN
next: "Owner rules OQ-DH1 (close the request here, or keep it open until the tillr fix is installed)"
tags: [tillr, drain, decisions]
summary: "The request to make stale-base holds clear automatically names a fault in tillr's code, which this repository does not contain. The owner decides whether the local request closes now or waits for the tillr fix."
vantage:
  status-chip: true
design-audit:
  content-sha256: "8025132395623df8451360891304b88168bcf43b96c610490d801b7e969b1610"
  open-oqs:
    - OQ-DH1
---

# The stale-base hold is fixed in tillr, not here

**Status:** 2026-12-26. The fix is not built. The `tillr` project has accepted the bug report and queued the fix.

> **In short.** A request filed here asks for `stale-base` holds to clear by themselves. The code that raises them belongs to `tillr`, so the fix has to be made there. The only choice left here is what happens to the local request.

**Why it matters.** No change to this repository can meet the request, so every worker given it stops without a result.

**Needs your ruling:** [OQ-DH1](#OQ-DH1).

**Start at [Open questions](#open-questions).** The sections before it hold the evidence.

---

## Terms

- **Drain:** `tillr-drain`, the program that hands queued work to agents and lands the results. It comes from the separate `tillr` project.
- **Lane:** the Git worktree and branch the drain gives to one work item.
- **Item base:** the trunk commit the drain records as the starting point of a lane's work.
- **Stale-base hold:** the drain stops an item because its item base is not in the lane's own history. It protects unlanded work from being reset. It is not a merge conflict.

## Why the fix cannot be made here

This repository tracks two tillr files, and both are settings: [`.tillr.toml`](../../.tillr.toml) and [`gate-policy.json`](../../config/tillr/gate-policy.json). Neither has a setting for stale-base handling. The logic that raises, clears, and explains the hold is in `tillr`.

## What went wrong

The hold was raised on `item-native-tui-lockstep-parity-audit-s9`. Git shows this sequence:

1. The lane held two design commits.
2. The first landed on trunk as `74af97dcd0`, with the same patch but a new commit id. The drain recorded that commit as the item base.
3. The lane kept its original copy, so the new item base was not in its history.
4. The second commit had not landed, so the drain held the lane to protect it.

A trial merge of the second commit onto `74af97dcd0` was clean, so nothing in the work itself needed a person.

Reading the `tillr` source delivered to this workspace shows two defects. Neither was reproduced by running the drain.

- **The automatic recovery did not run.** The drain has a step that replays a lane past a commit that has already landed. It did not clear this lane. The likely cause is a check that declines when an earlier step of the same item made the unlanded commit, but that is not confirmed.
- **The hold gives advice that cannot work.** It says to run `tillr-drain restage-lane`. That command refuses when the item base is on trunk, and here it is.

## What the tillr fix must do

This is the behavior asked for in the bug report ([D1](#decision-ledger)):

- **Clean lane, clean replay:** the drain moves the lane onto its item base, keeps the unlanded commit, and raises no hold.
- **Uncommitted files, a Git operation in progress, or a real merge conflict:** the drain still holds the lane and changes nothing in it.
- **Hold text:** it never recommends a command that would refuse in that lane's state.
- **Tests:** they cover a lane with one landed copy and one unlanded commit from an earlier step.

## What done looks like after [OQ-DH1](#OQ-DH1)

- **Option A:** the request is closed with no code change here. The bug report in `tillr` is the only open record.
- **Option B:** the request stays open and is not given to a worker. It closes when `tillr` reports the fix landed and the `tillr-drain` installed here includes it.

## What this does not cover

- **Freeing the lane that is held now.** That needs an operator under either option, unless the fix arrives first. Its one unlanded commit must be kept.
- **A local workaround.** A script here that rebased lanes would be a second writer to worktrees the drain owns.

## Open questions

1. 💬 **OQ-DH1: Should the local request to fix stale-base holds close now, or stay open until the tillr fix is installed here?**

   One of your work items stopped with a `stale-base` hold, and a request was filed here to make such holds clear by themselves. Agents picked it up and stopped, because the code is in `tillr`. That project has accepted the bug and queued a fix. Nothing is left to build here, but the request is still in your queue.

   - **A — Close it now.** The request leaves your queue. You follow the fix in `tillr`, and nothing here reminds you to check that it arrived.
   - **B — Keep it open.** The request stays in your queue as waiting. Someone closes it after the fixed `tillr-drain` is installed here.

   <!-- vantage: question id=OQ-DH1 leaning="A (Close it now) — the fix is tracked by the project that can build it, and an open copy here gives no one anything to do." -->

   _Leaning:_ A (Close it now) — the fix is tracked by the project that can build it, and an open copy here gives no one anything to do.

   **Answer:**
   > _(empty — fill in when decided)_

## Decision Ledger

This row is a designer decision, not an owner ruling. The owner may overturn it.

| ID | Decision | Date | Settled in | Built |
| :--- | :--- | :--- | :--- | :--- |
| D1 | The stale-base fix is made in `tillr`. This repository adds no workaround. | 2026-12-26 | [Why the fix cannot be made here](#why-the-fix-cannot-be-made-here) | — |

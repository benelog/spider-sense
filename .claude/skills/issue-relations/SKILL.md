---
name: issue-relations
description: >-
  Record what a GitHub issue of this repository waits on as GitHub's own "blocked by" relation, not only in the
  issue's text, and read those relations before choosing the next issue to work on.
  Use it whenever filing an issue that builds on another or has to land after one, when splitting work into several
  issues, when a prerequisite turns up after an issue was filed, and when listing the open issues to pick one —
  "이슈로 등록해줘", "선행 작업", "이슈 관계", "다음 이슈 진행해줘", "남은 이슈 해결해줘".
---

# Issue relations

What an issue waits on is a GitHub relation, "blocked by", as well as a sentence in its text.
GitHub then shows it on both issues, under Relationships, and marks the waiting one as blocked in the issue list.
The relation says that one waits on the other; the text says why.

## When an issue waits on another

- **It builds on what the other makes.**
  A general piece and its first user are two issues, and the user is blocked by the piece.
- **Both change the same code, and one has to land first.**
  Two sessions on the same files would only conflict, so the second is blocked by the first until it lands.
- **A larger change is split into steps that each stand alone.**
  The steps chain, each blocked by the one before.

A wait on something outside the repository, such as a release upstream, has no issue to point at.
It goes in the issue's text, with what to watch for and when to look again.

## Setting the relation

The API takes the blocking issue's `id`, not its number:

```sh
blocker=$(gh api repos/{owner}/{repo}/issues/56 -q .id)
gh api -X POST repos/{owner}/{repo}/issues/59/dependencies/blocked_by -F issue_id=$blocker
gh api repos/{owner}/{repo}/issues/59/dependencies/blocked_by -q '[.[].number]'   # read it back
```

`gh` fills in `{owner}/{repo}` from the checkout.
A relation is removed with `-X DELETE` on `repos/{owner}/{repo}/issues/59/dependencies/blocked_by/<id>`.
A prerequisite found after the issue was filed gets the relation then, with a comment on the issue that says why.

Sub-issues (`gh api -X POST repos/{owner}/{repo}/issues/N/sub_issues -F sub_issue_id=<id>`) are for an issue that is only the sum of its parts, such as a tracking issue.
A step that can land on its own is an issue of its own with a "blocked by" relation, not a sub-issue.

## Choosing what to work on

An open issue whose blocker is still open waits until that one lands, even when it is asked for by number; say so, and start it once the blocker closes.
This lists the open issues with their open blockers:

```sh
gh issue list --state open --limit 100 --json number,title --jq '.[] | "\(.number)\t\(.title)"' |
while IFS=$'\t' read -r number title; do
    waits=$(gh api "repos/{owner}/{repo}/issues/$number/dependencies/blocked_by" \
        --jq '[.[] | select(.state == "open") | "#\(.number)"] | join(", ")')
    echo "#$number ${waits:+[blocked by $waits] }$title"
done
```

Closing an issue unblocks the ones that waited on it, with nothing more to do.

## Reporting

After filing, tell the user each issue's number, title and URL, and which is blocked by which.

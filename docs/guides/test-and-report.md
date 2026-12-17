# Test and report

Use this guide to turn an accessibility observation into a report someone else
can reproduce. You do not need to write code.

Read [how to interpret a result](../../README.md#how-it-works) before comparing
results across tools. For changes since 0.2.2, see the [release notes](../releases/v0.3.0.md).
Report security problems [privately](../../SECURITY.md).

## Choose one surface

Test one surface at a time:

- Browser behavior in `usabl-app`
- The in-app overlay
- Command output
- The accessible documentation page from `usabl docs --html`
- AI stop-hook behavior
- Pull request comment and check status
- The published walkthrough pages or one of these guides

## Browser keyboard test

These steps use the [usabl-app](https://github.com/usabl-dev/usabl-app) sample app,
running locally. The [sample app guide](proof-loop.md) explains how to start it.

1. Open `http://127.0.0.1:5173/clusters`.
2. Use `Tab` until **View cluster details** has focus.
3. Press `Enter` to open the dialog.
4. Press `Tab` and `Shift+Tab`.
5. Press `Escape` to close the dialog.
6. Press `Enter` again.

Record:

- Where focus started
- Whether focus moved inside the dialog
- Whether focus stayed inside while the dialog was open
- Where focus went after close
- Whether the next action was clear

## Screen-reader test

Use the screen reader and browser you normally use. Record both names and versions.

On the Clusters screen, listen for:

- The **View cluster details** control and its dialog relationship
- The dialog name, **Cluster details**
- The dialog description
- The **Close** button
- The control announced after the dialog closes

Do not convert a personal judgment into a verified claim. Report what you heard and
whether it matched the visible behavior.

## Result clarity test

Read the result without looking at source code. Answer:

1. What did usabl check?
2. What result did it give?
3. What should happen next?
4. What evidence can you inspect?
5. What, if anything, was not covered?

If one answer is unclear, quote the exact label or sentence that caused the problem.

## File a useful report

If usabl returns `verified` after skipping a required screen, checking the wrong
page or crashing, [report it privately](../../SECURITY.md). Use the same private
form for leaked data or if you are unsure.

For a missed barrier, unclear message or docs error, open a
[bug report](https://github.com/usabl-dev/usabl/issues/new?template=bug_report.yml).
Remove secrets, tokens, private URLs and session data from all examples.
Include the following details when they apply.

- **usabl version, Node.js version, operating system, and app framework**
- **Where did you see it:** the surface where you saw the result
- **Exact command and output:** the command you ran and the exact usabl answer
- **What you expected:** the verdict or behavior you expected, and why
- **Steps to reproduce:** numbered steps, URL, command, and pull request link when
  relevant
- **Was the output clear:** whether the output matched what happened and what was
  unclear

Include any of these details that affect the result.

- Browser and version
- Screen reader and version
- Engine and app commit IDs

## A useful report

Someone else should be able to follow your steps without asking what you clicked,
which URL you used, or what result you saw. If they cannot, add the missing detail
before submitting.

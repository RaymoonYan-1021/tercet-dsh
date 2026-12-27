<div align="center">

<img src="icon.svg" width="72" alt="">

# Tercet

**A three-column project workspace for the DeepSeek Harness desktop app**

One coordinator splits the work. Several branches do it at the same time, each in its own copy of your code. Nothing reaches your project until you have seen the changes and said yes.

[中文](README.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md)

</div>

![A branch sends three sub-agents to build web pages, then turns them dark on request](docs/images/demo.webp)

<sub>Demo: the interface is real; the pages and replies are prepared examples.</sub>

> A third-party plugin, not affiliated with DeepSeek. Windows only. **The interface and most of the documentation are in Chinese.**

## Why

A single long chat gets slow and muddled, and separate tasks bleed into each other. Tercet splits them up:

- **Projects (left).** Each has its own chats, branches and memory.
- **Coordinator (middle).** Say what you want; it breaks the job down and opens branches. It does not do the work itself.
- **Branches (right).** Each does one thing in its own git copy and never touches your project directly. Open one to talk to it.

![Projects on the left, coordinator in the middle, branches on the right](docs/images/overview.jpg)

## One message, several branches

Tell the coordinator everything you want done. You do not have to sort it or put it in order:

> Add dark mode to the home page. The login page throws an error when the phone number is empty, fix that. And find out why the order list keeps getting slower.

**The coordinator splits it up:**

- **One job, one branch.** These three are unrelated, so it opens three and they run at the same time. A small job gets a single branch.
- **Order where order matters.** Jobs that touch the same lines, or need another job's result, share a branch or wait their turn.
- **Follow-ups go to the branch already on it.** Say "the dark buttons are too dim" later and it reaches the dark-mode branch instead of opening a new one.
- **Quick questions are answered on the spot,** without a branch.
- **Ask to see the plan first** and it lists the branches it would open. Nothing starts until you click.

Prefer to decide yourself? Say "open three branches: new site, login page, launch plan".

**Every branch starts with:**

- **A brief:** the result you want, your own words, what not to touch, and what counts as done.
- **Its own conversation,** holding only this one job.
- **Its own git copy,** so branches never collide and never touch your project.
- **The same rules:** the project's goal, instructions and memory, stated once and followed by all.

**You stay in charge.** Open any branch and talk to it directly: add a requirement, change direction, or stop it. The right column groups branches by what they need from you. When one is done, review the changes and click 「写回到项目」 ("write back to project"); until then nothing lands. If branches changed different parts of the same file, they are merged for you.

<sub>The idea of one conversation coordinating a thread per job is inspired by [Projects in Claude Code](https://code.claude.com/docs/en/claude-projects). Tercet is built separately for DeepSeek Harness and is not affiliated with Anthropic.</sub>

## Features

- **Review, then write back.** See every changed line. Your files are backed up first, and a write-back can be undone.
- **See results in place.** Web pages, images, video and PDFs open in a large view with the chat beside them.
- **Built-in documents.** Watch them being written, edit anywhere, change tables and charts directly, export to Word, PDF, Markdown or HTML.
- **Project memory.** State a rule once and every later branch follows it.
- **Asks before it matters.** Deleting a branch, writing back, raising a budget or changing a rule waits for your click.
- Sub-agents inside a branch, branches asking each other questions, per-branch budgets and usage, rollback, and reading GIFs and videos.

![Reviewing changes](docs/images/review-changes.jpg)

## Install

Requires Windows, [DeepSeek Harness desktop](https://github.com/deepseek-ai/deepseek-harness) 0.4.0-rc.1 or later (upgrade first if yours is older) and [git](https://git-scm.com/download/win) 2.43 or later.

1. Run `git clone https://github.com/RaymoonYan-1021/tercet-dsh.git`, or use **Code → Download ZIP** and extract it, into a folder that will stay put.
2. Open DeepSeek Harness once, then **quit it completely** from the tray icon.
3. Double-click **`一键安装.cmd`** ("one-click install") and wait for `装好了` ("installed").
4. Open DeepSeek Harness. A new item, 「项目」 ("Projects"), appears in the left column.

Or from a terminal: `dsh plugin --profile desktop add "<plugin folder>"`

There is no `npm install` step and no runtime npm dependency. DeepSeek Harness reads this folder directly, so updating is `git pull` plus a full restart.

**Blank window or nothing responds after installing?** Double-click `关掉界面的门.cmd` ("turn the UI gate off"), quit completely and reopen, then file an issue. See [SECURITY.md](SECURITY.md) for what that gate does.

## Privacy

The plugin talks only to DeepSeek Harness on your own machine. It has no telemetry. Model requests are made by DeepSeek Harness itself.

## Forking and contributing

Fork it, copy it, change it and publish your own version; just keep the notice in [LICENSE](LICENSE). To get a change into this repository, open a pull request. Only the author can push here, and every pull request is merged only after the author approves it.

## License

[MIT](LICENSE). DeepSeek and DeepSeek Harness are trademarks of their respective owners and are named here only to say what this plugin works with.

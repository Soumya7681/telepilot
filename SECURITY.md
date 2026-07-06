# Security Policy

Telepilot lets a remote person (over Telegram) drive an autonomous Claude Code
agent on your machine. That is powerful, so please read this before running it
and before reporting issues.

## Threat model

What Telepilot is designed to protect:

- **Single-user access.** The bot only accepts messages from the numeric
  `ALLOWED_USER_ID` you configure. Messages from any other Telegram account are
  rejected. There is no multi-user mode.
- **Local-only bridge.** The daemon's HTTP bridge binds to `127.0.0.1` in native
  runs. Under Docker it binds `0.0.0.0` inside the container but publishes the
  port only to the host's loopback (`127.0.0.1:8787:8787`), so it is never
  exposed to your network in either mode.
- **Permissions are routed, not skipped.** The launcher does **not** pass
  `--dangerously-skip-permissions`. While remote control is on, every tool
  permission is sent to Telegram as an Approve / Deny prompt. "Allow all" is
  opt-in per tool per session and can be revoked with `/manual` or `/stop`.
- **Off by default, scoped to one session.** Hooks stay dormant until you start
  control, and only the bound session is piloted.

What is explicitly **out of scope / your responsibility**:

- The security of your Telegram account. If someone controls your Telegram, they
  control the agent. Use Telegram's own 2FA.
- The trustworthiness of the host machine. Run the daemon only on a machine you
  control and trust.
- Your bot token. Treat `.env` as a credential. It is gitignored; never commit
  it or paste it anywhere public.
- Anything the agent does once you approve a tool call. Approving "Allow all"
  runs that tool unattended for the rest of the session.

## Supported versions

This is a young project; only the latest released version receives security
fixes. Pin to a tagged release rather than tracking `main` if you need
stability.

## Reporting a vulnerability

**Please do not open a public issue for security vulnerabilities.**

Instead, report privately via GitHub's "Report a vulnerability" (Security
Advisories) on the repository, or contact the maintainer directly. Include:

- A description of the issue and its impact.
- Steps to reproduce.
- Any suggested fix.

You can expect an acknowledgement within a few days. Please give a reasonable
window to release a fix before any public disclosure.

# deepsec

[deepsec](https://github.com/vercel-labs/deepsec) looks for security holes in this repository. It runs Claude through the login of the `claude` CLI on this computer, so it needs no API key and no Vercel account. Unset `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_BASE_URL` first: deepsec hands them to Claude, which may then bill the key.

Run it in this folder, after `vp install`:

| Command | What it does | Uses your Claude plan |
| --- | --- | --- |
| `vp exec deepsec scan` | Lists the files to review | No |
| `vp exec deepsec process --limit 5` | Reviews up to 5 of them | Yes |
| `vp exec deepsec revalidate` | Checks the findings again, to drop false ones | Yes |
| `vp exec deepsec export --format md-dir --out ./findings` | Writes one Markdown file per finding to `.deepsec/findings` | No |
| `vp exec deepsec status` | Shows what is done | No |

Rules:

- Never run `enrich`. It commits everything in this repository and pushes it to `main`.
- Ask the user before `process`, `revalidate` or `triage`. They use up the user's Claude plan.
- This repository is public. Never commit a finding, and never put one in an issue or a pull request before it is fixed. Git ignores the results.
- Check a finding against `data/tanstack-ai-adapters/INFO.md` and prove it with a test before you fix it.
- When a new file belongs to the sandbox boundary but lies outside the folders in `matchers/sandbox-boundary.ts`, add its folder there.

The docs of the installed version are in `node_modules/deepsec/dist/docs/`, and `node_modules/deepsec/SKILL.md` lists them.

# pstack model configuration. One line per role. Delete a line to fall back to the skill default.
# `inherit-parent` or `auto` as a value: the role runs on the parent chat model (omit the subagent `model` and spawn a general-purpose subagent). Alias entries in a panel list still count toward its fan-out.
# User limits, they override the skills: effort never above high, never fast mode (Codex: `serviceTier: default`), no Gemini, Codex only reviews and judges.
# defaults: 3
# budget: medium (high)
feature, refactoring: opus
bug-fix: opus
perf-issue: opus
hillclimb: opus
judgment and prose: opus
arena runners: fable, opus
arena cross-judge pool: gpt-6.2-sol, opus
swarm workers: opus
interrogate reviewers: fable, opus, gpt-6.2-sol

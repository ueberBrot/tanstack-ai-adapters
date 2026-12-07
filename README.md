# tanstack-ai-isolate-agentos

An [agentOS](https://github.com/rivet-dev/agentos) driver for [TanStack AI Code Mode](https://tanstack.com/ai).

> Work in progress. Community package, not affiliated with TanStack or Rivet.

## Install

```bash
pnpm add @tanstack/ai @tanstack/ai-code-mode tanstack-ai-isolate-agentos zod
```

With pnpm, add this to `pnpm-workspace.yaml`. Otherwise the install fails with `ERR_PNPM_IGNORED_BUILDS`, because agentOS depends on `cbor-extract`, which has a build script. The script is not needed.

```yaml
allowBuilds:
  cbor-extract: false
```

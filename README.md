# KubeView MCP — Context-Efficient Kubernetes Diagnostics

[![npm version](https://img.shields.io/npm/v/kubeview-mcp)](https://www.npmjs.com/package/kubeview-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8+-blue)](https://www.typescriptlang.org/)
[![Default tools](https://img.shields.io/badge/default_tools-2-7c3aed)](#public-tool-surfaces)
[![MCP](https://img.shields.io/badge/MCP-2026--07--28-0ea5e9)](https://modelcontextprotocol.io/specification/2026-07-28)

A read-only [Model Context Protocol](https://modelcontextprotocol.io/) server for Kubernetes diagnostics. KubeView combines **progressive discovery** with **programmatic tool calling** so agents load only the schemas they need and run multi-step workflows in a single execution pass — keeping Kubernetes, Helm, Argo Workflows, and Argo CD accessible without saturating the model context.

> Background: [Evicting MCP tool calls from your Kubernetes cluster](https://dev.to/mikhae1/evicting-mcp-tool-calls-from-your-kubernetes-cluster-428k)

---

## ✨ Core capabilities

### Two-tool default surface

Starting with v2 version, the registry publishes exactly two public tools: `run_code` and the approval-gated `kube_pod_exec`. Everything else is enumerated on demand via `tools.list()`, `tools.search()`, and `tools.help()`. This applies the MCP guidance on [progressive discovery + programmatic calling](https://modelcontextprotocol.io/docs/2026-07-28/develop/clients/client-best-practices) verbatim.

### Programmatic multi-step diagnostics

`run_code` executes bounded TypeScript with top-level `await`. One invocation can list workloads, correlate events, fetch logs, and diff Helm state without returning intermediate payloads through the model.

```ts
const pods = await tools.kubernetes.list({ namespace: 'payments' });
const unhealthy = pods.items.filter((p) => p.status?.phase !== 'Running');

return Promise.all(
  unhealthy.map(async (pod) => ({
    pod: pod.metadata?.name,
    logs: await tools.kubernetes.logs({
      namespace: 'payments',
      podName: pod.metadata?.name,
      tailLines: 100,
    }),
  })),
);
```

### Sensitive-operation isolation

- `kube_pod_exec` is unreachable from sandboxed code — absent from namespaces, aliases, generated types, `tools.search()`, `tools.help()`, and `tools.call()`.
- Top-level pod exec requires MCP multi-round-trip elicitation, is bound to the argument digest, expires after 10 minutes, and fails closed.
- `kube_port_forward` is never surfaced top-level and is denied inside code mode by default.
- `tools.disabled()` reports which policy denied a capability and whether the denial is configurable.

### API-driven capability discovery

Argo Workflows and Argo CD are detected from the Kubernetes API — not from binaries on the workstation. Discovery is scoped to the active kube context, cached for 60 s, and failure-safe: an unavailable optional API never blocks server startup.

### Native Kubernetes + Helm reads

Resources, metrics, logs, events, and network probes go through the Kubernetes API. Helm releases are parsed directly from cluster Secrets or ConfigMaps; a local `helm` binary is a fallback, not a prerequisite.

### MCP 2026-07-28 protocol

- JSON Schema 2020-12 in/out contracts with server-side validation
- Machine-readable `structuredContent` with text fallback
- Accurate `read-only`, `destructive`, `idempotent`, `open-world` annotations
- Deterministic tool ordering with cache hints for fixed vs. discovery-dependent surfaces
- Stateless HTTP with discovery and header-based routing (`Mcp-Method`, `Mcp-Name`)
- Execution failures returned as tool errors; protocol errors reserved for malformed requests

---

## 🚀 Quick start

### Prerequisites

- Node.js ≥ 22
- Access to a Kubernetes cluster (via `KUBECONFIG` or in-cluster service account)

### Install

```bash
# Run directly
npx -y kubeview-mcp

# Register with Claude Code
claude mcp add kubernetes -- npx kubeview-mcp
```

### MCP client config

```json
{
  "mcpServers": {
    "kubeview": {
      "command": "npx",
      "args": ["-y", "kubeview-mcp"]
    }
  }
}
```

### Environment variables

| Variable                       | Description                                                  | Default          |
| ------------------------------ | ------------------------------------------------------------ | ---------------- |
| `KUBECONFIG`                   | Kubeconfig path                                              | `~/.kube/config` |
| `MCP_TRANSPORT`                | `stdio` or `http`                                            | `stdio`          |
| `MCP_MODE`                     | `code` (default), `all` (alias), or `tools`                  | `code`           |
| `MCP_CODE_MODE_DISABLED_TOOLS` | Comma-separated code-mode denials; empty enables all         | JSON/default     |
| `MCP_ARGO_TOOLS`               | Argo override: `auto`, `on`, `off`                           | `auto`           |
| `MCP_ARGOCD_TOOLS`             | Argo CD override: `auto`, `on`, `off`                        | `auto`           |
| `MCP_LOG_LEVEL`                | `error`, `warn`, `info`, `debug`                             | `info`           |
| `MCP_HIDE_SENSITIVE`           | Mask sensitive data globally                                 | `false`          |
| `MCP_HTTP_HOST` / `_PORT`      | HTTP bind (when `MCP_TRANSPORT=http`)                        | `127.0.0.1:3000` |
| `MCP_HTTP_PATH`                | Streamable HTTP endpoint path                                | `/mcp`           |
| `MCP_HTTP_JSON_RESPONSE`       | Prefer JSON over SSE (drops mid-call notifications)          | `false`          |
| `MCP_ALLOWED_HOSTS`            | Host allowlist (required when binding to `0.0.0.0`/`::`)     | local defaults   |
| `MCP_ALLOWED_ORIGINS`          | Origin allowlist for HTTP                                    | unset            |
| `KUBE_MCP_FORCE_VM_SANDBOX`    | Force `node:vm` in the standalone runtime                    | unset            |

### Streamable HTTP mode

```bash
MCP_TRANSPORT=http MCP_HTTP_HOST=127.0.0.1 MCP_HTTP_PORT=3000 npx -y kubeview-mcp
```

Endpoint: `http://127.0.0.1:3000/mcp`. Follows the [MCP 2026-07-28 stateless core](https://blog.modelcontextprotocol.io/posts/2026-07-28/) — a fresh server instance per request, no `initialize`, no `Mcp-Session-Id`. Each request carries protocol version, client identity, and capabilities in `_meta`; modern requests add `Mcp-Method`/`Mcp-Name` for gateway routing. 2025-era clients are supported through the SDK's stateless legacy fallback on the same endpoint. State that must survive multiple calls must be passed explicitly as tool arguments or handles. The published MCP registry entry still targets `stdio`.

---

## 🛠️ Public tool surfaces

| `MCP_MODE`             | Exposed tools                                                                                    |
| ---------------------- | ------------------------------------------------------------------------------------------------ |
| unset / `code` / `all` | `run_code`, `kube_pod_exec`                                                                      |
| `tools`                | `kube_list`, `kube_get`, `kube_logs`, `helm`, `kube_pod_exec`, plus detected `argo` and `argocd` |

Domain tools use an `operation` discriminator:

- `helm` — `list | get | debug`
- `argo` — `list | get | logs | cron_list` (enabled when `Workflow` or `CronWorkflow` is discoverable)
- `argocd` — `list | get | resources | logs | history | status` (enabled when `Application` is discoverable, or with explicit `ARGOCD_SERVER` + `ARGOCD_AUTH_TOKEN`)

Discovery results are cached per kube context for 60 s; missing optional APIs are omitted, not fatal.

---

## 🧠 Code mode

Code mode is the default. Instead of exposing dozens of tools, the agent gets one — `run_code` — and writes short TypeScript to drive the cluster.

```json
"env": { "MCP_MODE": "code" }
```

In Cursor, activate the bundled prompt with `/kubeview/code-mode` to inject the full typed API into context.

### What the agent sees inside `run_code`

- A typed `tools` global — Kubernetes, Helm, and any detected Argo capabilities, generated from live tool schemas so parameters can't be hallucinated.
- Progressive discovery helpers: `tools.list()`, `tools.search()`, `tools.help()`, and `tools.disabled()` (the last one reports *why* a capability was blocked).
- A locked-down runtime with only `console` and `tools` in scope — no filesystem, no network, no `process`.

### Security model

| Capability          | Inside `run_code`           | Top-level tool                                          |
| ------------------- | --------------------------- | ------------------------------------------------------- |
| `kube_pod_exec`     | Never available             | Requires per-call user approval (10 min, argument-bound) |
| `kube_port_forward` | Denied by default (configurable) | Never exposed                                           |
| Everything else     | Available                   | Only when `MCP_MODE=tools`                              |

Pod exec approval uses MCP elicitation and fails closed. The standalone `npm run code-mode` launcher has no trusted approval UI, so it always denies pod exec.

### Customizing denials

Set `MCP_CODE_MODE_DISABLED_TOOLS` (comma-separated) to control which capabilities are blocked inside `run_code`. Resolution order:

1. `MCP_CODE_MODE_DISABLED_TOOLS` env var
2. `disabledTools` in `kube-mcp.code-mode.json`
3. Default: `["kube_port_forward"]`

An empty env value clears the list. `kube_pod_exec` cannot be added — it is permanently blocked.

### Sandbox runtimes

`run_code` runs in `node:vm` in the normal MCP server and CLI. The standalone `npm run code-mode` launcher uses `isolated-vm` with `--no-node-snapshot` when started on Node 24, and falls back to `node:vm` on other Node versions or when `KUBE_MCP_FORCE_VM_SANDBOX=1` is set.

---

## 💻 Local development

```bash
git clone https://github.com/mikhae1/kubeview-mcp.git
cd kubeview-mcp && npm install

npm run build      # compile
npm start          # build + run
npm test           # jest suite
npm run typecheck  # tsc --noEmit

# Invoke a tool directly
npm run command -- kube_list --namespace=default
```

### MCP 2026-07-28 migration tests

Tests use the SDK v2 client pinned to `2026-07-28` and route through the server handler in-process (no open ports).

```bash
npm test -- --runInBand \
  tests/server/StreamableHttpTransport.integration.test.ts \
  tests/server/StreamableHttpRuntime.test.ts \
  tests/server/TransportConfig.test.ts \
  tests/compat/McpSdkCompatibility.test.ts
```

For a deployment smoke test: start HTTP mode, connect an SDK v2 client with `versionNegotiation: { mode: { pin: '2026-07-28' } }`, run `tools/list` and one read-only call, and confirm requests carry `Mcp-Method`/`Mcp-Name`, never return `Mcp-Session-Id`, and distribute across replicas without affinity.

---

## 📄 License

MIT © [mikhae1](https://github.com/mikhae1/kubeview-mcp)

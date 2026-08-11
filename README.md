# KubeView MCP – Kubernetes Model Context Protocol Server

[![npm version](https://img.shields.io/npm/v/kubeview-mcp)](https://www.npmjs.com/package/kubeview-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8+-blue)](https://www.typescriptlang.org/)

**KubeView** is a read-oriented [Model Context Protocol](https://modelcontextprotocol.io/) (MCP) server that lets AI agents (Cursor, Claude Code, Codex CLI, Gemini CLI, etc.) inspect, diagnose, and debug Kubernetes clusters. It covers Kubernetes core, Helm, Argo Workflows, and Argo CD. The `kube_exec` and `kube_port` tools can create workload-side effects and are approval-gated when `MCP_MODE=code`.

> Read more: [Evicting MCP tool calls from your Kubernetes cluster](https://dev.to/mikhae1/evicting-mcp-tool-calls-from-your-kubernetes-cluster-428k)

---

## ✨ Features

- **🧠 Code Mode** – Sandboxed TypeScript runtime for complex reasoning and multi-step workflows.
- **🛡️ Guarded Code Mode** – Sandboxed code cannot invoke exec or port-forward; each top-level invocation requires exact, interactive approval.
- **☸️ Kubernetes** – List/get resources, fetch metrics, stream logs and events, exec into containers, diagnose network issues.
- **📦 Helm (API-first)** – Inspect releases, values, manifests, and history via the Kubernetes API with CLI fallback.
- **🐙 Argo Ecosystem** – Manage Argo Workflows and Argo CD via the Kubernetes API or CLI.
- **🔌 MCP 2026-07-28** – Stateless protocol core with discovery, self-describing requests, and header-based routing.

---

## 🚀 Quick Start

### Prerequisites

- Node.js ≥ 20
- Access to a Kubernetes cluster
- Optional CLIs in `$PATH`: `helm` (fallback only), `argo`, `argocd`

### Installation

```bash
# Run the server directly
npx -y kubeview-mcp

# Add to Claude Code
claude mcp add kubernetes -- npx kubeview-mcp
```

### MCP Client Configuration

Add to your `mcpServers` config (Cursor, Claude Desktop, etc.):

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

### Environment Variables

| Variable                 | Description                                    | Default          |
| ------------------------ | ---------------------------------------------- | ---------------- |
| `KUBECONFIG`             | Path to kubeconfig file                        | `~/.kube/config` |
| `MCP_TRANSPORT`          | Transport: `stdio` (default) or `http`         | `stdio`          |
| `MCP_MODE`               | Server mode: `all`, `code`, or `tools`         | `all`            |
| `MCP_LOG_LEVEL`          | Log level: `error`, `warn`, `info`, `debug`    | `info`           |
| `MCP_HIDE_SENSITIVE`     | Mask sensitive data globally                   | `false`          |
| `MCP_HTTP_HOST`          | HTTP bind host when `MCP_TRANSPORT=http`       | `127.0.0.1`      |
| `MCP_HTTP_PORT`          | HTTP port when `MCP_TRANSPORT=http`            | `3000`           |
| `MCP_HTTP_PATH`          | Streamable HTTP endpoint path                  | `/mcp`           |
| `MCP_HTTP_JSON_RESPONSE` | Prefer JSON responses over SSE                 | `false`          |
| `MCP_ALLOWED_HOSTS`      | Comma-separated Host allowlist for HTTP mode   | local defaults   |
| `MCP_ALLOWED_ORIGINS`    | Comma-separated Origin allowlist for HTTP mode | unset            |
| `KUBE_MCP_FORCE_VM_SANDBOX` | Force the standalone runtime to use `node:vm` | unset         |

### Streamable HTTP Mode

KubeView can also run as a standalone **Streamable HTTP** server for hosted or manually managed deployments. HTTP follows the [MCP 2026-07-28 stateless core](https://blog.modelcontextprotocol.io/posts/2026-07-28/) and creates a fresh MCP server for every request.

```bash
MCP_TRANSPORT=http \
MCP_HTTP_HOST=127.0.0.1 \
MCP_HTTP_PORT=3000 \
npx -y kubeview-mcp
```

This starts a Streamable HTTP endpoint at `http://127.0.0.1:3000/mcp`.

Notes:

- `stdio` remains the default and negotiates either the modern 2026 era or the legacy 2025 era on connection startup.
- HTTP requests do not use `initialize`, `notifications/initialized`, or `Mcp-Session-Id`. Clients can call `server/discover`, and each request carries the protocol version, client identity, and client capabilities in `_meta`.
- Modern Streamable HTTP requests include `Mcp-Method` and, when applicable, `Mcp-Name` headers for gateway routing and authorization.
- 2025-era clients remain supported through the SDK's stateless legacy fallback on the same HTTP endpoint.
- Application state that must survive multiple HTTP calls should use an explicit tool argument or handle. In particular, `plan_step` history does not persist across stateless HTTP requests.
- `MCP_HTTP_JSON_RESPONSE=true` forces JSON-only responses and drops mid-call notifications; leave it disabled for tools that may stream related messages.
- If you bind HTTP mode to `0.0.0.0` or `::`, you must set `MCP_ALLOWED_HOSTS`.
- HTTP mode is intended for manual deployment. The published MCP registry metadata still targets `stdio`.

---

## 🛠️ Tools

### Kubernetes

| Tool           | Description                                              |
| -------------- | -------------------------------------------------------- |
| `kube_list`    | List resources or get cluster diagnostics                |
| `kube_get`     | Describe a specific resource (all K8s types supported)   |
| `kube_metrics` | Fetch CPU/memory metrics for nodes and pods              |
| `kube_logs`    | Fetch or stream container logs                           |
| `kube_exec`    | Execute commands inside containers (approval-gated in code mode) |
| `kube_port`    | Port-forward to pods or services (approval-gated in code mode)   |
| `kube_net`     | Run in-cluster network diagnostics                       |

### Helm

| Tool        | Description                                                       |
| ----------- | ----------------------------------------------------------------- |
| `helm_list` | List Helm releases (Kubernetes API first, CLI fallback)           |
| `helm_get`  | Fetch release values, manifests, notes, hooks, status, history    |

**Helm execution strategy:** Tools read Helm metadata directly from Kubernetes storage (Secrets / ConfigMaps) by default — no `helm` binary needed for standard read-only use. CLI fallback is used for non-JSON formatting or non-Kubernetes storage backends (e.g. SQL).

### Argo

| Tool          | Description                              |
| ------------- | ---------------------------------------- |
| `argo_list`   | List Argo Workflows                      |
| `argo_get`    | Inspect a specific Argo Workflow         |
| `argocd_app`  | Inspect Argo CD applications             |

### Utilities

| Tool        | Description                                                    |
| ----------- | -------------------------------------------------------------- |
| `run_code`  | Execute sandboxed TypeScript for complex tasks                 |
| `plan_step` | Persist step-by-step planning state across long investigations |

**Why `plan_step`?** It keeps the chat context clean by storing progress externally, gives agents a structured state machine (plan → execute → verify → branch), and encourages the think-then-act rhythm that produces better results on complex workflows.

---

## 🧠 Code Mode

Inspired by [Code execution with MCP](https://www.anthropic.com/engineering/code-execution-with-mcp), KubeView ships a sandboxed code runtime for agents to explore the API and run complex workflows.

- **MCP Bridge** – Read-oriented Kubernetes, Helm, and Argo tools are callable from within `run_code`; `kube_exec` and `kube_port` are deliberately absent.
- **Dynamic TypeScript Definitions** – Tool schemas are auto-converted to a typed `global.d.ts`, preventing hallucinated parameters.
- **Tool Discovery** – `tools.search()` and `tools.list()` let agents find capabilities at runtime without loading the full schema.
- **Sandboxed Execution** – Locked-down Node.js `vm` environment with access only to `console` and the `tools` global.

Enable code-only mode:

```json
"env": { "MCP_MODE": "code" }
```

In this mode the MCP surface contains exactly `run_code`, `kube_exec`, and `kube_port`. Sandboxed code cannot discover or call the latter two, including through `tools.call()` or qualified aliases. Instead, an agent must invoke either as a top-level MCP tool. The server then asks the client to show the exact namespace, pod or service, command or ports, bind address, and timeouts; execution proceeds only after `{ "approved": true }` is returned for that exact argument digest. Approval state is HMAC-protected with a process-random key, expires after ten minutes, and fails closed on cancellation, malformed input, changed arguments, invalid state, or missing elicitation capability. Approval is per invocation, not per session. A retry routed to a different process also fails closed. The MCP client is trusted to present elicitation to a human.

Standalone and direct CLI code paths have no trusted MCP approval UI, so they always deny `kube_exec` and `kube_port`.

### Sandbox runtimes

- Normal MCP `run_code` and direct CLI `run_code` use the existing `node:vm` sandbox.
- The standalone `npm run code-mode` launcher uses pinned `isolated-vm` 6.1.2 only on Node.js 24 and starts its child runtime with `--no-node-snapshot`. Node 20, 22, odd releases such as 25, Node 26, `KUBE_MCP_FORCE_VM_SANDBOX=1`, a missing launch flag, or an initialization failure use `node:vm` with a warning on initialization failure.

### Built-in `code-mode` Prompt

The server includes a **`code-mode`** MCP prompt that injects full TypeScript API docs and examples into the agent context. In Cursor, type `/kubeview/code-mode` in the prompt bar to activate it.

---

## 💻 Local Development

```bash
# Clone and install
git clone https://github.com/mikhae1/kubeview-mcp.git
cd kubeview-mcp
npm install

# Build and run
npm run build
npm start

# Test
npm test

# Run a tool directly via CLI
npm run command -- kube_list --namespace=default
```

### Testing the MCP 2026-07-28 migration

The migration tests use the SDK v2 client pinned to `2026-07-28` and route requests directly through the server handler, so they do not require an open network port.

```bash
# Compile against the split MCP SDK v2 packages
npm run typecheck

# Verify modern discovery, stateless requests, required headers,
# cache hints, header mismatch rejection, and HTTP runtime configuration
npm test -- --runInBand \
  tests/server/StreamableHttpTransport.integration.test.ts \
  tests/server/StreamableHttpRuntime.test.ts \
  tests/server/TransportConfig.test.ts \
  tests/compat/McpSdkCompatibility.test.ts

# Regression suite and production build
npm test
npm run build
```

For a deployment smoke test, start HTTP mode, connect with an SDK v2 client using `versionNegotiation: { mode: { pin: '2026-07-28' } }`, then run `tools/list` and one read-only tool call. Confirm that requests can be distributed across replicas without affinity, contain `Mcp-Method`/`Mcp-Name`, and never return `Mcp-Session-Id`.

---

## 📄 License

MIT © [mikhae1](https://github.com/mikhae1/kubeview-mcp)

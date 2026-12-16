# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Security
- Execute MCP `run_code` and standalone code mode in fresh `isolated-vm` isolates with copied tool data and private bridges. Remove the `node:vm` fallback and force-VM override; missing native support fails closed.
- Apply isolate memory limits and dispose executions on completion, synchronous failures, or asynchronous wall-clock timeouts. Restrict standalone workspace reads, writes, and imports to resolved workspace paths.

### Fixed
- Upgrade `isolated-vm` to 7.0.2 for native Node.js 26 support; retain Node.js 24 support and raise the minimum supported Node.js version from 22 to 24.
- Validate the native sandbox at code-mode server startup, require Node.js 24/26 LTS, and report concrete native-addon repair steps. Pin development to Node.js 26 and clear stale Electron flags in npm entry points.
- Use the internal capability catalog for standalone code mode by default instead of connecting to a nested code-mode server that only exposes `run_code`. Keep external MCP server configuration optional.
- Launch both npm code-mode entry points with `--no-node-snapshot` and await standalone asynchronous scripts, including their errors.
- Pass `--no-node-snapshot` to the standalone CLI's own nested MCP server spawn (default config, example config, and schema default) so bridged `run_code` calls no longer fail with a missing-flag error.
- Wait for the full piped stdin stream instead of racing a fixed 100ms timeout against `'end'`, preventing truncated input on slower producers.
- Remove the stale `KUBE_MCP_FORCE_VM_SANDBOX` entry from `server.json`; the `node:vm` fallback it described was already removed.

## [2.4.1] - 2026-12-16

### Changed
- Security updates

## [2.4.0] - 2026-11-17

### Changed
- **Update dependencies and enhance MCP publish functionality**
- **Update CHANGELOG for v2.3.0 release, adding details on new features including opt-in paged Kubernetes resource discovery and per-call coverage tracking. Removed duplicate version entry.**

## [2.3.0] - 2026-10-17

### Added
- Add opt-in paged Kubernetes resource discovery via `view: "summary" | "full"`, `limit`, and `continue` on `kube_list` and unnamed `kube_get` calls. Preserve continuation tokens, selectors, resource versions, and page counts; omit Secret values from paged responses.
- Add per-call `coverage` to cluster/storage overviews, resource details, metrics, and Helm debug results, recording failed reads, timeouts, unvisited pages, and deliberately skipped checks.
- Add multi-cluster support: every cluster tool accepts an optional `context` (kubeconfig name or alias), `kube_contexts` lists targetable contexts, and `run_code` gains a script-wide `context` plus `tools.withContext()`. `MCP_KUBE_CONTEXTS` defines an allowlist with `*` wildcards and `alias=context` entries. Helm/Argo/Argo CD CLI fallbacks receive the resolved context, Argo discovery covers exact contexts in the allowlist, and pod-exec approval names and binds the target context.

### Fixed
- Report otherwise healthy diagnostic results as `unknown` when collection is incomplete. Distinguish forbidden dependency reads from confirmed missing resources and avoid fabricated missing-endpoint/network-policy findings.
- Preserve HTTP status codes on raw Kubernetes read errors and honor paged metrics requests instead of using the unpaged metrics shortcut.
- Keep `MCP_KUBE_CONTEXT` pinned when tools reload kubeconfig; previously a reload reverted to the kubeconfig current-context. Merge every file in `KUBECONFIG` instead of loading only the first existing one.

## [2.2.0] - 2026-10-10

### Added
- **(feat) Enhance Kubernetes resource handling with paged discovery and coverage tracking**

### Changed
- **(feat) Enhance ConfigMap and Metric operations with coverage tracking and sanitization**

## [2.1.0] - 2026-10-02

### Added
- Add code-mode `tools.kubernetes.diagnose` for Pods, Deployments, StatefulSets, DaemonSets, ReplicaSets, Jobs, and CronJobs. Correlate owned resources, events, configuration references, PVCs, and bounded failing-container logs with explicit partial-result coverage.

### Fixed
- Copy resolved tool results into the isolated-vm sandbox so code can inspect structured result fields.

## [2.0.2] - 2026-09-28

### Fixed
- **(fix) Update package-lock.json to reflect dependency version upgrades for @humanfs/core (0.19.1 to 0.19.2), @humanfs/node (0.16.6 to 0.16.8), and js-yaml (3.15.1 to 3.15.2). Introduce @humanfs/types (0.15.0) as a new dependency and update @humanwhocodes/retry (0.3.0 to 0.4.0).**

## [2.0.1] - 2026-09-02

### Changed
- Version bump to 2.0.1

## [2.0.0] - 2026-08-12

### Added
- **Implement approval-gated access for sensitive tools in code mode. Expose `kube_exec` and `kube_port` as top-level tools requiring user approval, while preventing their invocation through `run_code`. Update README and CHANGELOG to reflect these changes. Adjust package dependencies for `isolated-vm` and enhance sandbox runtime behavior. Add tests for sensitive tool approval and ensure proper tool discovery in various modes.**

### Changed
- **Refactor README for clarity and conciseness, introducing a new section on tool functionality. Add TypeScript build configuration and a clean script for build hygiene. Implement sensitive tool approval mechanisms with replay protection, enhancing security for `kube_pod_exec`. Update `GetResourceTool` to support aliases and improve validation. Add tests for new features and ensure proper tool discovery and approval flow.**
- **Update .gitignore to include AGENTS.md, enhance README with new features and capabilities, and adjust Node.js version requirement to >=22.0.0 in package.json and package-lock.json. Implement optional capability detection for Argo and Argo CD tools, and refine tool access policies in code mode. Update CHANGELOG to reflect these changes.**
- **Refactor KubernetesClient to utilize client-node auth/TLS options, simplifying request handling. Update GetResourceTool to support aliases for resourceType and implement event listing functionality. Add tests for GetResourceTool to verify new features and aliases.**
- **Update CHANGELOG for MCP 2026-07-28 migration, requiring Node.js 20+. Migrate to split TypeScript SDK v2 packages, removing sessionful HTTP mode. Enhance Streamable HTTP support with modern request handling and stateless protocol features. Update dependencies in package.json and package-lock.json.**
- **Enhance MCP publisher functionality by adding permission checks and server name validation. Update token parsing to handle claims and implement logout on namespace mismatch during publishing. Add tests for reauthentication flow.**

## [1.9.5] - 2026-08-05

### Changed

- **Updates for @emnapi/wasi-threads, brace-expansion, @hono/node-server, @modelcontextprotocol/sdk, body-parser, and fast-uri.**

## [1.9.4] - 2026-07-14

### Changed

- **Update .gitignore to include .envrc and bump version to 1.9.3 in package-lock.json**

### Removed

- **Remove pre-commit hook and enhance KubeListTool functionality by adding support for listing ReplicaSets and Jobs across namespaces. Update ArgoToolsPlugin to include ArgoCronListTool and adjust KubeListTool's resource type descriptions.**

## [1.9.3] - 2026-06-21

### Changed

- **Update to fix security issues**
- **Update package-lock.json to reflect version bump**

## [1.9.2] - 2026-06-13

### Added

- **Add npm source and issue metadata (#2)**

## [1.9.1] - 2026-06-13

### Fixed

- **(fix) Fix the launch issue for claude desktop**

## [1.9.0] - 2026-06-02

### Added

- **Add robust HelmDebugTool for enhanced Helm release diagnostics**

## [1.8.2] - 2026-05-26

### Changed

- **Enhance MCP publishing workflow by adding home directory support for token management and login checks. Update qs to 6.15.2 for improved security.**

## [1.8.1] - 2026-05-19

### Changed

- **Upgrading express-rate-limit, fast-uri, hono, ip-address, and ws for improved functionality and security**

## [1.8.0] - 2026-05-03

### Added

- **Streamable HTTP transport mode** with configurable host, port, path, stateless mode, JSON responses, and host/origin allowlists.

### Changed

- **Refactor MCP server startup** to support explicit transport injection and shared mode-specific server creation.
- **Upgrade `@modelcontextprotocol/sdk` to `^1.29.0`** for newer Streamable HTTP transport support and compatibility updates.

### Fixed

- **HTTP runtime correctness**: handle IPv6 `::1` bindings correctly, return JSON-RPC parse errors for malformed HTTP request bodies, and stop pre-session app servers when `initialize` is rejected before a session is created.
- **HTTP startup reporting**: log the actual bound port when `MCP_HTTP_PORT=0` assigns an ephemeral port.
- **Transport config scoping**: only enforce HTTP host allowlist validation when `MCP_TRANSPORT=http`, so default `stdio` startup is unaffected by HTTP-only environment variables.

## [1.7.6] - 2026-05-03

### Changed

- Version bump to 1.7.6

## [1.7.5] - 2026-04-22

### Changed

- **Update hono to version 4.12.14.**

## [1.7.4] - 2026-04-08

### Changed

- **Upgrade dependencies including @hono/node-server, hono, and path-to-regexp for improved functionality and security.**

## [1.7.3] - 2026-03-27

### Changed

- **Upgrading dependencies including brace-expansion, flatted, handlebars, picomatch, and yaml for improved functionality and security.**

## [1.7.2] - 2026-03-14

### Changed

- **Update dependencies in package-lock.json and modify release script in package.json to include npm install step. Key updates include upgrading minimatch, express, and ajv versions for improved functionality and security.**
- **Update package-lock.json to version 1.7.1**

## [1.7.1] - 2026-03-07

### Changed

- **Refactor publishing scripts and add tests for release workflow**
- **Enhance publish scripts and update README for clarity**
- **Update publish:mcp script in package.json to remove login requirement for mcp-publisher**
- **Refactor CLI run-command.js to simplify Kubernetes and Helm tool class handling**

## [1.7.0] - 2026-02-17

### Added

- **feat(helm): add API-first backend support for Helm commands**
- **feat(helm): add CLI fallback support for Helm v4 commands**

### Changed

- **Refactor CLI run-command.js to simplify Kubernetes and Helm tool class handling**

## [1.6.0] - 2026-02-04

### Changed

- **MCP SDK compatibility hardening**: Pin `@modelcontextprotocol/sdk` to `^1.25.3`.
- **Type import policy**: Disallow removed loose type exports (`Tools`, `Prompts`, `Resources`, `Roots`, `Sampling`) from `@modelcontextprotocol/sdk/types.js`.

### Added

- Introduced a structured planning helper for investigations.
- Added detailed skills documentation for debugging Kubernetes clusters in SKILL.md.
- Improved error handling for malformed JSON-RPC payloads in MCPServer.
- Added tests for structured planning and compatibility with the updated SDK.

## [1.5.1] - 2026-01-14

### Changed

- **Add error logging for ArgoCD API log fetch failure**

## [1.5.0] - 2025-12-21

### Added

- **Add direct Kubernetes API support for Argo/ArgoCD tools**

### Changed

- **Refactor Argo tools to use direct Kubernetes API support and enhance error handling**
- **Refactor ArgoCD tools to remove ArgoCDAppLogsTool and enhance ArgoCDAppTool**
- **Release v1.5.0**
- **Update README.md to enhance project description and add link to the article**

## [1.4.7] - 2025-12-03

### Changed

- **Update README.md to enhance project description and add link to the article**

## [1.4.6] - 2025-11-30

### Changed

- **Release v1.4.6**

## [1.4.5] - 2025-11-30

### Changed

- Version bump to 1.4.5

## [1.4.4] - 2025-11-30

### Changed

- **Update build-release and update-version scripts for automated version management**

## [1.4.0] - 2025-11-29

### Added

- **RunCode Tool Exposure**: Exposed `run_code` tool by default in standard mode alongside other tools.
- **Code-Mode Prompt**: Added `code-mode` prompt for injecting the full TypeScript API documentation, tool overview, and examples into the context.

### Changed

- **Documentation**: Improved README.md to be more professional, valid, and concise.
- **Name Change**: Changed name from `kubeview-mcp` to `kubeview` to align with the new MCP server name.
- **Dependencies**: Updated deprecated dependencies.

### Fixed

- **Filter Logic**: `kube_list` now honors namespace/selector filters even when `resourceType` is omitted.
- **Runtime Errors**: Fixed `ERR_MODULE_NOT_FOUND` for `typescript` package.
- **Build Issues**: Resolved TypeScript compilation errors in `src/index.ts`.
- **Logging**: Fixed missing-name errors in Kubernetes log tools.

## [1.3.0] - 2025-11-27

### Added

- **Code-Mode Execution**: Added sandboxed TypeScript code execution runtime following Anthropic's code execution with MCP approach
- **RunCodeTool**: Implemented `run_code` tool for executing TypeScript code in a sandboxed Node.js VM environment
- **Code-Mode CLI**: Added `kubeview-mcp-code-mode` binary and `npm run code-mode` script for standalone code execution
- **TypeScript Transpilation**: Integrated TypeScript compiler for runtime transpilation of agent code (ES2022 target)
- **Global Type Definitions**: Added `/sys/global.d.ts` resource providing TypeScript type definitions for all available tools
- **Tool Executor**: Implemented tool executor allowing sandboxed code to call MCP tools internally
- **Helper Functions**: Added namespaced `tools.*` helpers for discovery (`tools.list()`, `tools.search()`, `tools.help()`, `tools.call()`) and execution
- **Code-Mode Configuration**: Added `CodeModeConfig` with configurable sandbox limits (memory, timeout) and workspace settings
- **Mode Support**: Added `MCP_MODE` environment variable with three modes:
  - `code`: exposes only `run_code` tool
  - `tools`: exposes only Kubernetes/Helm/Argo tools (no `run_code`)
  - `all`: exposes both tools and `run_code` (default)
  - Replaced `NODE_MODE=code` with `MCP_MODE=code|tools|all`

### Changed

- **Plugin Architecture**: Removed version property from various tools plugins and MCPServer for simplified plugin management
- **Dependencies**: Added TypeScript as a runtime dependency (previously dev-only) for code-mode transpilation
- **Tool Manifest**: Enhanced tool manifest system to support dynamic tool generation for agent code execution

### Fixed

- **Type Definitions**: Fixed TypeScript typing for generated global DTS resources and resource registration

## [1.2.0] - 2025-08-19

### Changed

- **Changed variable naming**
- **Diabled logging by default**

## [1.1.0] - 2025-08-09

### Added

- **CLI Support Detection**: Added optional CLI support detection and improve plugin loading.
- **Multi-pod Log Streaming**: Added `KubeLogTool` for multi-pod log streaming with event merging.
- **Storage Diagnostics**: Enhanced `KubernetesClient` and `KubeListTool` with storage diagnostics.
- **RBAC Support**: Enhanced `KubernetesClient` and tools with RBAC support.
- **Network Diagnostics**: Added `KubeNetTool` for network diagnostics.
- **Sensitive Data Masking**: Implement sensitive data masking across outputs.
- **Exec Tool**: Added `ExecTool` for executing commands in Kubernetes pods.
- **Port Forward Tool**: Added `PortForwardTool` to Kubernetes tools.
- **Prometheus Target Discovery**: Enhanced Prometheus target discovery and metrics handling.
- **onNewConversation Hook**: Implemented `onNewConversation` hook for Kubernetes tools.

### Changed

- **URL and Timeout Parsing**: Updated `kubeview-mcp` URL and refactor timeout parsing.
- **Resource Tool Renaming**: Renamed `GetResourceTool` and `KubeListTool` for clarity.
- **Resource Tool Enhancement**: Enhanced `GetResourceTool` for broader resource support and improved diagnostics.
- **Helm Tool Streamlining**: Streamlined Helm tools and update CLI commands.
- **BaseToolsPlugin**: Refactored to introduce `BaseToolsPlugin` to reduce duplication across tool plugins.

### Fixed

- **Metric Retrieval**: Enhanced metric retrieval with improved proxy handling and fallback mechanisms.
- **API Call Signatures**: Corrected `CustomObjectsApi` call signatures and return `response.body` from raw metrics requests; improve kubelet summary fallback logging.
- **ESLint Rules**: Satisfied ESLint rules in `PortForwardTool` (no-empty/no-unused-vars).
- **Global Timeout Handling**: Implemented global timeout handling for tool commands.
- **Delay Handling**: Optimized delay handling in `RetryStrategy` for test environments.

## [1.0.0] - 2024-12-19

### Added

- **Initial stable release** 🎉
- Complete **Kubernetes MCP Server** with read-only cluster introspection
- **Comprehensive tool coverage**:
  - Resource management (Pods, Services, Deployments, Ingresses, ConfigMaps, Secrets, Namespaces)
  - Storage & persistence (PVs, PVCs with analysis)
  - Monitoring & observability (Metrics, Events, Logs)
  - Generic resource inspector
- **Helm integration** with full lifecycle support:
  - Release listing, status, history
  - Values, manifests, notes, hooks inspection
  - Kubernetes resource mapping
- **Argo Workflows integration**:
  - Workflow listing and inspection
  - Log streaming
  - Cron workflow support
- **ArgoCD integration**:
  - Application management
  - History and resource tracking
  - Log access
- **Production-ready features**:
  - Robust error handling with circuit breakers
  - Connection pooling and retry strategies
  - Comprehensive test suite (261 tests)
  - TypeScript strict mode
  - ESLint + Prettier formatting
  - Husky git hooks with lint-staged
- **Release automation**:
  - Added `npm run release` script for streamlined releases
  - Pre-release validation (git status, quality checks)
  - Automatic version tagging

### Technical Details

- **Node.js ≥ 18** requirement
- **ESNext modules** with TypeScript 5.8+
- **Model Context Protocol SDK v1.17+**
- **Kubernetes JavaScript client v1.3+**
- Full **CI/CD pipeline** with automated quality gates

### Documentation

- Comprehensive README with usage examples
- CLI reference for all 30+ tools
- Integration guides for Cursor IDE
- API documentation for developers

[1.0.0]: https://github.com/mikhae1/kubeview-mcp/releases/tag/v1.0.0

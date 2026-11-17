// Desktop MCP clients can pass this Electron flag to a standalone Node.js child.
// node-gyp-build otherwise looks for Electron addons instead of Node.js addons.
if (!process.versions.electron) {
  delete process.env.ELECTRON_RUN_AS_NODE;
}

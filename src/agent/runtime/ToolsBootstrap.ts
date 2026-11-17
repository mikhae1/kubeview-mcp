/** Trusted bootstrap, executed inside the isolate; it only uses copied metadata. */
export const TOOLS_BOOTSTRAP = `
(() => {
  const entries = globalThis.__toolEntries;
  const disabledTools = globalThis.__disabledTools;
  const callTool = globalThis.__callMCPTool;
  delete globalThis.__toolEntries;
  delete globalThis.__disabledTools;
  const camelCase = value => value.replace(/_([a-zA-Z0-9])/g, (_, c) => c.toUpperCase());
  const find = name => {
    if (!name) return undefined;
    const normalized = name.replace(/([A-Z])/g, '_$1').toLowerCase();
    return entries.find(t => t.name === name || t.name === normalized ||
      t.qualifiedName === name || t.accessor === name || camelCase(t.name) === name ||
      camelCase(t.name) === camelCase(name));
  };
  const create = defaultContext => {
    const namespaces = { kubernetes: {}, helm: {}, argo: {}, argocd: {}, other: {} };
    const invoke = (name, args) => {
      const entry = entries.find(t => t.qualifiedName === name || t.name === name);
      const params = defaultContext && entry?.acceptsContext && args?.context === undefined
        ? { ...args, context: defaultContext } : args;
      return callTool(name, params ?? {});
    };
    for (const entry of entries) {
      namespaces[entry.namespace][entry.methodName] = args => invoke(entry.qualifiedName, args);
    }
    const metadata = entry => {
      const { namespace, methodName, accessor, acceptsContext, parameters, ...rest } = entry;
      return rest;
    };
    return {
      ...namespaces,
      list: server => entries.filter(t => !server || t.server === server)
        .map(t => ({ ...metadata(t), name: t.accessor })),
      search: (query, limit = 10) => entries.filter(t =>
        t.name.toLowerCase().includes((query || '').toLowerCase()) ||
        (t.description || '').toLowerCase().includes((query || '').toLowerCase()))
        .slice(0, limit).map(metadata),
      help: name => {
        const entry = find(name);
        return entry ? { name: entry.name, qualifiedName: entry.qualifiedName,
          description: entry.description, parameters: entry.parameters } : null;
      },
      servers: () => [...new Set(entries.map(t => t.server))],
      disabled: () => disabledTools.map(t => ({ ...t })),
      call: invoke,
      withContext: context => {
        if (typeof context !== 'string' || !context.trim())
          throw new Error('tools.withContext() requires a context name or alias');
        return create(context.trim());
      },
    };
  };
  globalThis.tools = create(globalThis.__defaultContext);
  delete globalThis.__defaultContext;
})();
`;

export const CONSOLE_BOOTSTRAP = `
(() => {
  const write = globalThis.__writeConsole;
  delete globalThis.__writeConsole;
  const format = value => {
    if (typeof value === 'string') return value;
    if (value instanceof Error) return value.stack || value.message;
    try { return JSON.stringify(value); } catch { return String(value); }
  };
  globalThis.console = Object.fromEntries(['log', 'info', 'warn', 'error'].map(level =>
    [level, (...args) => write(level, args.map(format).join(' ').slice(0, 65536 + 32))]));
})();
`;

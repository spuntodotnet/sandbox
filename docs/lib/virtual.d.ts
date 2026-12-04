declare module 'virtual:docs-sources' {
  /** content/docs/**.mdx as text, by path without the extension (`concepts/sandboxes`) */
  const sources: Record<string, string>;
  export default sources;
}

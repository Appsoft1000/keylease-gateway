/** Proxy package version, read once from package.json at module load. */
export const PROXY_VERSION: string = (
  await import('../package.json', { with: { type: 'json' } })
).default.version;

// openapi.yaml, parsed at build time (`openapi()` in vite.config.ts).
declare module '*/openapi.yaml' {
  const document: import('@spunto/design-system/developers').OpenApiDocument
  export default document
}

/**
 * A compact markdown reference rendered from the OpenAPI spec, for agents and
 * terminals that want the whole API in one small fetch. Served at /docs.md and
 * published on the site as api.md. The spec stays the source of truth.
 */
import type { OpenApi } from "effect/http-api"

type Spec = OpenApi.OpenAPISpec

interface JsonSchema {
  readonly $ref?: string
  readonly type?: string | string[]
  readonly description?: string
  readonly properties?: Record<string, JsonSchema>
  readonly required?: string[]
  readonly items?: JsonSchema
  readonly enum?: unknown[]
  readonly anyOf?: JsonSchema[]
  readonly allOf?: JsonSchema[]
  readonly const?: unknown
}

const METHODS = ["get", "post", "put", "patch", "delete"] as const

const refName = (ref: string): string => ref.split("/").pop() ?? ref

/** A short type label: Session, string, Entry[], "open" | "archived". */
export const typeLabel = (schema: JsonSchema | undefined): string => {
  if (schema === undefined) return "unknown"
  if (schema.$ref !== undefined) return refName(schema.$ref)
  if (schema.const !== undefined) return JSON.stringify(schema.const)
  if (schema.enum !== undefined) return schema.enum.map((v) => JSON.stringify(v)).join(" | ")
  const union = schema.anyOf ?? schema.allOf
  if (union !== undefined) return union.map(typeLabel).join(schema.anyOf === undefined ? " & " : " | ")
  if (schema.type === "array") return `${typeLabel(schema.items)}[]`
  if (Array.isArray(schema.type)) return schema.type.join(" | ")
  return schema.type ?? "object"
}

const fields = (schema: JsonSchema): string[] => {
  const required = new Set(schema.required ?? [])
  return Object.entries(schema.properties ?? {}).map(([name, field]) => {
    const note = field.description === undefined ? "" : `: ${field.description.split("\n")[0]}`
    return `- \`${name}${required.has(name) ? "" : "?"}\` ${typeLabel(field)}${note}`
  })
}

const bodyOf = (content: Record<string, { schema?: JsonSchema }> | undefined): string | undefined => {
  if (content === undefined) return undefined
  const [type, media] = Object.entries(content)[0] ?? []
  if (type === undefined) return undefined
  return type === "application/json" ? typeLabel(media?.schema) : `${type}`
}

const UNTAGGED = "other"

interface Operation {
  readonly path: string
  readonly method: string
  readonly op: OpenApi.OpenAPISpecOperation
}

/** Tags operations use that the spec does not list, so every operation is rendered once. */
const unlistedTags = (spec: Spec, operations: ReadonlyArray<Operation>): ReadonlyArray<OpenApi.OpenAPISpecTag> => {
  const listed = new Set(spec.tags.map((tag) => tag.name))
  const names = new Set(operations.map(({ op }) => op.tags[0] ?? UNTAGGED).filter((name) => !listed.has(name)))
  return [...names].map((name) => ({ name }))
}

const renderOperation = (path: string, method: string, op: OpenApi.OpenAPISpecOperation): string[] => {
  const out: string[] = []
  const auth = op.security !== undefined && op.security.length > 0 ? "signed" : "no auth"
  out.push(`### ${method.toUpperCase()} ${path}${op.summary ? `: ${op.summary}` : ""}`, "")
  out.push(`\`${op.operationId}\`, ${auth}.${op.description ? ` ${op.description}` : ""}`, "")
  const params = (op.parameters ?? []).map(
    (p) => `- \`${p.name}${p.required ? "" : "?"}\` (${p.in}) ${typeLabel(p.schema as JsonSchema)}`,
  )
  if (params.length > 0) out.push("Parameters:", "", ...params, "")
  const body = bodyOf(op.requestBody?.content as Record<string, { schema?: JsonSchema }> | undefined)
  if (body !== undefined) out.push(`Body: ${body}`, "")
  const responses = Object.entries(op.responses).map(([status, response]) => {
    const type = bodyOf(response.content as Record<string, { schema?: JsonSchema }> | undefined)
    return `${status}${type === undefined ? "" : ` ${type}`}`
  })
  out.push(`Responses: ${responses.join(", ")}`, "")
  const samples = (op as { "x-codeSamples"?: ReadonlyArray<{ source: string }> })["x-codeSamples"] ?? []
  for (const sample of samples) out.push("```sh", sample.source, "```", "")
  return out
}

/** Render the spec as markdown: overview, security schemes, operations by tag with each tag's guide, schemas. */
export const renderApiMarkdown = (spec: Spec): string => {
  const out: string[] = [`# ${spec.info.title} API ${spec.info.version}`, ""]
  if (spec.info.description !== undefined) out.push(spec.info.description, "")
  if (spec.servers !== undefined && spec.servers.length > 0) {
    out.push("Servers:", "")
    for (const server of spec.servers)
      out.push(`- ${server.url}${server.description ? ` (${server.description})` : ""}`)
    out.push("")
  }
  out.push("Full spec: `/openapi.json`. Interactive docs: `/docs`.", "")
  const schemes = Object.entries(spec.components.securitySchemes ?? {})
  if (schemes.length > 0) {
    out.push("## Security schemes", "")
    for (const [name, scheme] of schemes) {
      out.push(`\`${name}\`: ${scheme.description ?? ""}`, "")
    }
  }
  const operations = Object.entries(spec.paths).flatMap(([path, item]) =>
    METHODS.flatMap((method) => {
      const op = (item as Record<string, OpenApi.OpenAPISpecOperation | undefined>)[method]
      return op === undefined ? [] : [{ path, method, op }]
    }),
  )
  const tags = [...spec.tags, ...unlistedTags(spec, operations)]
  for (const tag of tags) {
    out.push(`## ${tag.name}`, "")
    if (tag.description !== undefined) out.push(tag.description, "")
    for (const { path, method, op } of operations) {
      if ((op.tags[0] ?? UNTAGGED) === tag.name) out.push(...renderOperation(path, method, op))
    }
  }
  out.push("## Schemas", "")
  for (const [name, raw] of Object.entries(spec.components.schemas)) {
    const schema = raw as JsonSchema
    out.push(`### ${name}`, "")
    if (schema.description !== undefined) out.push(schema.description, "")
    const list = fields(schema)
    out.push(...(list.length > 0 ? list : [`${typeLabel(schema)}`]), "")
  }
  return `${out.join("\n").trimEnd()}\n`
}

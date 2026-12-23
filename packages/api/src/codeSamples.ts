/**
 * Runnable curl samples for every operation, published as `x-codeSamples`.
 *
 * Doc renderers such as Scalar generate snippets from the security scheme, and
 * they render a custom HTTP scheme like CodeLoops-Ed25519 as Basic auth. A
 * signed request needs a fresh signature and nonce per call, so the samples
 * sign with `codeloops sign` inline instead.
 */

const METHODS = ["get", "post", "put", "patch", "delete"] as const

interface Operation {
  readonly security?: ReadonlyArray<Record<string, unknown>>
  readonly requestBody?: unknown
  "x-codeSamples"?: ReadonlyArray<CodeSample>
}

export interface CodeSample {
  readonly lang: string
  readonly label: string
  readonly source: string
}

/** Shell variable for a path parameter: {id} becomes $ID. */
const pathVariables = (path: string): { readonly shellPath: string; readonly names: ReadonlyArray<string> } => {
  const names: string[] = []
  const shellPath = path.replace(/\{([A-Za-z0-9_]+)\}/g, (_, name: string) => {
    names.push(name)
    return `$${name.toUpperCase()}`
  })
  return { shellPath, names }
}

/** One curl command for method + path, signed with `codeloops sign` when the operation requires auth. */
export const curlSample = (baseUrl: string, method: string, path: string, op: Operation): string => {
  const upper = method.toUpperCase()
  const signed = (op.security ?? []).length > 0
  const hasBody = op.requestBody !== undefined
  const { shellPath, names } = pathVariables(path)
  const quote = (text: string) => (names.length > 0 ? `"${text}"` : text)
  const lines: string[] = names.map((name) => `${name.toUpperCase()}='<${name}>'`)
  if (hasBody) {
    lines.push(`# body.json holds the request body.${signed ? " The signature covers these exact bytes." : ""}`)
  }
  const args: string[] = []
  if (upper !== "GET" && !(upper === "POST" && hasBody)) args.push(`-X ${upper}`)
  if (hasBody) args.push("-H 'content-type: application/json'", "--data-binary @body.json")
  if (signed) {
    const file = hasBody ? " --file body.json" : ""
    args.push(`-H "Authorization: $(codeloops sign ${upper} ${quote(shellPath)}${file})"`)
  }
  const command = [`curl ${quote(`${baseUrl}${shellPath}`)}`, ...args].join(" \\\n  ")
  return [...lines, command].join("\n")
}

/** Spec transform: add a curl sample to every operation that has none. */
export const withCodeSamples = (spec: Record<string, unknown>): Record<string, unknown> => {
  const servers = spec.servers as ReadonlyArray<{ readonly url: string }> | undefined
  const baseUrl = servers?.[0]?.url ?? ""
  const paths = (spec.paths ?? {}) as Record<string, Record<string, Operation | undefined>>
  for (const [path, item] of Object.entries(paths)) {
    for (const method of METHODS) {
      const op = item[method]
      if (op === undefined || op["x-codeSamples"] !== undefined) continue
      op["x-codeSamples"] = [{ lang: "Shell", label: "curl", source: curlSample(baseUrl, method, path, op) }]
    }
  }
  return spec
}

import type { JSONSchema, ParserOptions } from "@apidevtools/json-schema-ref-parser" with {
  "resolution-mode": "import",
};
import type { InputSchema, ISubSchema } from "./index.js";

const isLegacyDialect = (schema: JSONSchema) =>
  typeof schema.$schema !== "string" ||
  /^https?:\/\/json-schema\.org\/draft-(?:04|06|07)\/(?:hyper-)?schema#?$/.test(schema.$schema);

const schemaMaps = new Set([
  "properties",
  "patternProperties",
  "definitions",
  "$defs",
  "dependencies",
  "dependentSchemas",
]);
const dataKeywords = new Set(["default", "const", "examples", "enum"]);

// Property and definition names can themselves be "default", "enum", etc.
function isDataPath(path: string) {
  if (!dataKeywords.has(path.slice(path.lastIndexOf("/") + 1))) return false;
  const tokens = path.split("/");
  let inMap = false;
  for (let i = 1; i < tokens.length - 1; i++) {
    inMap = !inMap && schemaMaps.has(tokens[i]);
  }
  return !inMap;
}

type Replacements = Map<object, { parent: ISubSchema; key: string; original: ISubSchema }>;

// The generic reference parser merges $ref siblings. Legacy schemas instead
// refer to the target alone. Replace only the reference occurrence, leaving
// the original object intact in case the reference is excluded or circular.
function prepareReferences(document: JSONSchema, replacements: Replacements, legacy: boolean, pointer?: string) {
  // A pointer can address a definition stored next to another $ref. Keep those
  // containers visible to the parser until it has followed all such pointers.
  const containers = new WeakSet<object>();
  if (pointer) lookupPointer(document, pointer, containers);
  const pending: [ISubSchema, boolean, boolean][] = [[document, false, legacy]];
  const seen = new WeakSet();
  let external = false;
  while (pending.length) {
    const [parent, inMap, legacyParent] = pending.pop()!;
    if (seen.has(parent)) continue;
    seen.add(parent);
    if (typeof parent.$ref === "string" && parent.$ref && !parent.$ref.startsWith("#")) external = true;
    for (const key of Object.keys(parent)) {
      if (!inMap && dataKeywords.has(key)) continue;
      const descriptor = Object.getOwnPropertyDescriptor(parent, key);
      if (descriptor?.get) external = true;
      const value = descriptor?.value;
      if (!value || typeof value !== "object") continue;
      const legacyChild = legacyParent && isLegacyDialect(value);
      if (legacyChild && Object.hasOwn(value, "$ref") && typeof value.$ref === "string") {
        if (/^#(?:\/|%2f)/i.test(value.$ref)) {
          try {
            lookupPointer(document, decodeURIComponent(value.$ref), containers);
          } catch (error) {
            // Leave malformed URI handling to the parser for non-excluded paths.
            if (!(error instanceof URIError)) throw error;
          }
        }
        if (descriptor?.writable && Object.keys(value).length > 1) {
          replacements.set({ $ref: value.$ref }, { parent, key, original: value });
        }
      }
      pending.push([value, !inMap && schemaMaps.has(key), legacyChild]);
    }
  }
  for (const [reference, { parent, key, original }] of replacements) {
    if (!containers.has(original)) parent[key] = reference;
  }
  return external;
}

// Crawl the selected branch, keeping the rest of the document available for
// pointer lookup. An unrelated cycle or broken pointer must not affect this root.
const scopeToRoot = (pointer: string, options: ParserOptions, replacements: Replacements, schema: JSONSchema) => {
  // Parser 15 emits literal percent signs in paths and parser 16 escapes them.
  const paths = pointer.includes("%") ? [pointer, pointer.replaceAll("%", "%25")] : [pointer];
  const scope = (matcher: unknown) => (path: string, value?: unknown) => {
    const inBranch = paths.some(
      (target) => path === target || target.startsWith(path + "/") || path.startsWith(target + "/"),
    );
    if (!inBranch || isDataPath(path)) return true;
    if (typeof matcher !== "function") return false;
    // Give custom matchers the original occurrence, including any siblings.
    const original = value && typeof value === "object" ? replacements.get(value)?.original : undefined;
    return matcher(path, path === "#" ? schema : (original ?? value));
  };
  return {
    ...options,
    resolveExcludedPathMatcher: scope("resolveExcludedPathMatcher" in options && options.resolveExcludedPathMatcher),
    dereference: { ...options.dereference, excludedPathMatcher: scope(options.dereference?.excludedPathMatcher) },
  };
};

// Inspect own JSON Pointer tokens without following excluded or disabled references.
const lookupPointer = (document: JSONSchema, reference: string, containers?: WeakSet<object>) => {
  let value: unknown = document;
  for (const token of reference.split("/").slice(1)) {
    const key = token.replace(/~1/g, "/").replace(/~0/g, "~");
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)) {
      return undefined;
    }
    containers?.add(value);
    value = (value as Record<string, unknown>)[key];
  }
  return value;
};

const selectRoot = (document: JSONSchema, reference: string): InputSchema => {
  const value = lookupPointer(document, reference);
  if (value === undefined) throw new ReferenceError(`Missing $ref pointer "${reference}"`);
  if (typeof value !== "boolean" && (!value || typeof value !== "object" || Array.isArray(value))) {
    throw new TypeError(`Expected a schema object or boolean at "${reference}"`);
  }
  return value as InputSchema;
};

const replaceDocumentRoot = (root: unknown, document: object) => {
  const pending = [root];
  const visited = new WeakSet<object>();
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== "object" || visited.has(value)) {
      continue;
    }
    visited.add(value);
    for (const key of Object.keys(value)) {
      const object = value as Record<string, unknown>;
      if (object[key] === document) {
        object[key] = root;
      } else {
        pending.push(object[key]);
      }
    }
  }
};

export const dereferenceSchema = async (schema: JSONSchema, options: ParserOptions): Promise<InputSchema> => {
  const { $RefParser } = await import("@apidevtools/json-schema-ref-parser");
  const parser = new $RefParser();
  const legacy = isLegacyDialect(schema);
  const reference =
    legacy && Object.hasOwn(schema, "$ref") && typeof schema.$ref === "string" ? schema.$ref : undefined;
  const excluded = options.dereference?.excludedPathMatcher;
  if (typeof excluded === "function" && excluded("#", schema)) return schema;

  const replacements: Replacements = new Map();
  if (reference && !reference.startsWith("#")) {
    if (options.resolve?.external === false) return schema;
    const base =
      "id" in schema && schema.$schema?.includes("draft-04/") ? schema.id : "$id" in schema ? schema.$id : "";
    return parser.dereference(base || "", { $ref: reference }, scopeToRoot("#", options, replacements, schema));
  }

  // Keep the complete document available for pointer lookup without deleting
  // the caller's root $ref or merging ignored siblings into the selected schema.
  const pointer = reference && /^#(?:\/|%2f)/i.test(reference) ? decodeURIComponent(reference) : undefined;
  const document = pointer ? { ...schema } : schema;
  if (pointer) delete document.$ref;
  let resolved: JSONSchema;
  try {
    const ignoreSiblings = legacy && !options.dereference?.preservedProperties?.length;
    const external = prepareReferences(document, replacements, ignoreSiblings, pointer);
    const scoped = scopeToRoot(pointer ?? "#", options, replacements, schema);
    // Path-based external resolution revisits every occurrence of a shared
    // subtree. Avoid that pass entirely when all references are local.
    if (!external) scoped.resolve = { ...options.resolve, external: false };
    resolved = await parser.dereference(document, scoped);
  } finally {
    for (const [reference, { parent, key, original }] of replacements) {
      if (parent[key] === reference) parent[key] = original;
    }
  }
  if (!pointer) return resolved;
  const root = selectRoot(resolved, pointer);
  if (options.dereference?.circular === "ignore" && parser.$refs.circular) {
    // Unresolved circular pointers still need the source document and its definitions.
    resolved.$ref = reference;
    return resolved;
  }
  replaceDocumentRoot(root, resolved);
  return root;
};

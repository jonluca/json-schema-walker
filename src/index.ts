import type { JSONSchema, ParserOptions } from "@apidevtools/json-schema-ref-parser" with {
  "resolution-mode": "import",
};

import { dereferenceSchema } from "./dereference.js";

const cloneSchemaValue = <T>(value: T): T => {
  const clone = (globalThis as typeof globalThis & { structuredClone?: <U>(input: U) => U }).structuredClone;
  if (clone) {
    try {
      return clone(value);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }

  // Native cloning can exhaust the call stack on deeply nested JSON. Map iteration
  // also visits newly added entries, so each object is copied exactly once.
  const copies = new Map<ISubSchema, ISubSchema>();
  const copy = (item: unknown): unknown => {
    if (!item || typeof item !== "object") return item;
    if (!copies.has(item)) copies.set(item, Array.isArray(item) ? new Array(item.length) : {});
    return copies.get(item);
  };
  const root = copy(value);
  for (const [source, target] of copies) {
    for (const key of Object.keys(source)) {
      // Define own properties even when a schema names a property "__proto__".
      Object.defineProperty(target, key, {
        value: copy(source[key]),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }
  return root as T;
};

export type InputSchema = JSONSchema | boolean;

export type ProcessorFunction<T> = (schema: T | boolean) => void;

export type ProcessorFunctionInternal = (schema: ISubSchema, keyword: string | number) => void;

export type IVocabulary = Record<string, any>;
export type ISubSchema = Record<string, any>;
export interface Options {
  cloneSchema?: boolean;
  dereference?: boolean;
  dereferenceOptions?: ParserOptions | undefined;
}

export interface OptionsSync {
  cloneSchema?: boolean;
}

const isObject = (value: unknown): value is ISubSchema =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isSchema = (value: unknown): value is InputSchema => typeof value === "boolean" || isObject(value);

const prepareSchema = <T extends InputSchema>(schema: T, clone: boolean): T => {
  if (!isSchema(schema)) {
    throw new TypeError("Expected a schema object or boolean");
  }
  return clone ? cloneSchemaValue(schema) : schema;
};

type Children = (schema: ISubSchema, keyword: string | number) => Iterable<unknown>;
const children = Symbol("children");

function* subschemas(schema: ISubSchema, vocabulary: IVocabulary): Generator<unknown> {
  for (const keyword of Object.keys(schema)) {
    if (!Object.hasOwn(vocabulary, keyword) || !Object.hasOwn(schema, keyword)) continue;
    const processor = vocabulary[keyword];
    if (typeof processor !== "function") continue;
    const value = schema[keyword];
    if (value === null || (typeof value !== "object" && typeof value !== "boolean")) continue;
    if (processor[children]) {
      yield* processor[children](schema, keyword);
    } else {
      processor(schema, keyword);
    }
  }
}

function* objectOfSchemas(schema: ISubSchema, keyword: string | number) {
  const map = schema[keyword];
  if (!isObject(map)) return;
  for (const key of Object.keys(map)) {
    if (schema[keyword] !== map) return;
    if (Object.hasOwn(map, key)) yield map[key];
  }
}

function* arrayOfSchemas(schema: ISubSchema, keyword: string | number) {
  const list = schema[keyword];
  if (!Array.isArray(list)) return;
  for (let i = 0; i < list.length; i++) {
    if (schema[keyword] !== list) return;
    if (Object.hasOwn(list, i)) yield list[i];
  }
}

export class Walker<T extends InputSchema = InputSchema> {
  rootSchema!: T;
  vocabulary!: IVocabulary;
  vocabularies!: Record<string, IVocabulary>;
  walker!: ProcessorFunction<T>;
  private visitedSchemas?: WeakSet<object>;
  private loadVersion = 0;

  constructor() {
    this.initVocabulary();
  }

  loadSchema = async (schema: T, options?: Options) => {
    const version = ++this.loadVersion;
    const { cloneSchema = true, dereference = false, dereferenceOptions } = options || {};
    // Clone once here to retain sharing and cycles even with parser versions that
    // use JSON serialization for mutateInputSchema: false.
    const input = prepareSchema(
      schema,
      cloneSchema || (dereference && dereferenceOptions?.mutateInputSchema === false),
    );
    const root =
      dereference && typeof input === "object"
        ? await dereferenceSchema(input, { ...dereferenceOptions, mutateInputSchema: true })
        : input;
    // Only publish a successful load if no newer load has started.
    if (version === this.loadVersion) {
      this.rootSchema = root as T;
    }
  };

  loadSchemaSync = (schema: T, options?: OptionsSync) => {
    const { cloneSchema = true } = options || {};
    this.loadVersion++;
    this.rootSchema = prepareSchema(schema, cloneSchema);
  };

  walk = async (processor: ProcessorFunction<T>, vocabulary?: IVocabulary) => {
    this.walkSync(processor, vocabulary);
  };

  walkSync = (processor: ProcessorFunction<T>, vocabulary?: IVocabulary) => {
    if (!isSchema(this.rootSchema)) {
      throw new TypeError("Load a schema before walking");
    }

    const previous = { walker: this.walker, vocabulary: this.vocabulary, visitedSchemas: this.visitedSchemas };
    this.vocabulary = vocabulary ?? this.vocabularies.DRAFT_07;
    this.walker = processor;
    this.visitedSchemas = new WeakSet();
    try {
      this.visit([this.rootSchema]);
    } finally {
      // Restore an enclosing walk, including when a nested callback threw.
      this.visitedSchemas = previous.visitedSchemas;
      if (previous.visitedSchemas) {
        this.walker = previous.walker;
        this.vocabulary = previous.vocabulary;
      }
    }
  };

  private visit(schemas: Iterable<unknown>) {
    const visited = this.visitedSchemas;
    if (!visited) throw new Error("A vocabulary processor requires an active walk");

    // Resume each parent lazily, so callbacks can change unvisited children.
    const stack = [schemas[Symbol.iterator]()];
    while (stack.length) {
      const next = stack[stack.length - 1].next();
      if (next.done) {
        stack.pop();
        continue;
      }
      const schema: unknown = next.value;
      if (typeof schema === "boolean") {
        this.walker(schema);
      } else if (isObject(schema) && !visited.has(schema)) {
        visited.add(schema);
        this.walker(schema as T);
        stack.push(subschemas(schema, this.vocabulary));
      }
    }
  }

  // Built-ins expose their children to the iterative walk, but remain callable
  // directly by custom vocabulary processors.
  private processor(getChildren: Children): ProcessorFunctionInternal {
    const process: ProcessorFunctionInternal = (schema, keyword) => this.visit(getChildren(schema, keyword));
    return Object.assign(process, { [children]: getChildren });
  }

  private initVocabulary = () => {
    const single = this.processor((schema, keyword) => [schema[keyword]]);
    const map = this.processor(objectOfSchemas);
    const array = this.processor(arrayOfSchemas);
    const items = this.processor((schema, keyword) =>
      Array.isArray(schema[keyword]) ? arrayOfSchemas(schema, keyword) : [schema[keyword]],
    );
    const links = (vocabulary: IVocabulary) =>
      this.processor(function* (schema, keyword) {
        for (const link of arrayOfSchemas(schema, keyword)) {
          if (isObject(link)) yield* subschemas(link, vocabulary);
        }
      });

    const DRAFT_04 = {
      properties: map,
      patternProperties: map,
      definitions: map,
      additionalProperties: single,
      dependencies: map,
      items,
      additionalItems: single,
      allOf: array,
      anyOf: array,
      oneOf: array,
      not: single,
    };
    const DRAFT_04_HYPER_LDO = { schema: single, targetSchema: single };
    const DRAFT_04_HYPER = { ...DRAFT_04, links: links(DRAFT_04_HYPER_LDO) };

    const DRAFT_06 = { ...DRAFT_04, propertyNames: single, contains: single };
    const DRAFT_06_HYPER_LDO = { hrefSchema: single, targetSchema: single, submissionSchema: single };
    const DRAFT_06_HYPER = { ...DRAFT_06, links: links(DRAFT_06_HYPER_LDO) };

    const DRAFT_07 = { ...DRAFT_06, if: single, then: single, else: single };
    const DRAFT_07_HYPER_LDO = { ...DRAFT_06_HYPER_LDO, headerSchema: single };
    const DRAFT_07_HYPER = { ...DRAFT_07, links: links(DRAFT_07_HYPER_LDO) };

    const CLOUDFLARE_DOCA = { ...DRAFT_04, links: links({ ...DRAFT_04_HYPER_LDO, ...DRAFT_07_HYPER_LDO }) };
    this.vocabularies = {
      DRAFT_04,
      DRAFT_04_HYPER,
      DRAFT_04_HYPER_LDO,
      DRAFT_06,
      DRAFT_06_HYPER,
      DRAFT_06_HYPER_LDO,
      DRAFT_07,
      DRAFT_07_HYPER,
      DRAFT_07_HYPER_LDO,
      CLOUDFLARE_DOCA,
    } as const;
  };
}

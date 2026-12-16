import assert from "node:assert/strict";
import { test } from "node:test";
import walkerPackage from "../dist/index.js";

const { Walker } = walkerPackage;

test("legacy root pointers select schemas outside definitions, including booleans", async () => {
  const walker = new Walker();
  const target = { title: "selected", type: "integer" };
  await walker.loadSchema({ $ref: "#/allOf/0", title: "ignored", allOf: [target] }, { dereference: true });
  assert.deepEqual(walker.rootSchema, target);

  for (const value of [false, true]) {
    await walker.loadSchema({ $ref: "#/properties/item", properties: { item: value } }, { dereference: true });
    assert.equal(walker.rootSchema, value);
  }
});

test("Draft-07 Hyper-Schema root pointers honor escapes and ignore siblings", async () => {
  const walker = new Walker();
  const target = { title: "selected" };
  await walker.loadSchema(
    {
      $schema: "http://json-schema.org/draft-07/hyper-schema#",
      $ref: "#/definitions/user~1key~0name",
      title: "ignored",
      definitions: { "user/key~name": target },
    },
    { dereference: true },
  );
  assert.deepEqual(walker.rootSchema, target);
});

test("selecting a legacy root preserves a disabled external reference", async () => {
  const walker = new Walker();
  const target = { $ref: "unresolved.json" };
  await walker.loadSchema(
    { $ref: "#/definitions/item", definitions: { item: target } },
    { dereference: true, dereferenceOptions: { resolve: { external: false } } },
  );
  assert.deepEqual(walker.rootSchema, target);
});

test("excluding the root from dereferencing keeps the entire input document", async () => {
  const walker = new Walker();
  const input = { $ref: "#/definitions/item", definitions: { item: { type: "string" } } };
  await walker.loadSchema(input, {
    dereference: true,
    dereferenceOptions: { dereference: { excludedPathMatcher: (path) => path === "#" } },
  });
  assert.deepEqual(walker.rootSchema, input);
});

test("a failed dereference leaves the previous root intact", async () => {
  const walker = new Walker();
  walker.loadSchemaSync({ title: "last good schema" });
  const previous = walker.rootSchema;
  await assert.rejects(walker.loadSchema({ items: { $ref: "#/missing" } }, { dereference: true }), /missing/);
  assert.equal(walker.rootSchema, previous);
});

test("an overlapping synchronous load cannot change the input to a pending load", async () => {
  const walker = new Walker();
  const pending = walker.loadSchema({ items: { $ref: "#/missing" } }, { dereference: true });
  walker.loadSchemaSync({ title: "newer" });
  await assert.rejects(pending, /missing/);
  assert.deepEqual(walker.rootSchema, { title: "newer" });
});

test("a completed dereference cannot overwrite a newer synchronous load", async () => {
  const walker = new Walker();
  const newer = { title: "newer" };
  await walker.loadSchema(
    { items: { $ref: "#/definitions/item" }, definitions: { item: { type: "string" } } },
    {
      dereference: true,
      dereferenceOptions: { dereference: { onDereference: () => walker.loadSchemaSync(newer) } },
    },
  );
  assert.deepEqual(walker.rootSchema, newer);
});

test("unrelated errors and cycles do not change the selected legacy root", async () => {
  const walker = new Walker();
  for (const circular of ["ignore", false, true]) {
    const input = {
      $ref: "#/definitions/chosen",
      definitions: {
        chosen: { properties: { other: { $ref: "#/properties/other" } } },
        cycle: { $ref: "#/definitions/cycle" },
        broken: { $ref: "#/missing" },
      },
      properties: { other: { type: "integer" } },
    };
    await walker.loadSchema(input, { dereference: true, dereferenceOptions: { dereference: { circular } } });
    assert.deepEqual(walker.rootSchema, { properties: { other: { type: "integer" } } });
  }
});

test("legacy root pointers are decoded once and must select a schema through own properties", async () => {
  const walker = new Walker();
  await walker.loadSchema(
    { $ref: "#%2Fdefinitions/a%20b%25", definitions: { "a b%": { not: { $ref: "#/other" } } }, other: false },
    { dereference: true },
  );
  assert.deepEqual(walker.rootSchema, { not: false });
  for (const name of ["constructor", "__proto__", "missing", "number", "array"]) {
    const input = { $ref: "#/definitions/" + name, definitions: { number: 1, array: [] } };
    await assert.rejects(walker.loadSchema(input, { dereference: true }), /#\/definitions/);
  }
});

test("external Draft-07 root references use the document base without merging siblings", async () => {
  const walker = new Walker();
  const input = {
    $schema: "http://json-schema.org/draft-07/schema#",
    $id: "https://example.org/schemas/root.json",
    $ref: "child.json",
    title: "ignored",
  };
  await walker.loadSchema(input, {
    dereference: true,
    dereferenceOptions: {
      resolve: {
        file: false,
        http: false,
        child: {
          order: 1,
          canRead: () => true,
          read: (file) => ({ title: file.url }),
        },
      },
    },
  });
  assert.deepEqual(walker.rootSchema, { title: "https://example.org/schemas/child.json" });

  await walker.loadSchema(input, { dereference: true, dereferenceOptions: { resolve: { external: false } } });
  assert.deepEqual(walker.rootSchema, input);
});

test("non-mutating dereference keeps pre-existing cycles and shared objects intact", async () => {
  const walker = new Walker();
  const shared = { title: "shared" };
  const input = { properties: { a: shared, b: shared }, items: { $ref: "#/properties/a" } };
  shared.not = input;
  await walker.loadSchema(input, {
    cloneSchema: false,
    dereference: true,
    dereferenceOptions: { mutateInputSchema: false },
  });
  const root = walker.rootSchema;
  assert.notEqual(root, input);
  assert.equal(root.properties.a, root.properties.b);
  assert.equal(root.items, root.properties.a);
  assert.equal(root.items.not, root);
  assert.deepEqual(input.items, { $ref: "#/properties/a" });
});

test("nested legacy references ignore siblings without changing modern references", async () => {
  for (const draft of ["draft-07", "draft/2020-12"]) {
    const walker = new Walker();
    const input = {
      $schema: `https://json-schema.org/${draft}/schema`,
      properties: { a: { $ref: "#/definitions/actual", minLength: 23 } },
      definitions: { actual: { type: "string" } },
    };
    await walker.loadSchema(input, { dereference: true });
    const root = walker.rootSchema;
    if (draft === "draft-07") {
      assert.equal(root.properties.a, root.definitions.actual);
      assert.deepEqual(root.properties.a, { type: "string" });
    } else {
      assert.equal(root.properties.a.minLength, 23);
    }
    assert.equal(input.properties.a.minLength, 23);
  }
});

test("literal data containing $ref stays intact, including beneath a property named like a keyword", async () => {
  const data = { $ref: "#/missing" };
  const input = {
    properties: {
      default: { $ref: "#/definitions/target" },
      enum: { const: data },
      properties: { default: data, enum: [data], examples: [data] },
    },
    definitions: { target: { title: "resolved" } },
  };
  const walker = new Walker();
  await walker.loadSchema(input, { dereference: true });
  assert.equal(walker.rootSchema.properties.default.title, "resolved");
  assert.deepEqual(walker.rootSchema.properties.enum, input.properties.enum);
  assert.deepEqual(walker.rootSchema.properties.properties, input.properties.properties);
});

test("excluded and failed legacy references keep the caller's original object and siblings", async () => {
  const walker = new Walker();
  const reference = { $ref: "#/missing", title: "leave alone" };
  const input = { items: reference };
  const options = { cloneSchema: false, dereference: true };
  await walker.loadSchema(input, {
    ...options,
    dereferenceOptions: {
      dereference: {
        excludedPathMatcher(path, value) {
          if (path !== "#/items") return false;
          // Parser 15 passes the path only. Later versions also pass the value.
          if (value !== undefined) assert.equal(value, reference);
          return true;
        },
      },
    },
  });
  assert.equal(input.items, reference);
  await assert.rejects(walker.loadSchema(input, options), /missing/);
  assert.equal(input.items, reference);
});

test("pointers can target definitions next to a nested legacy reference", async () => {
  const walker = new Walker();
  await walker.loadSchema(
    {
      items: { $ref: "#/items/definitions/x", definitions: { x: { type: "integer" } } },
      not: { $ref: "#/items/definitions/x" },
    },
    { dereference: true },
  );
  assert.equal(walker.rootSchema.items.type, "integer");
  assert.equal(walker.rootSchema.not.type, "integer");
});

test("shared local schemas do not trigger external resolution for literal example data", async () => {
  const walker = new Walker();
  let reads = 0;
  let input = { examples: [{ $ref: "literal.json" }] };
  for (let i = 0; i < 12; i++) input = { properties: { first: input, second: input } };
  await walker.loadSchema(input, {
    dereference: true,
    dereferenceOptions: {
      resolve: {
        file: false,
        http: false,
        fixture: {
          canRead: () => true,
          read: () => {
            reads++;
            return {};
          },
        },
      },
    },
  });
  let visits = 0;
  walker.walkSync(() => visits++);
  assert.equal(visits, 13);
  assert.equal(reads, 0);
});

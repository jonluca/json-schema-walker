import assert from "node:assert/strict";
import { test } from "node:test";
import walkerPackage from "../dist/index.js";

const { Walker } = walkerPackage;

test("both APIs handle deeply nested shared and circular schemas", async () => {
  const root = {};
  let tail = root;
  const depth = 10000;
  for (let i = 0; i < depth; i++) {
    tail.not = {};
    tail = tail.not;
  }
  tail.items = root;
  root.allOf = [tail, false];
  for (const cloneSchema of [true, false]) {
    const walker = new Walker();
    if (cloneSchema) {
      await walker.loadSchema(root);
      assert.notEqual(walker.rootSchema, root);
    } else {
      walker.loadSchemaSync(root, { cloneSchema });
      assert.equal(walker.rootSchema, root);
    }
    const visited = [];
    if (cloneSchema) {
      await walker.walk((node) => visited.push(node));
    } else {
      walker.walkSync((node) => visited.push(node));
    }
    assert.equal(visited.length, depth + 2);
    assert.equal(visited[depth].items, walker.rootSchema);
    assert.equal(visited[depth], walker.rootSchema.allOf[0]);
    assert.equal(visited.at(-1), false);
  }
});

test("nested walks have independent callbacks, visited objects and vocabularies, even after an error", async () => {
  const walker = new Walker();
  walker.loadSchemaSync({ title: "root", items: { title: "item" }, if: { title: "condition" } });
  const outer = [];
  const inner = [];
  await walker.walk((node) => {
    outer.push(node.title);
    if (node.title === "item") {
      walker.walkSync((child) => inner.push(child.title), walker.vocabularies.DRAFT_04);
      assert.throws(
        () =>
          walker.walkSync(() => {
            throw new Error("inner walk");
          }),
        /inner walk/,
      );
    }
  });
  assert.deepEqual(outer, ["root", "item", "condition"]);
  assert.deepEqual(inner, ["root", "item"]);
});

test("visits only schema locations in well-formed containers and skips inherited array entries", () => {
  const walker = new Walker();
  const items = new Array(2);
  items[1] = { title: "item" };
  Object.setPrototypeOf(items, [{ title: "inherited" }]);
  walker.loadSchemaSync(
    {
      properties: [false],
      definitions: [true],
      patternProperties: [{}],
      dependencies: [{}],
      allOf: { invalid: true },
      items,
    },
    { cloneSchema: false },
  );
  const visited = [];
  walker.walkSync((node) => visited.push(node.title));
  assert.deepEqual(visited, [undefined, "item"]);
});

test("built-in vocabularies can be reused across instances and extended with custom processors", () => {
  const walker = new Walker();
  const other = new Walker();
  walker.loadSchemaSync({
    links: [{ targetSchema: { title: "target", extra: { title: "nested" } } }],
    custom: { title: "custom" },
  });
  const visited = [];
  walker.walkSync((node) => visited.push(node.title), {
    ...other.vocabularies.DRAFT_07_HYPER,
    extra: other.vocabularies.DRAFT_07.not,
    custom: (schema, key) => walker.vocabularies.DRAFT_07.not(schema, key),
  });
  assert.deepEqual(visited, [undefined, "target", "nested", "custom"]);
});

test("callbacks see a depth-first walk and can change or remove pending children", () => {
  const walker = new Walker();
  walker.loadSchemaSync({
    title: "root",
    properties: { a: { title: "a" }, b: { title: "b" } },
    allOf: [{ title: "first" }, { title: "second" }],
    items: { title: "old" },
  });
  const visited = [];
  walker.walkSync((node) => {
    visited.push(node.title);
    if (node.title === "a") {
      node.not = { title: "added" };
      walker.rootSchema.properties.b = { title: "replacement" };
    } else if (node.title === "first") {
      delete walker.rootSchema.allOf;
      delete walker.rootSchema.items;
    }
  });
  assert.deepEqual(visited, ["root", "a", "added", "replacement", "first"]);
});

test("walking without a schema and invalid roots fail before invoking a callback", async () => {
  const walker = new Walker();
  let calls = 0;
  assert.throws(() => walker.walkSync(() => calls++), /load/i);
  await assert.rejects(
    walker.walk(() => calls++),
    /load/i,
  );
  assert.equal(calls, 0);
  for (const invalid of [null, undefined, 0, "schema", []]) {
    assert.throws(() => walker.loadSchemaSync(invalid), TypeError);
    await assert.rejects(walker.loadSchema(invalid), TypeError);
  }
});

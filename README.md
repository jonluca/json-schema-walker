# JSON Schema Walker

Loosely based on [CloudFlare's json schema tools](https://github.com/cloudflare/json-schema-tools/tree/master/workspaces/json-schema-walker)

A system that visits schemas in a JSON Schema document and makes callbacks before visiting each schema's subschemas.

Requires Node.js 22.19.0 or later.

## Usage

```typescript
import { Walker } from "json-schema-walker";

const walker = new Walker();
await walker.loadSchema(
  {
    properties: { name: { $ref: "#/definitions/name" }, forbidden: false },
    definitions: { name: { title: "Name" } },
  },
  { dereference: true },
);

await walker.walk((schema) => {
  if (typeof schema === "object" && schema.title) {
    schema.title = schema.title.toUpperCase();
  }
});
const updatedSchema = walker.rootSchema;
```

Both loading methods clone the input by default. Set `cloneSchema: false` to work on the input directly.
A failed load leaves the previous root selected. If loads overlap, only the most recently started load can replace it.

Both walking methods run callbacks synchronously, visiting each parent before its children. Each walk visits a shared
or circular object once and visits booleans at each schema location. Even with an explicit object type such as
`Walker<JSONSchema7>`, check for booleans before modifying a node.

The second argument to `walk` and `walkSync` defaults to `walker.vocabularies.DRAFT_07`.
Pass a different vocabulary, such as `walker.vocabularies.DRAFT_07_HYPER`, to visit other schema keywords.

## Circular references

Set `dereference: true` to resolve references during loading. To keep circular references as pointers
and resolve the others, use the following options.

```json
{
  "dereference": true,
  "dereferenceOptions": {
    "dereference": {
      "circular": "ignore"
    }
  }
}
```

## Synchronous API

`loadSchemaSync` leaves `$ref` pointers in place. You can also use `walkSync` after an asynchronous
`loadSchema` has finished resolving references.

```typescript
import { Walker } from "json-schema-walker";

const walker = new Walker();
walker.loadSchemaSync({ items: { title: "Item" } });
walker.walkSync((schema) => {
  if (typeof schema === "object") {
    schema.description = "Visited";
  }
});
const updatedSchema = walker.rootSchema;
```

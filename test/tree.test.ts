import { describe, expect, it } from "vitest";
import {
  buildSchemaGraph,
  canExpand,
  defaultExpanded,
  describeType,
  expandContains,
  expandUsedBy,
  fieldsOf,
  flattenTree,
  openLevels,
  operationSlots,
  treeAsText,
  treeRoot,
  type FieldTreeNode,
  type TreeDirection,
  type TreeNode,
} from "../src/index.js";

const LINKS = `
openapi: 3.1.0
info: { title: Links, version: 1.0.0 }
paths:
  /pets/{petId}:
    parameters:
      - $ref: '#/components/parameters/PetId'
    get:
      responses:
        '200': { $ref: '#/components/responses/PetResponse' }
        '404':
          description: Not found
          content:
            application/problem+json:
              schema: { $ref: '#/components/schemas/Problem' }
    put:
      requestBody: { $ref: '#/components/requestBodies/PetBody' }
      responses:
        '204': { description: Saved }
components:
  parameters:
    PetId:
      name: petId
      in: path
      required: true
      schema: { $ref: '#/components/schemas/PetId' }
  requestBodies:
    PetBody:
      required: true
      content:
        application/json:
          schema: { $ref: '#/components/schemas/Pet' }
  responses:
    PetResponse:
      description: A pet
      content:
        application/json:
          schema: { $ref: '#/components/schemas/Pet' }
  schemas:
    PetId: { type: string, format: uuid }
    Status: { type: string, enum: [available, pending, sold] }
    Animal:
      type: object
      required: [name]
      properties:
        name: { type: string, description: "What it answers to. Usually." }
        status: { $ref: '#/components/schemas/Status' }
    Pet:
      allOf:
        - $ref: '#/components/schemas/Animal'
        - type: object
          required: [id]
          properties:
            id: { $ref: '#/components/schemas/PetId' }
            tags:
              type: array
              items: { $ref: '#/components/schemas/Tag' }
            labels:
              type: object
              additionalProperties: { $ref: '#/components/schemas/Tag' }
            owner:
              anyOf:
                - $ref: '#/components/schemas/Owner'
                - type: 'null'
            payment:
              oneOf:
                - $ref: '#/components/schemas/Card'
                - $ref: '#/components/schemas/BankAccount'
            address:
              type: object
              properties:
                city: { type: string }
                geo: { $ref: '#/components/schemas/Geo' }
    Tag:
      type: object
      properties:
        label: { type: string }
    Owner:
      type: object
      properties:
        name: { type: string }
        pets:
          type: array
          items: { $ref: '#/components/schemas/Pet' }
    Card:
      type: object
      properties: { last4: { type: string } }
    BankAccount:
      type: object
      properties: { iban: { type: string } }
    Geo:
      type: object
      properties: { lat: { type: number }, lng: { type: number } }
    Problem:
      type: object
      properties: { title: { type: string } }
    Payment:
      oneOf:
        - $ref: '#/components/schemas/Card'
        - $ref: '#/components/schemas/BankAccount'
`;

/** Studio's bundled sample, cut down to what the tree needs. */
const ORDERS = `
openapi: 3.0.3
info: { title: Orders API (sample), version: 1.4.0 }
paths:
  /orders/{orderId}:
    get:
      summary: Get one order
      parameters:
        - name: orderId
          in: path
          required: true
          schema: { type: string, format: uuid }
      responses:
        '200':
          description: The order
          content:
            application/json:
              schema: { $ref: '#/components/schemas/Order' }
        '404': { $ref: '#/components/responses/Problem' }
  /customers/{customerId}:
    get:
      responses:
        '200':
          description: The customer
          content:
            application/json:
              schema: { $ref: '#/components/schemas/Customer' }
components:
  responses:
    Problem:
      description: Something went wrong
      content:
        application/json:
          schema: { $ref: '#/components/schemas/Problem' }
  schemas:
    Order:
      type: object
      description: A customer's order.
      required: [id, status, customer, lineItems]
      properties:
        id: { type: string, format: uuid }
        status: { type: string, enum: [pending, paid, shipped, cancelled] }
        customer: { $ref: '#/components/schemas/Customer' }
        lineItems:
          type: array
          items: { $ref: '#/components/schemas/LineItem' }
        shippingAddress: { $ref: '#/components/schemas/Address' }
    LineItem:
      type: object
      required: [sku, unitPrice]
      properties:
        sku: { type: string }
        unitPrice: { $ref: '#/components/schemas/Money' }
    Customer:
      type: object
      required: [id]
      properties:
        id: { type: string }
        billingAddress: { $ref: '#/components/schemas/Address' }
        recentOrders:
          type: array
          items: { $ref: '#/components/schemas/Order' }
    Address:
      type: object
      properties:
        line1: { type: string }
    Money:
      type: object
      properties:
        amount: { type: integer }
        currency: { type: string, enum: [USD, EUR, GBP] }
    Problem:
      type: object
      properties:
        title: { type: string }
`;

const rowsOf = (spec: string | object, id: string, direction: TreeDirection, levels = 0) => {
  const graph = buildSchemaGraph(spec);
  const root = treeRoot(graph, id)!;
  const cache = new Map<string, TreeNode[]>();
  let expanded = defaultExpanded(graph, root, direction);
  if (levels > 0) expanded = openLevels(graph, root, { direction, expanded, cache }, levels);
  return { graph, root, rows: flattenTree(graph, root, { direction, expanded, cache }) };
};

const text = (spec: string | object, id: string, direction: TreeDirection, levels = 0) =>
  treeAsText(rowsOf(spec, id, direction, levels).rows, direction);

describe("SchemaNode.links", () => {
  const graph = buildSchemaGraph(LINKS);
  const links = (id: string) => graph.schemas.find((s) => s.id === id)!.links;

  it("names the field behind each reference: arrays, maps, inline objects", () => {
    expect(links("Pet")).toEqual(
      expect.arrayContaining([
        { field: "tags[]", to: "Tag" },
        { field: "labels{}", to: "Tag" },
        { field: "address.geo", to: "Geo" },
        { field: "id", to: "PetId" },
      ]),
    );
  });

  it("marks allOf inheritance as (extends)", () => {
    expect(links("Pet")).toContainEqual({ field: "(extends)", to: "Animal", via: "allOf" });
  });

  it("drops the composition from a nullable anyOf wrapper", () => {
    expect(links("Pet")).toContainEqual({ field: "owner", to: "Owner" });
  });

  it("keeps a real oneOf choice with its number of alternatives", () => {
    expect(links("Pet")).toContainEqual({ field: "payment", to: "Card", via: "oneOf", alternatives: 2 });
    expect(links("Pet")).toContainEqual({ field: "payment", to: "BankAccount", via: "oneOf", alternatives: 2 });
    expect(links("Payment")).toContainEqual({ field: "(one of)", to: "Card", via: "oneOf", alternatives: 2 });
  });

  it("lists links in document order, once each", () => {
    expect(links("Owner")).toEqual([{ field: "pets[]", to: "Pet" }]);
  });

  it("ignores references inside examples and to schemas the document doesn't define", () => {
    const g = buildSchemaGraph({
      openapi: "3.1.0",
      components: {
        schemas: {
          A: {
            type: "object",
            properties: { b: { $ref: "#/components/schemas/Missing" } },
            example: { $ref: "#/components/schemas/B" },
          },
          B: { type: "object" },
        },
      },
    });
    expect(g.schemas.find((s) => s.id === "A")!.links).toEqual([]);
  });

  it("decodes escaped names", () => {
    const g = buildSchemaGraph({
      openapi: "3.1.0",
      components: {
        schemas: {
          A: { type: "object", properties: { b: { $ref: "#/components/schemas/a~1b" } } },
          "a/b": { type: "object" },
        },
      },
    });
    expect(g.schemas.find((s) => s.id === "A")!.links).toEqual([{ field: "b", to: "a/b" }]);
  });
});

describe("operation usage", () => {
  const graph = buildSchemaGraph(LINKS);
  const usage = (id: string) => graph.schemas.find((s) => s.id === id)!.operationUsage;

  it("follows refs through components/responses, requestBodies and parameters", () => {
    expect(usage("Pet")).toEqual([
      { operation: "GET /pets/{petId}", roles: ["response 200"] },
      { operation: "PUT /pets/{petId}", roles: ["request"] },
    ]);
    expect(usage("PetId")).toEqual([
      { operation: "GET /pets/{petId}", roles: ["parameter"] },
      { operation: "PUT /pets/{petId}", roles: ["parameter"] },
    ]);
    expect(usage("Problem")).toEqual([{ operation: "GET /pets/{petId}", roles: ["response 404"] }]);
  });

  it("counts only operations that name the schema directly", () => {
    expect(usage("Tag")).toEqual([]);
  });
});

describe("describeType and fieldsOf", () => {
  const graph = buildSchemaGraph(LINKS);
  const field = (owner: string, name: string) => fieldsOf(graph, owner).find((f) => f.name === name)!;

  it("unwraps arrays, maps and nullable wrappers", () => {
    expect(describeType(graph, field("Pet", "tags").schema)).toEqual({ type: "Tag[]", targets: ["Tag"] });
    expect(describeType(graph, field("Pet", "labels").schema)).toEqual({ type: "Tag{}", targets: ["Tag"] });
    expect(describeType(graph, field("Pet", "owner").schema)).toEqual({ type: "Owner", targets: ["Owner"] });
  });

  it("prints a real choice and keeps every member", () => {
    expect(describeType(graph, field("Pet", "payment").schema)).toEqual({
      type: "(Card | BankAccount)",
      targets: ["Card", "BankAccount"],
      choice: true,
    });
  });

  it("prints a simple schema as the type it stands for", () => {
    expect(describeType(graph, field("Animal", "status").schema)).toEqual({
      type: '"available" | "pending" | "sold"',
      targets: [],
      named: "Status",
      values: ["available", "pending", "sold"],
    });
    expect(describeType(graph, field("Pet", "id").schema)).toMatchObject({ type: "string (uuid)", named: "PetId" });
  });

  it("prints long enums by count and short ones inline", () => {
    const g = buildSchemaGraph({ openapi: "3.1.0" });
    expect(describeType(g, { enum: ["a", "b", "c", "d", "e"] })).toMatchObject({ type: "enum (5)", values: ["a", "b", "c", "d", "e"] });
    expect(describeType(g, { enum: ["a", "b"] }).type).toBe('"a" | "b"');
  });

  it("treats Stripe's empty-string unset member like null", () => {
    const g = buildSchemaGraph({ openapi: "3.1.0" });
    expect(describeType(g, { anyOf: [{ type: "integer" }, { type: "string", enum: [""] }] }).type).toBe("integer");
  });

  it("includes allOf members' fields, saying where they come from", () => {
    const fields = fieldsOf(graph, "Pet");
    expect(fields.map((f) => f.name)).toEqual(["name", "status", "id", "tags", "labels", "owner", "payment", "address"]);
    expect(field("Pet", "name")).toMatchObject({ required: true, inherited: "Animal" });
    expect(field("Pet", "id")).toMatchObject({ required: true });
    expect(field("Pet", "id").inherited).toBeUndefined();
  });

  it("survives an allOf loop", () => {
    const g = buildSchemaGraph({
      openapi: "3.1.0",
      components: {
        schemas: {
          A: { allOf: [{ $ref: "#/components/schemas/B" }], properties: { a: { type: "string" } } },
          B: { allOf: [{ $ref: "#/components/schemas/A" }], properties: { b: { type: "string" } } },
        },
      },
    });
    expect(fieldsOf(g, "A").map((f) => f.name)).toEqual(["a", "b"]);
  });
});

describe("operation slots", () => {
  it("lists parameters by location, the body by media type, and each response", () => {
    const graph = buildSchemaGraph(LINKS);
    expect(operationSlots(graph, "put /pets/{petId}").map((s) => [s.name, s.slot])).toEqual([
      ["petId", { kind: "parameter", in: "path" }],
      ["body", { kind: "request", media: "application/json" }],
      ["204", { kind: "response", status: "204", media: undefined }],
    ]);
  });

  it("prefers a JSON media type and falls back to the first", () => {
    const graph = buildSchemaGraph({
      openapi: "3.1.0",
      paths: {
        "/charges": {
          post: {
            requestBody: {
              content: { "application/x-www-form-urlencoded": { schema: { type: "object", properties: { amount: { type: "integer" } } } } },
            },
            responses: {},
          },
        },
      },
    });
    expect(operationSlots(graph, "POST /charges")[0]!.slot).toEqual({ kind: "request", media: "application/x-www-form-urlencoded" });
  });
});

describe("Contains", () => {
  it("reads an operation: parameters, the 200 open, the 404 closed", () => {
    expect(text(ORDERS, "GET /orders/{orderId}", "contains")).toBe(
      [
        "GET /orders/{orderId}  (Get one order)",
        "├─ path parameter orderId: string (uuid)",
        "├─ response 200: Order",
        "│  ├─ id: string (uuid)",
        '│  ├─ status: "pending" | "paid" | "shipped" | "cancelled"',
        "│  ├─ customer: Customer",
        "│  ├─ lineItems: LineItem[]",
        "│  └─ shippingAddress?: Address",
        "└─ response 404: Problem",
        "",
      ].join("\n"),
    );
  });

  it("opens nested schemas in place: lineItems[] → LineItem → unitPrice: Money", () => {
    const out = text(ORDERS, "GET /orders/{orderId}", "contains", 3);
    expect(out).toContain("│  ├─ lineItems: LineItem[]\n│  │  ├─ sku: string\n│  │  └─ unitPrice: Money");
  });

  it("stops a cycle at the schema already on the path", () => {
    const out = text(ORDERS, "Order", "contains", 3);
    expect(out).toContain("recentOrders?: Order[]  ↺ cycle · the root");
  });

  it("shows a schema open elsewhere as ↑ above instead of opening it again", () => {
    const out = text(ORDERS, "Order", "contains", 3);
    // customer comes before shippingAddress, so Address opens under billingAddress first.
    expect(out).toContain("billingAddress?: Address\n");
    expect(out).toContain("shippingAddress?: Address  ↑ above");
  });

  it("opens a real choice into one row per variant", () => {
    const { graph, rows } = rowsOf(LINKS, "Pet", "contains");
    const payment = rows.find((r) => r.node.kind === "field" && r.node.name === "payment")!;
    expect(expandContains(graph, payment.node).map((n) => [n.kind, n.kind === "schema" ? n.variant : undefined, "id" in n ? n.id : ""])).toEqual([
      ["schema", true, "Card"],
      ["schema", true, "BankAccount"],
    ]);
  });

  it("does not offer to open simple schemas", () => {
    const { graph, rows } = rowsOf(LINKS, "Animal", "contains");
    const status = rows.find((r) => r.node.kind === "field" && r.node.name === "status")!;
    expect(canExpand(graph, status.node, "contains")).toBe(false);
    expect((status.node as FieldTreeNode).type).toBe('"available" | "pending" | "sold"');
  });

  it("opens a choice schema with no fields into its variants", () => {
    expect(text(LINKS, "Payment", "contains")).toBe("Payment\n├─ one of Card\n└─ one of BankAccount\n");
  });

  it("opens an inline object in place", () => {
    expect(text(LINKS, "Pet", "contains", 2)).toContain("address?: object\n   ├─ city?: string\n   └─ geo?: Geo");
  });
});

describe("Used by", () => {
  it("walks up to the operations, with their roles", () => {
    expect(text(ORDERS, "Money", "usedBy", 3)).toBe(
      [
        "Money",
        "└─ LineItem.unitPrice",
        "   └─ Order.lineItems[]",
        "      ├─ Customer.recentOrders[]",
        "      └─ GET /orders/{orderId}  [response 200]",
        "",
      ].join("\n"),
    );
  });

  it("stops a cycle on the way up", () => {
    const out = text(ORDERS, "Order", "usedBy", 3);
    expect(out).toContain("Customer.recentOrders[]");
    expect(out).toContain("Order.customer  ↺ cycle · the root");
  });

  it("sorts parents by name and pages them 40 at a time", () => {
    const schemas: Record<string, unknown> = { Hub: { type: "object", properties: { id: { type: "string" } } } };
    for (let i = 0; i < 95; i += 1) {
      schemas[`S${String(i).padStart(3, "0")}`] = { type: "object", properties: { hub: { $ref: "#/components/schemas/Hub" } } };
    }
    const spec = { openapi: "3.1.0", components: { schemas } };
    const graph = buildSchemaGraph(spec);
    const root = treeRoot(graph, "Hub")!;
    const rows = flattenTree(graph, root, { direction: "usedBy", expanded: new Set(["root"]) });
    expect(rows).toHaveLength(1 + 40 + 1);
    expect(rows[1]!.node).toMatchObject({ id: "S000", field: "hub" });
    expect(rows.at(-1)!.more).toEqual({ parentKey: "root", count: 55 });
    const more = flattenTree(graph, root, { direction: "usedBy", expanded: new Set(["root"]), limits: new Map([["root", 80]]) });
    expect(more.at(-1)!.more).toEqual({ parentKey: "root", count: 15 });
  });

  it("lists the variants a schema is one of", () => {
    expect(expandUsedBy(buildSchemaGraph(LINKS), { kind: "schema", id: "Card", path: ["Card"] })).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "Payment", field: "(one of)", via: "oneOf" })]),
    );
  });
});

describe("a long loop stays finite", () => {
  // Stripe has a 97-schema loop. Build one and open the tree deep in both directions.
  const schemas: Record<string, unknown> = {};
  for (let i = 0; i < 97; i += 1) {
    schemas[`L${i}`] = {
      type: "object",
      properties: {
        next: { $ref: `#/components/schemas/L${(i + 1) % 97}` },
        skip: { $ref: `#/components/schemas/L${(i + 7) % 97}` },
      },
    };
  }
  const spec = { openapi: "3.1.0", components: { schemas } };

  it.each(["contains", "usedBy"] as const)("%s, opened 12 levels", (direction) => {
    const started = performance.now();
    const { rows } = rowsOf(spec, "L0", direction, 12);
    expect(rows.length).toBeGreaterThan(12);
    expect(performance.now() - started).toBeLessThan(2000);
    // Every path is finite: no row is deeper than the loop is long.
    expect(Math.max(...rows.map((r) => r.depth))).toBeLessThanOrEqual(12);
  });
});

describe("openLevels and defaultExpanded", () => {
  it("opens the request body and success responses of an operation", () => {
    const graph = buildSchemaGraph(LINKS);
    const root = treeRoot(graph, "PUT /pets/{petId}")!;
    const rows = flattenTree(graph, root, { direction: "contains", expanded: defaultExpanded(graph, root, "contains") });
    const body = rows.find((r) => r.node.kind === "field" && r.node.name === "body")!;
    expect(body.open).toBe(true);
  });

  it("an operation root always reads as Contains", () => {
    expect(text(ORDERS, "GET /orders/{orderId}", "usedBy")).toBe(text(ORDERS, "GET /orders/{orderId}", "contains"));
  });

  it("returns nothing for an id the document doesn't have", () => {
    expect(treeRoot(buildSchemaGraph(ORDERS), "Nope")).toBeUndefined();
  });
});

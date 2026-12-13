/**
 * The tree's markup, rendered on the server: no DOM in this suite, but the
 * initial render is enough to check the ARIA tree structure and the default
 * open rows. Interaction is checked in a host before release.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SchemaTreeView } from "../src/react/SchemaTreeView.js";

const SPEC = `
openapi: 3.0.3
info: { title: Orders, version: 1.0.0 }
paths:
  /orders/{orderId}:
    get:
      parameters:
        - { name: orderId, in: path, required: true, schema: { type: string } }
      responses:
        '200':
          description: The order
          content:
            application/json:
              schema: { $ref: '#/components/schemas/Order' }
components:
  schemas:
    Order:
      type: object
      required: [id]
      properties:
        id: { type: string }
        customer: { $ref: '#/components/schemas/Customer' }
    Customer:
      type: object
      properties:
        recentOrders: { type: array, items: { $ref: '#/components/schemas/Order' } }
`;

const render = (props: Record<string, unknown>) => {
  // useLayoutEffect does nothing on the server and React says so; that is expected here.
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    return renderToStaticMarkup(createElement(SchemaTreeView, { spec: SPEC, ...props }));
  } finally {
    quiet.mockRestore();
  }
};

describe("SchemaTreeView markup", () => {
  it("is a tree of treeitems with levels and expanded state", () => {
    const html = render({ focus: "GET /orders/{orderId}" });
    expect(html).toContain('role="tree"');
    expect(html.match(/role="treeitem"/g)).toHaveLength(5); // root, orderId, 200, id, customer
    expect(html).toContain('aria-level="1"');
    expect(html).toContain('aria-level="3"');
    expect(html).toMatch(/aria-level="2"[^>]*aria-expanded="true"/);
    expect(html).toContain('aria-label="What GET /orders/{orderId} sends and returns"');
  });

  it("points aria-activedescendant at the selected row", () => {
    const html = render({ focus: "Order" });
    const active = /aria-activedescendant="([^"]+)"/.exec(html)![1];
    expect(html).toContain(`id="${active}"`);
    expect(html).toMatch(new RegExp(`id="${active}"[^>]*aria-selected="true"`));
  });

  it("says when the focus isn't in the spec", () => {
    expect(render({ focus: "Nope" })).toContain("Nothing called Nope in this spec.");
  });

  it("reads Used by when asked", () => {
    const html = render({ focus: "Customer", direction: "usedBy" });
    expect(html).toContain('aria-label="Where Customer is used"');
    expect(html).toContain(">customer<");
  });
});

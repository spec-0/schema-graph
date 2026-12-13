import { resolvePointer } from "./graph.js";
import type { OperationNode, OperationRole, SchemaGraph, SchemaLink, SchemaNode } from "./types.js";

/**
 * The tree model: a schema or operation read field by field (Contains), or
 * every field that holds a schema, up to the operations that send or return it
 * (Used by).
 *
 * Framework-free and lazy. Each `expand*` call returns one level of children,
 * so a spec with a 97-schema loop costs no more than the rows actually opened.
 * Cycles are detected per path: a schema already on the path from the root to
 * a row comes back as a leaf that says so, and never expands. The same schema
 * in a sibling branch is not a cycle.
 */

export type TreeDirection = "contains" | "usedBy";

type Json = Record<string, unknown>;

const SCHEMA_REF_PREFIX = "#/components/schemas/";
const HTTP_METHODS = ["get", "put", "post", "delete", "patch", "head", "options", "trace"];
/** Enums up to this many values are printed inline, longer ones as `enum (n)`. */
const INLINE_ENUM = 4;
/** Guard for walks a hostile document could make endless (alias chains, `allOf` loops). */
const MAX_UNWRAP = 16;

/** What a field holds, after unwrapping arrays, maps, nullable wrappers and single-member compositions. */
export interface TypeDescription {
  /** The label to print, e.g. `LineItem[]`, `string (uuid)`, `"a" | "b"`, `(Card | BankAccount)`. */
  type: string;
  /** Schemas the field opens into: one for a plain reference, several for a real choice. */
  targets: string[];
  /** The field offers a real choice between more than one non-null member. */
  choice?: boolean;
  /** An anonymous object schema to open in place. */
  inline?: Json;
  /**
   * The simple schema (an enum or a scalar alias) the type was read from. It is
   * printed as its type rather than as a schema to open.
   */
  named?: string;
  /** An enum's values, for showing in full where the type label only counts them. */
  values?: unknown[];
}

/** Where an operation's field-like row comes from. */
export type OperationSlot =
  | { kind: "parameter"; in: string }
  | { kind: "request"; media: string }
  | { kind: "response"; status: string; media?: string };

/** One property of an object schema, or one parameter, body or response of an operation. */
export interface FieldEntry {
  name: string;
  /** The field's schema, as written. */
  schema: unknown;
  required: boolean;
  /** The `allOf` member the field comes from, when that isn't the schema itself. */
  inherited?: string;
  description?: string;
  slot?: OperationSlot;
}

/** The operation a tree is rooted at. */
export interface OperationRootNode {
  kind: "operation-root";
  id: string;
  operation: OperationNode;
  path: string[];
}

/**
 * A schema row: the root of a schema's tree, a variant of a real choice in
 * Contains, or a schema holding the one above it in Used by.
 */
export interface SchemaTreeNode {
  kind: "schema";
  id: string;
  /** Schema ids from the root down to this one, inclusive. */
  path: string[];
  /** Used by: the field of this schema that holds the parent row's schema. */
  field?: string;
  via?: SchemaLink["via"];
  /** Contains: this row is one member of a choice. */
  variant?: boolean;
}

export interface FieldTreeNode {
  kind: "field";
  name: string;
  type: string;
  required: boolean;
  inherited?: string;
  /** First sentence of the description, links reduced to their text. */
  description?: string;
  targets: string[];
  choice: boolean;
  inline?: Json;
  named?: string;
  values?: unknown[];
  slot?: OperationSlot;
  /** Schema ids from the root down to the schema holding this field. */
  path: string[];
  /** Set when the field's schema is already on the path; see `CycleTreeNode`. */
  cycle?: CycleInfo;
}

export interface CycleInfo {
  /** How many schemas back up the path the cycle closes. */
  back: number;
  /** The cycle closes at the first schema on the path. */
  atRoot: boolean;
}

/** A schema that is already on the path. Shown as a leaf, never expanded. */
export interface CycleTreeNode extends CycleInfo {
  kind: "cycle";
  id: string;
  /** Used by: the field that holds the parent row's schema. */
  field?: string;
  via?: SchemaLink["via"];
}

/** Used by: an operation that names the schema directly. */
export interface OperationTreeNode {
  kind: "operation";
  id: string;
  operation: OperationNode;
  roles: OperationRole[];
}

export type TreeNode = OperationRootNode | SchemaTreeNode | FieldTreeNode | CycleTreeNode | OperationTreeNode;

// ─────────────────────────────────────────────────────────────────────────────
// Index: built once per graph, on first use.

interface Parent {
  from: string;
  field: string;
  via?: SchemaLink["via"];
}

interface TreeIndex {
  doc: Json;
  schemas: Map<string, SchemaNode>;
  operations: Map<string, OperationNode>;
  parents: Map<string, Parent[]>;
}

const indexes = new WeakMap<SchemaGraph, TreeIndex>();

function indexOf(graph: SchemaGraph): TreeIndex {
  let index = indexes.get(graph);
  if (index) return index;
  const schemas = new Map(graph.schemas.map((s) => [s.id, s]));
  const parents = new Map<string, Parent[]>();
  for (const s of graph.schemas) {
    for (const link of s.links ?? []) {
      const list = parents.get(link.to) ?? [];
      list.push({ from: s.id, field: link.field, via: link.via });
      parents.set(link.to, list);
    }
  }
  for (const list of parents.values()) {
    list.sort((a, b) => a.from.localeCompare(b.from) || a.field.localeCompare(b.field));
  }
  // Operations come from the document even when the graph was built without them.
  const operations = new Map(graph.operations.map((o) => [o.id, o]));
  const doc = (graph.document ?? {}) as Json;
  const paths = doc.paths;
  if (paths && typeof paths === "object") {
    for (const [path, item] of Object.entries(paths as Json)) {
      if (!item || typeof item !== "object") continue;
      for (const method of HTTP_METHODS) {
        const op = (item as Json)[method];
        if (!op || typeof op !== "object") continue;
        const id = `${method.toUpperCase()} ${path}`;
        if (operations.has(id)) continue;
        const summary = (op as Json).summary;
        operations.set(id, {
          kind: "operation",
          id,
          method: method.toUpperCase(),
          path,
          summary: typeof summary === "string" && summary ? summary : undefined,
          uses: [],
        });
      }
    }
  }
  index = { doc, schemas, operations, parents };
  indexes.set(graph, index);
  return index;
}

/** The operation with this id (`METHOD path`, method in any case), if the document has one. */
export function findOperation(graph: SchemaGraph, id: string): OperationNode | undefined {
  const match = /^\s*([a-z]+)\s+(\S.*)$/i.exec(id);
  if (!match) return undefined;
  return indexOf(graph).operations.get(`${match[1]!.toUpperCase()} ${match[2]!.trim()}`);
}

/** Every operation the document defines, sorted by path then method. */
export function listOperations(graph: SchemaGraph): OperationNode[] {
  return [...indexOf(graph).operations.values()].sort(
    (a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method),
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Types and fields

const isObject = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);
const isSchemaRef = (ref: unknown): ref is string => typeof ref === "string" && ref.startsWith(SCHEMA_REF_PREFIX);

function refName(ref: string): string {
  let name = ref.slice(SCHEMA_REF_PREFIX.length);
  try {
    name = decodeURIComponent(name);
  } catch {
    // Not percent-encoded; use it as written.
  }
  return name.replace(/~1/g, "/").replace(/~0/g, "~");
}

/** Follow `$ref`s that point outside `components/schemas` (shared parameters, responses, …). */
function resolve(doc: Json, node: unknown): unknown {
  let current = node;
  for (let i = 0; i < MAX_UNWRAP; i += 1) {
    if (!isObject(current) || typeof current.$ref !== "string" || isSchemaRef(current.$ref)) return current;
    current = resolvePointer(doc, current.$ref);
  }
  return undefined;
}

function isNull(member: unknown): boolean {
  if (!isObject(member)) return false;
  if (member.type === "null") return true;
  // Stripe offers `""` beside a value to mean "unset it", which reads like null here.
  return Array.isArray(member.enum) && member.enum.length === 1 && (member.enum[0] === null || member.enum[0] === "");
}

function enumValues(schema: unknown): unknown[] | undefined {
  return isObject(schema) && Array.isArray(schema.enum) ? schema.enum.filter((v) => v !== null) : undefined;
}

function scalarLabel(schema: unknown): string {
  if (!isObject(schema)) return "any";
  if ("const" in schema) return JSON.stringify(schema.const);
  if (Array.isArray(schema.enum)) {
    const values = schema.enum.filter((v) => v !== null);
    return values.length <= INLINE_ENUM ? values.map((v) => JSON.stringify(v)).join(" | ") : `enum (${values.length})`;
  }
  const type = Array.isArray(schema.type) ? schema.type.filter((t) => t !== "null").join(" | ") : schema.type;
  if (typeof type !== "string" || !type) return isObject(schema.properties) ? "object" : "any";
  return typeof schema.format === "string" ? `${type} (${schema.format})` : type;
}

/**
 * What a schema holds, as a field type: arrays (`X[]`), maps (`X{}`), nullable
 * `anyOf`/`oneOf` and single-member `allOf` are unwrapped; a real choice prints
 * `(A | B)`; a reference to a simple schema prints the enum or scalar it stands for.
 */
export function describeType(graph: SchemaGraph, schema: unknown): TypeDescription {
  const index = indexOf(graph);
  let current = resolve(index.doc, schema);
  let suffix = "";
  for (let i = 0; i < MAX_UNWRAP; i += 1) {
    if (!isObject(current)) return { type: `any${suffix}`, targets: [] };
    if (isSchemaRef(current.$ref)) {
      const name = refName(current.$ref);
      const target = index.schemas.get(name);
      if (!target) return { type: `${name}${suffix}`, targets: [] };
      if (target.simple && !isObject((target.raw as Json | undefined)?.items)) {
        const values = enumValues(target.raw);
        return { type: `${scalarLabel(target.raw)}${suffix}`, targets: [], named: name, ...(values ? { values } : {}) };
      }
      return { type: `${name}${suffix}`, targets: [name] };
    }
    if (current.type === "array" || current.items !== undefined) {
      current = resolve(index.doc, current.items);
      suffix = `[]${suffix}`;
      continue;
    }
    const options = Array.isArray(current.anyOf) ? current.anyOf : Array.isArray(current.oneOf) ? current.oneOf : undefined;
    if (options) {
      const members = options.map((m) => resolve(index.doc, m)).filter((m) => !isNull(m));
      if (members.length === 1) {
        current = members[0];
        continue;
      }
      const targets: string[] = [];
      const labels: string[] = [];
      for (const member of members) {
        if (isObject(member) && isSchemaRef(member.$ref)) {
          const name = refName(member.$ref);
          if (index.schemas.has(name) && !targets.includes(name)) targets.push(name);
          if (!labels.includes(name)) labels.push(name);
        } else {
          const label = isObject(member) && isObject(member.properties) ? "object" : scalarLabel(member);
          if (!labels.includes(label)) labels.push(label);
        }
      }
      const type = labels.length > 1 ? `(${labels.join(" | ")})` : (labels[0] ?? "any");
      return { type: `${type}${suffix}`, targets, choice: true };
    }
    if (Array.isArray(current.allOf) && current.allOf.length === 1 && !isObject(current.properties)) {
      current = resolve(index.doc, current.allOf[0]);
      continue;
    }
    if (isObject(current.properties) || Array.isArray(current.allOf)) {
      return { type: `object${suffix}`, targets: [], inline: current };
    }
    if (isObject(current.additionalProperties)) {
      current = resolve(index.doc, current.additionalProperties);
      suffix = `{}${suffix}`;
      continue;
    }
    const values = enumValues(current);
    return { type: `${scalarLabel(current)}${suffix}`, targets: [], ...(values ? { values } : {}) };
  }
  return { type: "any", targets: [] };
}

/**
 * The properties of an object schema, including the ones its `allOf` members
 * bring in. A property defined twice keeps its first definition.
 *
 * `schema` is a schema id or a schema object; `owner` names the schema the
 * fields belong to, so inherited ones can say where they come from.
 */
export function fieldsOf(graph: SchemaGraph, schema: string | unknown, owner?: string): FieldEntry[] {
  const index = indexOf(graph);
  const start = typeof schema === "string" ? index.schemas.get(schema)?.raw : schema;
  const self = typeof schema === "string" ? schema : owner;
  const out: FieldEntry[] = [];
  const names = new Set<string>();
  const visiting = new Set<string>();

  const visit = (node: unknown, from: string | undefined, depth: number) => {
    const s = resolve(index.doc, node);
    if (!isObject(s) || depth > MAX_UNWRAP) return;
    if (isSchemaRef(s.$ref)) {
      const name = refName(s.$ref);
      if (visiting.has(name)) return;
      visiting.add(name);
      visit(index.schemas.get(name)?.raw, name, depth + 1);
      visiting.delete(name);
      return;
    }
    const required = new Set(Array.isArray(s.required) ? (s.required as unknown[]).map(String) : []);
    if (isObject(s.properties)) {
      for (const [name, property] of Object.entries(s.properties)) {
        if (names.has(name)) continue;
        names.add(name);
        const described = resolve(index.doc, property);
        const description = isObject(described) && typeof described.description === "string" ? described.description : undefined;
        out.push({
          name,
          schema: property,
          required: required.has(name),
          inherited: from !== undefined && from !== self ? from : undefined,
          description,
        });
      }
    }
    if (Array.isArray(s.allOf)) {
      for (const part of s.allOf) {
        const name = isObject(part) && isSchemaRef(part.$ref) ? refName(part.$ref) : from;
        visit(part, name, depth + 1);
      }
    }
  };
  if (self) visiting.add(self);
  visit(start, self, 0);
  return out;
}

function pickMedia(content: unknown): { media: string; schema: unknown } | undefined {
  if (!isObject(content)) return undefined;
  const keys = Object.keys(content);
  const key = keys.find((k) => /json/i.test(k)) ?? keys[0];
  if (key === undefined) return undefined;
  const entry = content[key];
  return { media: key, schema: isObject(entry) ? entry.schema : undefined };
}

/**
 * An operation's parameters, request body and responses, as field-like rows.
 * Parameters are labelled by where they go; an operation-level parameter
 * replaces a path-level one with the same name and location.
 */
export function operationSlots(graph: SchemaGraph, operationId: string): FieldEntry[] {
  const index = indexOf(graph);
  const operation = findOperation(graph, operationId);
  if (!operation) return [];
  const paths = isObject(index.doc.paths) ? index.doc.paths : {};
  const item = resolve(index.doc, paths[operation.path]);
  if (!isObject(item)) return [];
  const op = item[operation.method.toLowerCase()];
  if (!isObject(op)) return [];

  const out: FieldEntry[] = [];
  const parameters = new Map<string, Json>();
  for (const list of [item.parameters, op.parameters]) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const p = resolve(index.doc, raw);
      if (!isObject(p) || typeof p.name !== "string") continue;
      parameters.set(`${String(p.in)}:${p.name}`, p);
    }
  }
  for (const p of parameters.values()) {
    const schema = p.schema ?? pickMedia(p.content)?.schema ?? {};
    out.push({
      name: p.name as string,
      schema,
      required: p.required === true,
      description: typeof p.description === "string" ? p.description : undefined,
      slot: { kind: "parameter", in: typeof p.in === "string" ? p.in : "query" },
    });
  }

  const body = resolve(index.doc, op.requestBody);
  const bodyMedia = isObject(body) ? pickMedia(body.content) : undefined;
  if (isObject(body) && bodyMedia) {
    out.push({
      name: "body",
      schema: bodyMedia.schema ?? {},
      required: body.required === true,
      description: typeof body.description === "string" ? body.description : undefined,
      slot: { kind: "request", media: bodyMedia.media },
    });
  }

  if (isObject(op.responses)) {
    for (const [status, raw] of Object.entries(op.responses)) {
      const response = resolve(index.doc, raw);
      const media = isObject(response) ? pickMedia(response.content) : undefined;
      out.push({
        name: status,
        schema: media?.schema,
        required: true,
        description: isObject(response) && typeof response.description === "string" ? response.description : undefined,
        slot: { kind: "response", status, media: media?.media },
      });
    }
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// Expanding

/** The root node for a schema id or an operation id. Operations always read as Contains. */
export function treeRoot(graph: SchemaGraph, id: string): OperationRootNode | SchemaTreeNode | undefined {
  const index = indexOf(graph);
  if (index.schemas.has(id)) return { kind: "schema", id, path: [id] };
  const operation = findOperation(graph, id);
  if (operation) return { kind: "operation-root", id: operation.id, operation, path: [] };
  return undefined;
}

/** "Text. More text" → "Text." with `[links](…)` reduced to their text. */
export function firstSentence(text: string | undefined, max = 160): string | undefined {
  if (!text) return undefined;
  const plain = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").trim();
  const sentence = plain.split(/\n|(?<=\.)\s/)[0]?.trim() ?? "";
  if (!sentence) return undefined;
  return sentence.length > max ? `${sentence.slice(0, max - 1)}…` : sentence;
}

function cycleInfo(path: string[], id: string): CycleInfo | undefined {
  const at = path.indexOf(id);
  if (at < 0) return undefined;
  return { back: path.length - at, atRoot: at === 0 };
}

function fieldNode(graph: SchemaGraph, entry: FieldEntry, path: string[]): FieldTreeNode {
  const described = entry.slot?.kind === "response" && entry.schema === undefined
    ? { type: "no body", targets: [] as string[] }
    : describeType(graph, entry.schema);
  const node: FieldTreeNode = {
    kind: "field",
    name: entry.name,
    type: described.type,
    required: entry.required,
    targets: described.targets,
    choice: described.choice === true,
    path,
  };
  if (entry.inherited) node.inherited = entry.inherited;
  const description = firstSentence(entry.description);
  if (description) node.description = description;
  if (described.inline) node.inline = described.inline;
  if (described.named) node.named = described.named;
  if (described.values) node.values = described.values;
  if (entry.slot) node.slot = entry.slot;
  if (!node.choice && node.targets.length === 1) {
    const cycle = cycleInfo(path, node.targets[0]!);
    if (cycle) node.cycle = cycle;
  }
  return node;
}

/**
 * A schema with no properties of its own still has something to show: the
 * members of a choice, or what an alias or array holds.
 */
function valueOf(graph: SchemaGraph, id: string, path: string[]): TreeNode[] {
  const raw = indexOf(graph).schemas.get(id)?.raw;
  const described = describeType(graph, raw);
  if (described.choice && described.targets.length > 0) return variants(described.targets, path);
  if (described.targets.length === 0 && !described.inline) return [];
  return [fieldNode(graph, { name: "value", schema: raw, required: true }, path)];
}

function variants(targets: string[], path: string[]): TreeNode[] {
  return targets.map((id): TreeNode => {
    const cycle = cycleInfo(path, id);
    return cycle ? { kind: "cycle", id, ...cycle } : { kind: "schema", id, path: [...path, id], variant: true };
  });
}

/** One level of a Contains tree. */
export function expandContains(graph: SchemaGraph, node: TreeNode): TreeNode[] {
  switch (node.kind) {
    case "operation-root":
      return operationSlots(graph, node.id).map((entry) => fieldNode(graph, entry, []));
    case "schema": {
      const fields = fieldsOf(graph, node.id);
      if (fields.length === 0) return valueOf(graph, node.id, node.path);
      return fields.map((entry) => fieldNode(graph, entry, node.path));
    }
    case "field": {
      if (node.cycle) return [];
      if (node.targets.length === 1 && !node.choice) {
        const target = node.targets[0]!;
        const path = [...node.path, target];
        const fields = fieldsOf(graph, target);
        if (fields.length === 0) return valueOf(graph, target, path);
        return fields.map((entry) => fieldNode(graph, entry, path));
      }
      if (node.targets.length > 0) return variants(node.targets, node.path);
      if (node.inline) return fieldsOf(graph, node.inline).map((entry) => fieldNode(graph, entry, node.path));
      return [];
    }
    default:
      return [];
  }
}

/** One level of a Used by tree: the schemas that hold this one, sorted by name, then the operations that name it. */
export function expandUsedBy(graph: SchemaGraph, node: TreeNode): TreeNode[] {
  if (node.kind !== "schema") return [];
  const index = indexOf(graph);
  const out: TreeNode[] = [];
  for (const parent of index.parents.get(node.id) ?? []) {
    const cycle = cycleInfo(node.path, parent.from);
    const base = { id: parent.from, field: parent.field, ...(parent.via ? { via: parent.via } : {}) };
    out.push(cycle ? { kind: "cycle", ...base, ...cycle } : { kind: "schema", ...base, path: [...node.path, parent.from] });
  }
  for (const usage of index.schemas.get(node.id)?.operationUsage ?? []) {
    const operation = index.operations.get(usage.operation);
    if (operation) out.push({ kind: "operation", id: operation.id, operation, roles: usage.roles });
  }
  return out;
}

export function expandNode(graph: SchemaGraph, node: TreeNode, direction: TreeDirection): TreeNode[] {
  return direction === "usedBy" && node.kind !== "operation-root" ? expandUsedBy(graph, node) : expandContains(graph, node);
}

/** Whether a node has children to open. Cheap: it never builds them. */
export function canExpand(graph: SchemaGraph, node: TreeNode, direction: TreeDirection): boolean {
  const index = indexOf(graph);
  if (direction === "usedBy" && node.kind !== "operation-root") {
    if (node.kind !== "schema") return false;
    return (index.parents.get(node.id)?.length ?? 0) + (index.schemas.get(node.id)?.operationUsage.length ?? 0) > 0;
  }
  switch (node.kind) {
    case "operation-root":
      return true;
    case "schema":
      return expandContains(graph, node).length > 0;
    case "field":
      if (node.cycle) return false;
      if (node.targets.length === 1 && !node.choice) {
        const target = index.schemas.get(node.targets[0]!);
        return !!target && (fieldsOf(graph, target.id).length > 0 || valueOf(graph, target.id, []).length > 0);
      }
      return node.targets.length > 0 || (!!node.inline && fieldsOf(graph, node.inline).length > 0);
    default:
      return false;
  }
}

/** The schema a row opens into, for spotting the same schema open twice. */
export function opensInto(node: TreeNode): string | undefined {
  if (node.kind === "schema") return node.id;
  if (node.kind === "field" && node.targets.length === 1 && !node.choice) return node.targets[0];
  return undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// Rows: the open tree, flattened for rendering

export const TREE_PAGE_SIZE = 40;

export interface TreeRow {
  /** Stable for the same root and direction: the parent's key plus this row's position and label. */
  key: string;
  node: TreeNode;
  depth: number;
  /** For each level down to this row, whether that ancestor (or the row itself, last) is the last child. Draws the guides. */
  lasts: boolean[];
  /** Index of the parent row in the same list, or -1 for the root. */
  parent: number;
  expandable: boolean;
  open: boolean;
  /** Index of the row where the same schema is already open; the row stays collapsed. */
  repeatOf?: number;
  /** A "show more" row: how many children are not shown yet, and whose. */
  more?: { parentKey: string; count: number };
}

export interface FlattenOptions {
  direction: TreeDirection;
  /** Keys of the open rows. */
  expanded: ReadonlySet<string>;
  /** Per parent key, how many children to show. Default `pageSize`. */
  limits?: ReadonlyMap<string, number>;
  /** Show a schema open elsewhere in the tree as a collapsed `↑ above` row. Default true. */
  collapseRepeats?: boolean;
  pageSize?: number;
  /** Children already built, by parent key. Pass the same map between calls to skip rebuilding them. */
  cache?: Map<string, TreeNode[]>;
}

function rowLabel(node: TreeNode): string {
  switch (node.kind) {
    case "field":
      return `f:${node.slot ? `${node.slot.kind}.` : ""}${node.name}`;
    case "schema":
      return `s:${node.field ?? ""}>${node.id}`;
    case "cycle":
      return `c:${node.field ?? ""}>${node.id}`;
    default:
      return `${node.kind}:${node.id}`;
  }
}

function childrenOf(graph: SchemaGraph, node: TreeNode, key: string, direction: TreeDirection, cache?: Map<string, TreeNode[]>) {
  const cached = cache?.get(key);
  if (cached) return cached;
  const children = expandNode(graph, node, direction);
  cache?.set(key, children);
  return children;
}

const childKey = (parentKey: string, node: TreeNode, i: number) => `${parentKey}/${i}:${rowLabel(node)}`;

/** The rows of the open tree, depth first, with repeats and paging applied. */
export function flattenTree(graph: SchemaGraph, root: TreeNode, options: FlattenOptions): TreeRow[] {
  const { expanded, limits, cache } = options;
  const direction = directionFor(root, options.direction);
  const collapseRepeats = options.collapseRepeats !== false;
  const pageSize = options.pageSize ?? TREE_PAGE_SIZE;
  const rows: TreeRow[] = [];
  const firstOpen = new Map<string, number>();

  // An explicit stack: a tree opened a few hundred levels deep must not overflow.
  type Entry = { node: TreeNode; key: string; depth: number; lasts: boolean[]; parent: number; more?: TreeRow["more"] };
  const stack: Entry[] = [{ node: root, key: "root", depth: 0, lasts: [], parent: -1 }];
  while (stack.length > 0) {
    const { node, key, depth, lasts, parent, more } = stack.pop()!;
    if (more) {
      // A paging row carries its parent's node, so it always has one to point at.
      rows.push({ key, node, depth, lasts, parent, expandable: false, open: false, more });
      continue;
    }
    const expandable = canExpand(graph, node, direction);
    const row: TreeRow = { key, node, depth, lasts, parent, expandable, open: false };
    const at = rows.length;
    rows.push(row);
    if (!expandable) continue;
    const into = opensInto(node);
    if (collapseRepeats && depth > 0 && into !== undefined && firstOpen.has(into)) {
      row.repeatOf = firstOpen.get(into);
      continue;
    }
    if (!expanded.has(key)) continue;
    if (into !== undefined && !firstOpen.has(into)) firstOpen.set(into, at);
    row.open = true;
    const children = childrenOf(graph, node, key, direction, cache);
    const limit = limits?.get(key) ?? pageSize;
    const shown = children.slice(0, limit);
    const rest = children.length - shown.length;
    const items: Entry[] = shown.map((child, i) => ({
      node: child,
      key: childKey(key, child, i),
      depth: depth + 1,
      lasts: [],
      parent: at,
    }));
    if (rest > 0) items.push({ node, key: `${key}/more`, depth: depth + 1, lasts: [], parent: at, more: { parentKey: key, count: rest } });
    // Pushed in reverse so they come off the stack in order.
    for (let i = items.length - 1; i >= 0; i -= 1) {
      stack.push({ ...items[i]!, lasts: [...lasts, i === items.length - 1] });
    }
  }
  return rows;
}

/** An operation's tree always reads as Contains, whichever direction was asked for. */
export function directionFor(root: TreeNode, direction: TreeDirection): TreeDirection {
  return root.kind === "operation-root" ? "contains" : direction;
}

/** The keys to open on a fresh tree: the root, and for an operation its request body and success responses. */
export function defaultExpanded(graph: SchemaGraph, root: TreeNode, direction: TreeDirection): Set<string> {
  const keys = new Set(["root"]);
  if (root.kind === "operation-root") {
    expandNode(graph, root, directionFor(root, direction)).forEach((child, i) => {
      if (child.kind === "field" && (child.slot?.kind === "request" || (child.slot?.kind === "response" && /^2/.test(child.slot.status)))) {
        keys.add(childKey("root", child, i));
      }
    });
  }
  return keys;
}

/**
 * `expanded` plus every row within `levels` of `fromKey` (the root by
 * default). With repeats collapsed, a schema already open is not opened again.
 */
export function openLevels(
  graph: SchemaGraph,
  root: TreeNode,
  options: FlattenOptions,
  levels: number,
  fromKey = "root",
): Set<string> {
  const expanded = new Set(options.expanded);
  const direction = directionFor(root, options.direction);
  const rows = flattenTree(graph, root, options);
  const start = rows.find((r) => r.key === fromKey);
  if (!start) return expanded;
  const collapseRepeats = options.collapseRepeats !== false;
  const pageSize = options.pageSize ?? TREE_PAGE_SIZE;
  const seen = new Set(rows.filter((r) => r.open && r.key !== fromKey).map((r) => opensInto(r.node)).filter((id): id is string => !!id));
  const walk = (node: TreeNode, key: string, left: number) => {
    if (left === 0 || !canExpand(graph, node, direction)) return;
    const into = opensInto(node);
    // A row that is already open stays open; only a new one can be a repeat.
    if (collapseRepeats && into !== undefined && key !== fromKey && !options.expanded.has(key) && seen.has(into)) return;
    if (into !== undefined) seen.add(into);
    expanded.add(key);
    const children = childrenOf(graph, node, key, direction, options.cache);
    children.slice(0, options.limits?.get(key) ?? pageSize).forEach((child, i) => walk(child, childKey(key, child, i), left - 1));
  };
  walk(start.node, start.key, levels);
  return expanded;
}

// ─────────────────────────────────────────────────────────────────────────────
// Text

function slotLabel(slot: OperationSlot): string {
  if (slot.kind === "parameter") return `${slot.in} parameter`;
  if (slot.kind === "request") return "request";
  return "response";
}

/** One row as plain text, without the guides. */
export function rowText(row: TreeRow, direction: TreeDirection): string {
  if (row.more) return `… ${row.more.count} more`;
  const node = row.node;
  let label: string;
  switch (node.kind) {
    case "operation-root":
      label = `${node.operation.method} ${node.operation.path}${node.operation.summary ? `  (${node.operation.summary})` : ""}`;
      break;
    case "operation":
      label = `${node.operation.method} ${node.operation.path}  [${node.roles.join(", ")}]`;
      break;
    case "field": {
      const name = node.slot
        ? node.slot.kind === "response"
          ? `${slotLabel(node.slot)} ${node.name}`
          : node.slot.kind === "request"
            ? "request body"
            : `${slotLabel(node.slot)} ${node.name}`
        : `${node.name}${node.required ? "" : "?"}`;
      label = `${name}: ${node.type}${node.inherited ? `  (from ${node.inherited})` : ""}${node.cycle ? `  ↺ cycle · ${cycleText(node.cycle)}` : ""}`;
      break;
    }
    case "cycle":
      label = `${direction === "usedBy" ? holderText(node.id, node.field) : `one of ${node.id}`}  ↺ cycle · ${cycleText(node)}`;
      break;
    case "schema":
      if (row.depth === 0) label = node.id;
      else if (node.variant) label = `one of ${node.id}`;
      else label = holderText(node.id, node.field);
      break;
  }
  return `${label}${row.repeatOf !== undefined ? "  ↑ above" : ""}`;
}

/** `LineItem.unitPrice`, or `Card (extends)` for a reference the schema itself makes. */
export function holderText(id: string, field: string | undefined): string {
  if (!field) return id;
  return field.startsWith("(") ? `${id} ${field}` : `${id}.${field}`;
}

export function cycleText(cycle: CycleInfo): string {
  return cycle.atRoot ? "the root" : `${cycle.back} up`;
}

/** The rows as indented plain text, the way they look on screen. */
export function treeAsText(rows: TreeRow[], direction: TreeDirection): string {
  if (rows[0]) direction = directionFor(rows[0].node, direction);
  return `${rows
    .map((row) => {
      const guides = row.lasts
        .map((last, d) => (d === row.lasts.length - 1 ? (last ? "└─ " : "├─ ") : last ? "   " : "│  "))
        .join("");
      return `${guides}${rowText(row, direction)}`;
    })
    .join("\n")}\n`;
}

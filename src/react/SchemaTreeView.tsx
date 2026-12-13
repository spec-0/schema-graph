"use client";

import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { buildSchemaGraph } from "../graph.js";
import {
  cycleText,
  defaultExpanded,
  directionFor,
  flattenTree,
  openLevels as openLevelsFrom,
  opensInto,
  treeAsText,
  treeRoot,
  TREE_PAGE_SIZE,
  type OperationSlot,
  type TreeDirection,
  type TreeNode,
  type TreeRow,
} from "../tree.js";
import type { SchemaGraph } from "../types.js";
import { defaultFocus } from "../viewmodel.js";

/**
 * A schema or an operation read as a tree. Contains lists every field with its
 * type and opens nested schemas in place; Used by lists every field that holds
 * the schema, up to the operations that send or return it.
 *
 * Keyboard: arrows move and open or close rows, Enter focuses the row's schema
 * (or opens an operation's payload, or jumps to where a cycle closes), Tab
 * switches direction, Backspace goes back. Rows are virtualised, so a schema
 * used in a few thousand places stays quick.
 */
export interface SchemaTreeViewProps {
  /** The OpenAPI document (YAML/JSON string or parsed object), or a prebuilt graph. */
  spec?: string | object;
  graph?: SchemaGraph;
  /**
   * The schema name or operation id (`GET /orders/{id}`) at the root.
   * Controlled; pair with `onFocusChange`. Without it the tree keeps its own,
   * starting from `initialFocus` or the most-connected schema.
   */
  focus?: string;
  initialFocus?: string;
  /** Called when the tree asks to refocus: Enter on a row, or a schema name clicked in a type. */
  onFocusChange?: (id: string) => void;
  /** Contains or Used by. Controlled; pair with `onDirectionChange`. An operation always reads as Contains. */
  direction?: TreeDirection;
  initialDirection?: TreeDirection;
  onDirectionChange?: (direction: TreeDirection) => void;
  /** Show a schema already open elsewhere as a collapsed `↑ above` row. Default true. */
  collapseRepeats?: boolean;
  /** Backspace. Without it, the tree goes back through its own focus history. */
  onBack?: () => void;
  /** The G key, for an embedder that offers a graph beside the tree. */
  onSwitchView?: () => void;
  /** Height of the scrolling area. Default "70vh". */
  height?: string | number;
  /** Height of one row in pixels. Default 28. */
  rowHeight?: number;
  /** Children shown under a row before "Show more". Default 40. */
  pageSize?: number;
  className?: string;
  style?: CSSProperties;
  "aria-label"?: string;
}

/** Actions for an embedder's own toolbar. */
export interface SchemaTreeHandle {
  /** Open every row within `levels` of the root (the selected row with `fromSelected`). */
  openLevels: (levels: number, fromSelected?: boolean) => void;
  /** The visible rows as indented plain text. */
  asText: () => string;
  /** Move keyboard focus into the tree. */
  focus: () => void;
}

const OVERSCAN = 12;
const INDENT = 18;

/**
 * Theming. The tree reads the same `--sg-*` properties as the graph, plus a
 * few of its own, each with a default.
 */
const CSS = `
.sgt { position: relative; overflow: auto; outline: none; background: var(--sg-canvas, transparent);
  color: var(--sg-text, #1a1d27); font: 12.5px/1.4 var(--sg-font-mono, ui-monospace, "SF Mono", Menlo, monospace); }
.sgt-row { position: absolute; left: 0; right: 0; display: flex; align-items: center; gap: 6px; padding: 0 16px 0 10px;
  white-space: nowrap; cursor: default; box-sizing: border-box; border-left: 2px solid transparent; }
.sgt-row:hover { background: var(--sg-row-hover, #00000008); }
.sgt-row[aria-selected="true"] { background: var(--sg-row-selected, var(--sg-accent-ring, #5B4CF522)); }
.sgt:focus-visible .sgt-row[aria-selected="true"], .sgt:focus .sgt-row[aria-selected="true"] { border-left-color: var(--sg-accent, #5B4CF5); }
.sgt-row.sgt-flash { animation: sgt-flash 0.9s ease-out; }
@keyframes sgt-flash { 0% { background: var(--sg-accent-ring, #5B4CF544); box-shadow: inset 0 0 0 1px var(--sg-accent, #5B4CF5); } }
.sgt-guides { display: inline-flex; align-self: stretch; flex: none; }
.sgt-g { width: ${INDENT}px; position: relative; flex: none; }
.sgt-g::before { content: ""; position: absolute; left: 8px; top: 0; bottom: 0; border-left: 1px solid var(--sg-guide, var(--sg-border, #d6d9e0)); }
.sgt-g.sgt-last:not(.sgt-elbow)::before { display: none; }
.sgt-g.sgt-elbow.sgt-last::before { bottom: 50%; }
.sgt-g.sgt-elbow::after { content: ""; position: absolute; left: 8px; right: 2px; top: 50%; border-top: 1px solid var(--sg-guide, var(--sg-border, #d6d9e0)); }
.sgt-tw { width: 16px; height: 16px; flex: none; border: 0; background: none; padding: 0; margin: 0; position: relative; border-radius: 3px; cursor: pointer; color: inherit; }
.sgt-tw:hover { background: var(--sg-row-hover, #0000000f); }
.sgt-tw::before { content: ""; position: absolute; left: 6px; top: 4px; border-left: 5px solid var(--sg-muted, #6b7180);
  border-top: 4px solid transparent; border-bottom: 4px solid transparent; transition: transform 0.12s; }
.sgt-tw[aria-expanded="true"]::before { transform: rotate(90deg); }
.sgt-leaf { width: 16px; flex: none; }
.sgt-name { color: var(--sg-text, #1a1d27); }
.sgt-schema { color: var(--sg-text, #1a1d27); font-weight: 600; }
.sgt-opt, .sgt-colon, .sgt-dot { color: var(--sg-muted, #6b7180); }
.sgt-key { display: inline-flex; white-space: pre; flex: none; }
.sgt-type { color: var(--sg-accent, #5B4CF5); overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.sgt-ref { background: none; border: 0; padding: 0; margin: 0; font: inherit; color: inherit; cursor: pointer; text-decoration: underline;
  text-decoration-color: color-mix(in srgb, currentColor 35%, transparent); text-underline-offset: 2px; }
.sgt-ref:hover { text-decoration-color: currentColor; }
.sgt-slot { color: var(--sg-muted, #6b7180); font-family: var(--sg-font-sans, ui-sans-serif, system-ui, sans-serif); font-size: 11.5px; }
.sgt-pill { display: inline-flex; align-items: center; gap: 3px; border: 1px solid var(--sg-border, #d6d9e0); border-radius: 99px;
  padding: 0 7px; height: 18px; font: 11px var(--sg-font-sans, ui-sans-serif, system-ui, sans-serif); color: var(--sg-muted, #6b7180);
  background: transparent; white-space: nowrap; flex: none; }
button.sgt-pill { cursor: pointer; }
button.sgt-pill:hover { border-color: var(--sg-muted, #6b7180); color: var(--sg-text, #1a1d27); }
.sgt-cycle { color: var(--sg-cycle, #b45309); border-color: color-mix(in srgb, var(--sg-cycle, #b45309) 40%, transparent); }
.sgt-repeat { color: var(--sg-repeat, #0e7490); border-color: color-mix(in srgb, var(--sg-repeat, #0e7490) 40%, transparent); }
.sgt-push { flex: 1; min-width: 12px; }
.sgt-desc { color: var(--sg-muted, #6b7180); font-family: var(--sg-font-sans, ui-sans-serif, system-ui, sans-serif); font-size: 12px;
  overflow: hidden; text-overflow: ellipsis; max-width: 48%; flex: 0 1 auto; }
.sgt-method { font-weight: 700; font-size: 10.5px; min-width: 42px; flex: none; color: var(--sg-muted, #6b7180); }
.sgt-method-get { color: var(--sg-method-get, #15803d); }
.sgt-method-post { color: var(--sg-method-post, #1d4ed8); }
.sgt-method-put { color: var(--sg-method-put, #7e22ce); }
.sgt-method-patch { color: var(--sg-method-patch, #0e7490); }
.sgt-method-delete { color: var(--sg-method-delete, #b91c1c); }
.sgt-role { flex: none; }
.sgt-more { background: none; border: 0; padding: 0; font: inherit; color: var(--sg-accent, #5B4CF5); cursor: pointer; }
.sgt-empty { padding: 24px; color: var(--sg-muted, #6b7180); font-family: var(--sg-font-sans, ui-sans-serif, system-ui, sans-serif); }
`;

function slotLabel(slot: OperationSlot): string {
  if (slot.kind === "parameter") return `${slot.in} parameter`;
  if (slot.kind === "request") return "request body";
  return `response ${slot.status}`;
}

export const SchemaTreeView = forwardRef<SchemaTreeHandle, SchemaTreeViewProps>(function SchemaTreeView(
  {
    spec,
    graph: prebuilt,
    focus: controlledFocus,
    initialFocus,
    onFocusChange,
    direction: controlledDirection,
    initialDirection = "contains",
    onDirectionChange,
    collapseRepeats = true,
    onBack,
    onSwitchView,
    height = "70vh",
    rowHeight = 28,
    pageSize = TREE_PAGE_SIZE,
    className,
    style,
    "aria-label": ariaLabel,
  },
  ref,
) {
  const graph = useMemo(() => {
    if (prebuilt) return prebuilt;
    if (spec === undefined) throw new Error("SchemaTreeView needs `spec` or `graph`");
    return buildSchemaGraph(spec);
  }, [prebuilt, spec]);

  const [ownFocus, setOwnFocus] = useState<string | undefined>(initialFocus);
  const [history, setHistory] = useState<Array<{ focus: string; direction: TreeDirection }>>([]);
  const [ownDirection, setOwnDirection] = useState<TreeDirection>(initialDirection);
  const focusId = controlledFocus ?? ownFocus ?? defaultFocus(graph);
  const root = useMemo(() => (focusId ? treeRoot(graph, focusId) : undefined), [graph, focusId]);
  const askedDirection = controlledDirection ?? ownDirection;
  const direction = root ? directionFor(root, askedDirection) : askedDirection;

  // Everything below belongs to one root and direction, and starts over when either changes.
  const treeKey = `${focusId ?? ""}\u0000${direction}`;
  const cache = useMemo(() => new Map<string, TreeNode[]>(), [graph, treeKey]);
  const [state, setState] = useState(() => ({
    key: treeKey,
    graph,
    expanded: root ? defaultExpanded(graph, root, direction) : new Set<string>(),
    limits: new Map<string, number>(),
    selected: 0,
  }));
  let current = state;
  if (state.key !== treeKey || state.graph !== graph) {
    current = {
      key: treeKey,
      graph,
      expanded: root ? defaultExpanded(graph, root, direction) : new Set<string>(),
      limits: new Map(),
      selected: 0,
    };
    setState(current);
  }
  const { expanded, limits, selected } = current;

  const rows = useMemo(
    () => (root ? flattenTree(graph, root, { direction, expanded, limits, collapseRepeats, pageSize, cache }) : []),
    [graph, root, direction, expanded, limits, collapseRepeats, pageSize, cache],
  );
  const selectedIndex = Math.max(0, Math.min(selected, rows.length - 1));

  // ── Scrolling and virtualisation ──────────────────────────────────────────
  const scroller = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(600);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    setViewport(el.clientHeight || 600);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setViewport(el.clientHeight || 600));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const first = Math.max(0, Math.floor(scrollTop / rowHeight) - OVERSCAN);
  const last = Math.min(rows.length, Math.ceil((scrollTop + viewport) / rowHeight) + OVERSCAN);

  const scrollToRow = useCallback(
    (index: number) => {
      const el = scroller.current;
      if (!el) return;
      const top = index * rowHeight;
      if (top < el.scrollTop) el.scrollTop = top;
      else if (top + rowHeight > el.scrollTop + el.clientHeight) el.scrollTop = top + rowHeight - el.clientHeight;
    },
    [rowHeight],
  );
  useEffect(() => {
    scrollToRow(selectedIndex);
  }, [selectedIndex, scrollToRow]);
  useEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [treeKey]);

  // ── Actions ───────────────────────────────────────────────────────────────
  const [flash, setFlash] = useState<{ index: number; n: number } | null>(null);
  const update = (patch: Partial<typeof current>) => setState({ ...current, ...patch });
  const select = (index: number) => update({ selected: Math.max(0, Math.min(index, rows.length - 1)) });
  const jumpTo = (index: number) => {
    update({ selected: index });
    setFlash((f) => ({ index, n: (f?.n ?? 0) + 1 }));
  };

  const refocus = (id: string) => {
    if (id === focusId) return;
    if (focusId) setHistory((h) => [...h, { focus: focusId, direction: askedDirection }]);
    if (controlledFocus === undefined) setOwnFocus(id);
    onFocusChange?.(id);
  };
  const setDirection = (next: TreeDirection) => {
    if (next === askedDirection || root?.kind === "operation-root") return;
    if (controlledDirection === undefined) setOwnDirection(next);
    onDirectionChange?.(next);
  };
  const goBack = () => {
    if (onBack) return onBack();
    const previous = history[history.length - 1];
    if (!previous) return;
    setHistory((h) => h.slice(0, -1));
    if (controlledFocus === undefined) setOwnFocus(previous.focus);
    if (controlledDirection === undefined) setOwnDirection(previous.direction);
    onFocusChange?.(previous.focus);
    onDirectionChange?.(previous.direction);
  };

  const toggle = (row: TreeRow | undefined, open?: boolean) => {
    if (!row || !row.expandable || row.repeatOf !== undefined) return false;
    const next = new Set(expanded);
    const shouldOpen = open ?? !next.has(row.key);
    if (shouldOpen === next.has(row.key)) return false;
    if (shouldOpen) next.add(row.key);
    else next.delete(row.key);
    update({ expanded: next });
    return true;
  };
  const showMore = (row: TreeRow) => {
    if (!row.more) return;
    const next = new Map(limits);
    next.set(row.more.parentKey, (limits.get(row.more.parentKey) ?? pageSize) + pageSize);
    update({ limits: next });
  };
  /** Where a cycle closes: the nearest row above that opens into the same schema. */
  const cycleTarget = (index: number): number | undefined => {
    const row = rows[index];
    if (!row) return undefined;
    const node = row.node;
    const want = node.kind === "cycle" ? node.id : node.kind === "field" ? node.targets[0] : undefined;
    let at = row.parent;
    while (at >= 0) {
      const ancestor = rows[at]!;
      if (opensInto(ancestor.node) === want || (ancestor.depth === 0 && ancestor.node.kind === "schema" && ancestor.node.id === want)) return at;
      at = ancestor.parent;
    }
    return undefined;
  };
  const activate = (index: number) => {
    const row = rows[index];
    if (!row) return;
    const node = row.node;
    if (row.more) return showMore(row);
    if (row.repeatOf !== undefined) return jumpTo(row.repeatOf);
    if (node.kind === "cycle" || (node.kind === "field" && node.cycle)) {
      const target = cycleTarget(index);
      return target === undefined ? undefined : jumpTo(target);
    }
    if (node.kind === "operation") return refocus(node.id);
    if (node.kind === "field" && node.targets.length === 1 && !node.choice) return refocus(node.targets[0]!);
    if (node.kind === "schema" && row.depth > 0) return refocus(node.id);
  };

  useImperativeHandle(
    ref,
    () => ({
      openLevels: (levels, fromSelected = false) => {
        if (!root) return;
        const fromKey = fromSelected ? (rows[selectedIndex]?.key ?? "root") : "root";
        const next = openLevelsFrom(graph, root, { direction, expanded, limits, collapseRepeats, pageSize, cache }, levels, fromKey);
        setState((s) => ({ ...s, expanded: next }));
      },
      asText: () => treeAsText(rows, direction),
      focus: () => scroller.current?.focus(),
    }),
    [root, rows, selectedIndex, graph, direction, expanded, limits, collapseRepeats, pageSize, cache],
  );

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const row = rows[selectedIndex];
    const keys: Record<string, () => unknown> = {
      ArrowDown: () => select(selectedIndex + 1),
      ArrowUp: () => select(selectedIndex - 1),
      Home: () => select(0),
      End: () => select(rows.length - 1),
      PageDown: () => select(selectedIndex + Math.max(1, Math.floor(viewport / rowHeight) - 1)),
      PageUp: () => select(selectedIndex - Math.max(1, Math.floor(viewport / rowHeight) - 1)),
      ArrowRight: () => (row?.open ? select(selectedIndex + 1) : toggle(row, true)),
      ArrowLeft: () => (row?.open ? toggle(row, false) : row && row.parent >= 0 && select(row.parent)),
      Enter: () => activate(selectedIndex),
      Backspace: () => goBack(),
    };
    if (event.key === "Tab" && !event.shiftKey && root?.kind === "schema") {
      keys.Tab = () => setDirection(direction === "contains" ? "usedBy" : "contains");
    }
    if ((event.key === "g" || event.key === "G") && onSwitchView) keys[event.key] = onSwitchView;
    const action = keys[event.key];
    if (!action) return;
    event.preventDefault();
    action();
  };

  // ── Rendering ─────────────────────────────────────────────────────────────
  const baseId = useId();
  const rowId = (index: number) => `${baseId}-row-${index}`;

  const typeLabel = (type: string, targets: string[]): ReactNode => {
    if (targets.length === 0) return type;
    const names = new Set(targets);
    return type.split(/([A-Za-z0-9_.\-/]+)/).map((part, i) =>
      names.has(part) ? (
        <button
          key={i}
          type="button"
          className="sgt-ref"
          tabIndex={-1}
          title={`Focus on ${part}`}
          onClick={(event) => {
            event.stopPropagation();
            refocus(part);
          }}
        >
          {part}
        </button>
      ) : (
        part
      ),
    );
  };

  const cyclePill = (index: number, text: string) => (
    <button
      type="button"
      tabIndex={-1}
      className="sgt-pill sgt-cycle"
      title="Already open on this path, so the tree stops here. Click to go to it."
      onClick={(event) => {
        event.stopPropagation();
        const target = cycleTarget(index);
        if (target !== undefined) jumpTo(target);
      }}
    >
      ↺ cycle · {text}
    </button>
  );

  const label = (row: TreeRow, index: number): ReactNode => {
    const node = row.node;
    if (row.more) {
      return (
        <button type="button" tabIndex={-1} className="sgt-more" onClick={() => showMore(row)}>
          Show {Math.min(pageSize, row.more.count)} more <span className="sgt-opt">of {row.more.count.toLocaleString()}</span>
        </button>
      );
    }
    const method = (m: string) => <span className={`sgt-method sgt-method-${m.toLowerCase()}`}>{m}</span>;
    switch (node.kind) {
      case "operation-root":
        return (
          <>
            {method(node.operation.method)}
            <span className="sgt-schema">{node.operation.path}</span>
          </>
        );
      case "operation":
        return (
          <>
            {method(node.operation.method)}
            <span className="sgt-name">{node.operation.path}</span>
            {node.operation.summary && <span className="sgt-desc">{node.operation.summary}</span>}
            <span className="sgt-push" />
            {node.roles.map((role) => (
              <span key={role} className="sgt-pill sgt-role">
                {role}
              </span>
            ))}
          </>
        );
      case "field":
        return (
          <>
            {node.slot && <span className="sgt-slot">{slotLabel(node.slot)}</span>}
            {/* Name, ? and : read as one token, so they share a span and no gap. */}
            <span className="sgt-key">
              {(!node.slot || node.slot.kind === "parameter") && <span className="sgt-name">{node.name}</span>}
              {!node.slot && !node.required && <span className="sgt-opt">?</span>}
              <span className="sgt-colon">:</span>
            </span>
            <span className="sgt-type" title={typeTitle(node.named, node.type, node.values)}>
              {typeLabel(node.type, node.targets)}
            </span>
            {node.inherited && (
              <span className="sgt-pill" title="Comes from allOf">
                from {node.inherited}
              </span>
            )}
            {node.cycle && cyclePill(index, cycleText(node.cycle))}
            {node.slot && node.slot.kind !== "parameter" && "media" in node.slot && node.slot.media && (
              <span className="sgt-pill">{node.slot.media}</span>
            )}
            {row.repeatOf !== undefined && repeatPill(row.repeatOf)}
            <span className="sgt-push" />
            {node.description && <span className="sgt-desc">{node.description}</span>}
          </>
        );
      case "cycle":
        return (
          <>
            {direction === "usedBy" ? holder(node.id, node.field) : variantLabel(node.id)}
            {cyclePill(index, cycleText(node))}
          </>
        );
      case "schema": {
        const description = row.depth > 0 && direction === "contains" ? graph.schemas.find((s) => s.id === node.id)?.description : undefined;
        return (
          <>
            {row.depth === 0 ? <span className="sgt-schema">{node.id}</span> : node.variant ? variantLabel(node.id) : holder(node.id, node.field)}
            {row.repeatOf !== undefined && repeatPill(row.repeatOf)}
            <span className="sgt-push" />
            {description && <span className="sgt-desc">{description.split("\n")[0]}</span>}
          </>
        );
      }
    }
  };
  const holder = (id: string, field: string | undefined) => (
    <span className="sgt-key">
      <span className="sgt-schema">{id}</span>
      {field &&
        (field.startsWith("(") ? (
          <span className="sgt-opt"> {field}</span>
        ) : (
          <>
            <span className="sgt-dot">.</span>
            <span className="sgt-name">{field}</span>
          </>
        ))}
    </span>
  );
  const variantLabel = (id: string) => (
    <>
      <span className="sgt-slot">one of</span>
      <span className="sgt-schema">{id}</span>
    </>
  );
  const repeatPill = (target: number) => (
    <button
      type="button"
      tabIndex={-1}
      className="sgt-pill sgt-repeat"
      title="Already open above. Click to go to it."
      onClick={(event) => {
        event.stopPropagation();
        jumpTo(target);
      }}
    >
      ↑ above
    </button>
  );

  const visible: ReactNode[] = [];
  for (let index = first; index < last; index += 1) {
    const row = rows[index]!;
    const expandable = row.expandable && row.repeatOf === undefined;
    visible.push(
      <div
        key={row.key}
        id={rowId(index)}
        role="treeitem"
        aria-level={row.depth + 1}
        aria-selected={index === selectedIndex}
        aria-expanded={expandable ? row.open : undefined}
        className={`sgt-row${flash?.index === index ? " sgt-flash" : ""}`}
        data-flash={flash?.index === index ? flash.n : undefined}
        style={{ top: index * rowHeight, height: rowHeight }}
        onClick={() => select(index)}
        onDoubleClick={() => activate(index)}
      >
        <span className="sgt-guides" aria-hidden>
          {row.lasts.map((isLast, d) => (
            <i key={d} className={`sgt-g${isLast ? " sgt-last" : ""}${d === row.lasts.length - 1 ? " sgt-elbow" : ""}`} />
          ))}
        </span>
        {expandable ? (
          <button
            type="button"
            tabIndex={-1}
            className="sgt-tw"
            aria-label={row.open ? "Close" : "Open"}
            aria-expanded={row.open}
            onClick={(event) => {
              event.stopPropagation();
              update({ selected: index, expanded: toggledSet(expanded, row.key) });
            }}
          />
        ) : (
          <span className="sgt-leaf" />
        )}
        {label(row, index)}
      </div>,
    );
  }

  return (
    <div
      ref={scroller}
      role="tree"
      tabIndex={0}
      aria-label={ariaLabel ?? (root ? `${direction === "usedBy" ? "Where" : "What"} ${focusId} ${direction === "usedBy" ? "is used" : root.kind === "operation-root" ? "sends and returns" : "contains"}` : "Schema tree")}
      aria-activedescendant={rows.length ? rowId(selectedIndex) : undefined}
      className={`sgt${className ? ` ${className}` : ""}`}
      style={{ height, ...style }}
      onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
      onKeyDown={onKeyDown}
    >
      <style>{CSS}</style>
      {root ? (
        <div style={{ position: "relative", height: rows.length * rowHeight + 8 }}>{visible}</div>
      ) : (
        <div className="sgt-empty">{focusId ? `Nothing called ${focusId} in this spec.` : "This spec has no schemas or operations."}</div>
      )}
    </div>
  );
});

/** The tooltip on a type: the simple schema it came from, and an enum's values in full. */
function typeTitle(named: string | undefined, type: string, values: unknown[] | undefined): string | undefined {
  const listed = values && values.length > 0 ? values.map((v) => JSON.stringify(v)).join(" | ") : undefined;
  if (!named && !listed) return undefined;
  if (!named) return listed !== type ? listed : undefined;
  return `${named}: ${listed ?? type}`;
}

function toggledSet(set: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(set);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

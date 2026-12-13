# Changelog

## 0.5.0

Schemas and operations can now be read as a tree. Contains lists every field
with its type and opens nested schemas in place. Used by lists every field that
holds a schema, up to the operations that send or return it. Cycles are caught
per path, so the tree is always finite. There's a React component,
`SchemaTreeView`, and a framework-free model behind it. See "Tree" in the README.

Each schema in the graph now has `links`, its references one per field, and
`operationUsage`, the operations that name it and in which role. The graph also
keeps the parsed document as `document`.

## 0.4.0

The canvas is laid out with ELK, which places the boxes and routes every line
around them. `layout="dagre"` keeps the previous layout.

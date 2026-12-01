# Patches

pnpm applies these patches on install through `patchedDependencies` in
`web/pnpm-workspace.yaml`. Licenses and attribution for the patched packages
are in `THIRD_PARTY_NOTICES.md`.

To change a patch:

```sh
pnpm patch <package>@<version> --edit-dir <dir>
# edit files in <dir>
pnpm patch-commit <dir>
```

| Package                             | Version | License    |
| ----------------------------------- | ------- | ---------- |
| `@pierre/diffs`                     | 1.7.2   | Apache-2.0 |
| `@pierre/trees`                     | 1.0.0   | Apache-2.0 |
| `@radix-ui/react-dismissable-layer` | 1.2.1   | MIT        |

## @pierre/diffs

- **Preview body slot.** Renders image, PDF, and media previews inside the code
  view. Each body is shown or hidden before the item is measured, so scroll
  targets use the real preview height.
- **Invalid-regex feedback.** Marks the find input as invalid, describes the
  error, and announces "Invalid regex".
- **Large-file editing.** Keeps contents and lines lazy, renders only the
  visible window, and does no whole-document work per keystroke.
- **Plain-text edit refresh.** Rewrites only changed rows, without
  full-document tokenization.
- **Gutter +.** Follows the hovered line, including after a render replaces it,
  and starts a comment draft on the pressed line.
- **Teardown order.** Keeps child instances registered until their editors and
  renderers finish cleanup, so switching folders does not notify an
  unregistered parent.

## @pierre/trees

- **Row actions.** Adds `FileTreeOptions.renderRowActions`. Pierre renders the
  buttons in its own rows and keeps ownership of DOM, selection, focus,
  search, sticky rows, and virtualization.
- **Lazy folders.** Loads folder children on demand.
- **Row elements.** Renders rows as `<div>` elements.
- **Truncation.** Splits text only at grapheme boundaries, keeping emoji
  sequences and combining marks whole.
- **Ignored entries.** Ignored files no longer mark their parent folders as
  changed.

## @radix-ui/react-dismissable-layer

- **Escape on a just-opened layer.** Escape closes the topmost dialog or menu
  even while it opens. Upstream binds Escape only to the layer that was
  topmost at its last render, so the parent briefly handles it.

Upstream 1.2.1 still has the bug. Remove this patch once a release fixes it.

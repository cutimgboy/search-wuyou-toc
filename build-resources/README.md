# TOC desktop app icons

Icon concept: a rounded blue app tile with a magnifying glass, connected candidate nodes, and a source star. It is designed for the `寻源助手` TOC desktop app and avoids text so it stays readable at small Windows/macOS sizes.

Files:

- `icon.svg` — editable vector source (full detail).
- `icon-small.svg` — simplified glyph (bold magnifier + handle, no candidate
  nodes/star) used only at 16/32 px, where the full detail muddies into a blob.
- `icon.png` / `icon-source-1024.png` — 1024×1024 RGBA source raster.
- `icon.ico` — Windows multi-size icon for Electron Builder.
- `icon.icns` — macOS icon for Electron Builder.
- `icon.iconset/` — intermediate macOS iconset generated from the PNG.

Size strategy: the 16 px and 32 px slots (in both `icon.ico` and `icon.iconset`)
are rendered from `icon-small.svg`; 48 px and up keep the full `icon.svg` design.

Regenerate (needs ImageMagick + `iconutil`): render `icon-small.svg` to a master
PNG, downscale it for 16/24/32, downscale `icon.png` for 48/64/128/256, then
`magick <the 7 pngs> icon.ico` and `iconutil -c icns icon.iconset -o icon.icns`.

Electron Builder references these files from `electron-builder.toc.yml`.

# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A browser-only viewer and toolbox for FBX files, built with Vite, TypeScript, three.js, three-mesh-bvh, meshoptimizer and fflate. It is made for big sculpts and scans (the reference sample has 11.7 million triangles in 342 MB).
- Models are parsed inside the browser and never uploaded.
- All user-facing text is Chinese: UI, toasts, the README, and `Error` messages, which are shown as toasts even when they are thrown in a worker or in `src/core`. Code comments and identifiers are English.
- Static meshes only. Skins, blend shapes and animation are detected and reported (`scene.ts`), not shown. A later version may route such files through three's FBXLoader.

## Commands

```bash
npm run dev                                 # Vite dev server on http://127.0.0.1:5290
npm start                                   # vite build (no typecheck) + vite preview on 127.0.0.1:5290, opens the browser
npm test                                    # vitest run; real-file tests are skipped unless FBX_SAMPLE is set
npx vitest run tests/thickness.test.ts      # a single test file
npx vitest run -t "despeckle"               # tests whose name matches
npm run typecheck                           # tsc on tsconfig.json (src, DOM) and tsconfig.node.json (tests, src/core and what tests import; no DOM)
npm run build                               # typecheck + vite build → dist/
FBX_SAMPLE=/path/model.fbx npm test         # acceptance on a real file (counts, bounds, proxy, BVH, edges)
```

- **Toolchain:** TypeScript v7 (native `tsc`); vitest 5 needs Node ≥ 22.12, and CI uses Node 24.
  - There is no linter or formatter, so `npm run typecheck` is the static check. Vitest does not type-check.
  - The tsconfigs are strict, with `noUnusedLocals`, `noUnusedParameters` and `verbatimModuleSyntax` (type-only imports need `import type`). A type error fails `npm run build`, and with it the deploy.
  - Style: 2 spaces, single quotes, lines up to about 180 characters.
- **Model files stay out of the repo:** `*.fbx`, `*.glb`, `*.gltf`, `*.stl`, `*.ply` and `*.obj` are gitignored. Samples are large and usually proprietary.
- For a big sample in Node tests, raise the heap: `NODE_OPTIONS=--max-old-space-size=6000`.
- **Don't time hot loops under vitest.** Its module transform reads every imported binding through a getter, which inflated the cost of the curvature fit's inner loop (that is why `curvature.ts` copies `NB_STRIDE` into a module constant). Bundle a script with `node_modules/.bin/rolldown` and run it in plain Node.

**URL parameters** (handled in `src/main.ts`):
- `?model=<url>&name=<file>` fetches and opens a model; it is also the share link (`src/remote.ts`, copied from step_viewer: CORS is required, cloud-drive links are refused with a hint, the HTTPS site cannot fetch `http://`).
- `?debug` exposes `window.fbxViewer` (the App, with `.model`, `.viewer`, `.analysis`, `.process`, `.exporter`, `.settings`) and `window.fbxViewerPick(x, y)`.

**Checking in a real browser:**
- `npm run build`, then `FBX_SAMPLE=/path/model.fbx npx vite preview --port 5291`. The dev and preview servers serve that file at `/__sample__` (and `FBX_SAMPLE2` at `/__sample2__`; see `vite.config.ts`), so `?model=/__sample__&name=x.fbx&debug` opens it.
- Headless Chrome needs a real GPU, or WebGL falls back to software rendering and 11 M triangles crawl: `--headless=new --ignore-gpu-blocklist --use-angle=vulkan --enable-features=Vulkan --ozone-platform=headless`.
- The model is ready for picking and analysis when `#bg-status` shows 已就绪 (BVHs built). Errors appear in `#toast`.
- Hand files to `#file-input` or `#compare-file` with the CDP command `DOM.setFileInputFiles`. To capture an export, patch `HTMLAnchorElement.prototype.click` and read the blob from the `<a download>` it was called on.
- Device-metrics overrides last only while the CDP session that set them stays attached.
- Time GPU work with `EXT_disjoint_timer_query_webgl2` around `viewer.renderNow()`, and frame rates with a `viewer.beforeRender` hook. A `readPixels` per frame serialises CPU and GPU and measures the readback instead.

## Deployment

**Pushing to `main` publishes the public site.** `.github/workflows/deploy.yml` runs `npm ci`, `npm test` and `npm run build`, then deploys `dist/` to GitHub Pages at https://tony1213.github.io/fbx-viewer/.
- The deploy step is retried inside the job, because deploy-pages sometimes doesn't find the artifact yet (actions/deploy-pages#451).
- If a deploy still fails, start a fresh run with `gh workflow run deploy.yml`. Re-running the failed job uploads a second artifact and then fails on finding two.

**Keep every URL relative.** `vite.config.ts` sets `base: './'`, so one build works both at `/` locally and under `/fbx-viewer/`. Workers are created with `new URL('./x.worker.ts', import.meta.url)`.

## Architecture

### Load pipeline

1. **`src/main.ts` (`App`)** wires the toolbar, tree, panels and shortcuts. It takes a file from the picker, drag and drop or a link, and hands it to `ModelLoader` (`src/loader.ts`). Every load gets a number; 取消 or a newer load terminates the worker, and a stale load must not touch the UI.
2. **`src/worker/fbx.worker.ts`** reads the `File` itself (no copy on the main thread) and runs `importFbx` (`src/core/fbx/import.ts`):
   - `binary.ts` / `ascii.ts` build the node tree. Arrays are only located (`FbxArray`: type, length, encoding, byte range) and decoded when used (`arrays.ts`): big compressed ones through the native `DecompressionStream`, small ones with fflate.
   - `scene.ts` resolves objects and connections; `transform.ts` is FBXLoader's `generateTransform` (pivots, pre/post rotation, geometric transforms).
   - `geometry.ts` turns each Geometry into `MeshData`. When every attribute is per vertex (sculpts and scans), vertices are shared as they are; otherwise corners are split by a typed-array hash of their attribute indices. Positions are Float32 relative to `MeshData.origin` (the bounding-box centre), colours are linear RGBA in normalized Uint16, and the index is Uint32 with one group per material.
   - When corners were split, `MeshData.weld` gives each vertex its control point. The mesh check, slices, simplification, crop and repair go through it, so UV seams and hard edges don't count as borders or break cut lines. Edits must carry it along.
   - The result's typed arrays are transferred, not copied.
3. **`src/viewer/model.ts` (`Model`)** builds the three.js scene: `NodeInfo` (tree), `GeometryEntry` (one per file geometry, shared by every node that draws it) and `MeshRecord` (a geometry drawn by one node).
4. **`App.startBackground`** then derives, one short-lived worker per job (`runTask`, `src/tasks.ts` → `src/worker/task.worker.ts`):
   - interaction proxies for models of 2 million triangles or more (`PROXY_BUDGET` 600k in total, meshoptimizer `simplifySloppy`);
   - indirect BVHs for picking and analysis;
   - wireframe edges, when the wireframe is on.
   It runs again after every edit, and a newer run cancels the older jobs.

### Invariants that span several files

- **Memory is the constraint.** A big file must open in one browser tab (about 4 GB of heap, often less):
  - never turn a whole file, an array or an export into one string (V8 strings end at about 537 million characters);
  - decode one array at a time, into typed arrays; never `push` per element;
  - exporters (`src/core/export/*`) yield chunks of a few MB, which `collect` gathers into Blobs of up to 64 MB;
  - `runTask` copies every array it is given unless the array is listed in `transfer`. Only transfer what the main thread no longer needs.
- **Coordinates and units:**
  - mesh space is file units relative to `MeshData.origin`, which is `rec.mesh.position`;
  - node transforms come from the file;
  - `model.root.matrix` is the user's placement (center / rotate / mirror / scale, `matrixAutoUpdate = false`), never baked into the geometry;
  - `model.mm` is millimetres per file unit (`core/units.ts`). ZBrush exports declare cm but are treated as mm; a unit the user picks is saved per file name and size (`fbx-viewer:units`);
  - every length shown goes through these. Heat values are stored in root-frame units and displayed × `model.mm × cbrt|det(root.matrix)|`; curvature (1/length) is divided by that factor, and draft angles are degrees.
- **Proxies** have their own compact vertex buffers (scattered access into a buffer of millions is slow on integrated GPUs). `GeometryEntry.proxyVertices` maps each proxy vertex to its full-mesh vertex, which is how per-vertex data (heat values, the quick analysis mode) moves between the two.
  - They are drawn while the camera moves: `viewer.moving` stays true until 220 ms after the last change, and a `beforeRender` hook in `main.ts` calls `model.setLowRes`.
- **BVHs are indirect** (`computeBoundsTree({ indirect: true })` / `core/bvh.ts`), so the index buffer keeps its triangle order: material groups, proxies and wireframe indices stay valid.
  - Built in a worker and posted back serialised; meshes of up to 150k triangles (`SMALL_TRIANGLES`) are built on the main thread.
  - Measuring, landmarks, thickness and draft wait for `model.bvhReady`. `picking.ts` patches `Mesh.prototype.raycast` with three-mesh-bvh's `acceleratedRaycast`.
  - `MeshBVH.deserialize` needs `version: 1` in the data.
- **Edits** (simplify, crop, clean-up) go through `model.applyEdit(label)`, which keeps up to 4 undo steps (`MAX_UNDO`; each may hold a full mesh). `App.afterEdit` then drops analysis results (`analysis.invalidate()`) and restarts the background jobs.
  - Simplification (`edit/simplify.ts`) needs about 110 bytes per triangle in meshoptimizer: 1.3 GB in one go for the sample. Material groups above 1.5M triangles are cut into slabs, simplified in parallel workers with their shared seams locked. Unless the target keeps a quarter of the triangles or more, a final pass over the joined result then frees the seams.
- **`src/core` is pure and DOM-free.** `tsconfig.node.json` type-checks it without the DOM lib, and the same code runs in workers, on the main thread and in Node tests. Any module a test imports is checked the same way. That is why `src/core/compare-file.ts` holds the comparison-file reading and `src/viewer/compare.ts` only adds the DOM parts. `src/viewer/heatmap.ts` imports three.js only.
- **Rendering is on demand:** after changing anything visible, call `viewer.requestRender()`; screenshots use `renderNow()`.

### Materials and heat maps

- Every material is double-sided. The shared `backface` uniforms (`materials.ts`) tint back faces through `onBeforeCompile` without recompiling: the red highlight (strict), or the section's cut look.
  - A back face whose smooth normal faces the eye is a fold, not the inside, and is shaded normally.
  - Heat materials skip the red highlight, because their colours are the data.
- Heat maps are a `heat` vertex attribute coloured in the shader (`heatmap.ts`). `writeHeat` reuses the attribute, so no GPU buffer is left behind.
  - `NO_VALUE` (2^100) means none; `hasValue` tests |v| < 1e29.
  - The scale lives in the shared `heatUniforms`.
  - `heatVertexColors` is the CPU twin of the shader's colouring, used to export a heat map as vertex colours. Keep the two in step.
  - `uHeatMode`: 0 sequential (thickness), 1 diverging (deviation, curvature), 2 draft. In mode 2 the vertex shader takes a draft value's undercut offset out and flags the corner (`vHeatUndercut`): interpolated as it is, a value near 1000 would sweep through every colour across the triangle.
- `Model.setHeat(values, proxyOnly, kind)`: a quick result has values on the proxies only, and `heatProxyOnly` then draws the proxies at rest too.

### Tools (`src/ui/tools.ts`, `src/viewer/{measure,section,landmarks}.ts`)

- The section outline (with its perimeter and area) and the tape measure along the surface both cut the mesh with a plane: `slice` in `core/analysis/slice.ts`, which walks the BVH.
- Hover feedback (the point under the cursor, a measurement's line to it) is plain DOM over the canvas (`screen-overlay.ts`). Redrawing a sculpt of ten million triangles takes a quarter of a second, so hover feedback must never request a render.

### Analysis (`src/ui/analysis-panel.ts`, `src/core/analysis/*`)

- **Mesh check** (`topology.ts`): edges are sorted as numbers and counted.
  - Count 1 is a border edge; more than 2 is non-manifold. Unbalanced edge directions mean the mesh is not closed; volume is only reported for a closed mesh.
  - Clean-up is `edit/repair.ts`.
- **Thickness** (`thickness.ts`) walks every crossing along the inward normal instead of taking the first hit, because sculpts are full of clutter:
  - back-to-back sheets and duplicates inside the material cancel out;
  - a re-entry soon after an exit (`TEXTURE_GAP`, 25% of the distance so far: pores, grazed creases) is skipped;
  - the search starts at 1.5 × the last wall and widens only when needed (precise mode on the sample: 46 s → 27 s).
  - `despeckle` (`heat.ts`) then replaces isolated outliers by their neighbours' median, but keeps a vertex that has at least 2 neighbours within 30% of its value. A median filter erases one-vertex-wide thin features; this rule doesn't.
- **Deviation** (`deviation.ts`): the signed distance from each vertex to the comparison mesh, positive on the side its normals point to (outside).
  - Comparison files are read by `compare-file.ts`, re-centred, and placed as a child of `model.root` in the same frame.
  - Simplified vertices lie on the original surface. To measure a simplification, open the simplified file on the original model, not the other way round.
- **Neighbourhoods** (`neighbors.ts`) for curvature and the draft's smoothed normals:
  - samples are binned in cells of r/2 and packed (position + unit normal) in key order, (z, y, x) with padded rows, so the 5 × 5 × 5 cells around a query are 25 contiguous stretches;
  - queries go cell by cell in the same key order, so one pair of forward-only cursors per row finds the stretches without lookups;
  - gathering scattered vertices per neighbourhood used to cost more than the fits (quick curvature on the sample: 29 s → 5 s).
- **Curvature** (`curvature.ts`): `fitSurface` fits the shape operator S (normals against offsets on the tangent plane, biweight (1 − d²/r²)², one pass).
  - Neighbours facing more than 120° away are dropped: they are the other wall of a thin shell.
  - When r is over 7.5 mean edge lengths, neighbourhoods use samples about r/5 apart instead of every vertex (`sampleSpacing`, about 120 per neighbourhood).
  - Where a fit fails for want of neighbours (coarse parts of a mesh), it is retried at 2, 4 and 8 × r.
- **Draft** (`draft.ts`): the angle is asin(n·pull) of the normal averaged over the detail radius (the fit's normal, carried back to the point).
  - Undercut: a ray from just off the surface, along the pull where the surface faces it and against it elsewhere, hits the model. Stored as the angle ± `UNDERCUT` (1000). Precise hover read-outs take the nearest corner, not an interpolation.
  - A result holds for one turn of the placement: turning or mirroring the model drops it.
- **Shares by area:** draft and curvature summaries weight each vertex by its area (`vertexAreas`). Counting vertices made quick and precise disagree (undercut 25% vs 8% on the sample) because the proxy keeps relatively more vertices in coarse parts. Curvature weights are capped at πr², because a fit says nothing about a big flat triangle around it (the neck's planar cut).
- **Modes:** quick computes the proxy vertices only; precise computes every vertex, split over 2 workers above 400k vertices (each holds a copy of the mesh and its BVH).
- Jobs carry an epoch: a newer job, an edit or a new model discards older results. A unit change re-places the comparison and drops a deviation result; a placement change only rescales the numbers shown (and drops a draft result if it turned the model).
- Time estimates come from `US_PER_*` in `analysis-panel.ts` (µs per vertex). They and the README's speed table are measured on the reference sample: re-measure both when an analysis gets faster or slower.
- A new heat-map analysis touches:
  - the task and its result type (`worker/tasks.ts`), and its case in `task.worker.ts`;
  - `HeatKind` (`viewer/model.ts`) and `HEAT_NAME` (`ui/export-panel.ts`);
  - the scale, shader mode, `heatVertexColors` and legend (`viewer/heatmap.ts`);
  - a tab and pane in `index.html`;
  - in `analysis-panel.ts`: running it, the summary, scale inputs and the hover read-out.

### UI

- The page skeleton (toolbar, panels, help) is static markup in `index.html`. `App` looks elements up by id with `$()`, which throws when one is missing.
- Clicks on `[data-action]` elements go through `App.runAction`, then `tools` → `process` → `analysis` → `exporter`, each returning whether it handled the action.
- The toolbar stays on one row down to 1280 px only because `style.css` compacts it in two steps (below 1660 px and below 1360 px). Re-measure after adding toolbar buttons.
- The analysis tabs are two-character labels (full names in `title`): five longer ones wrap in the panel's width.
- localStorage keeps the settings, the units chosen per file, the export choices and the landmarks per file, under `fbx-viewer:settings`, `fbx-viewer:units`, `fbx-viewer:export` and `fbx-viewer:landmarks:<name>|<size>`.

## Tests

- **Synthetic tests:** most of `tests/*.test.ts` cover `src/core` with synthetic data.
  - `tests/helpers/fbx-writer.ts` writes binary (7400 and 7500 headers, raw or zlib arrays) and ASCII FBX from a compact scene description.
  - `tests/helpers/meshes.ts` makes test meshes (spheres, merged soups, their BVHs and `MeshData`).
- **Real-file tests:** `tests/sample.test.ts` imports the file named by `FBX_SAMPLE`. For the reference sample `脸皮1201-C.fbx` (ZBrush, 5,843,920 vertices, 11,694,199 triangles), it checks the counts, bounds and mm size, then builds the proxy, BVH and edges.

## Conventions

- Commit messages: `feat: …`, `fix: …`, `ci: …`, `docs: …`, with the description in Chinese.
- Dev and preview servers bind to 127.0.0.1:5290 only (5280 belongs to step_viewer).

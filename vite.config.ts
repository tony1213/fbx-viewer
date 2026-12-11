import { createReadStream, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { defineConfig, type Plugin } from 'vitest/config';

/**
 * Dev / preview only: GET /__sample__ streams the file named by FBX_SAMPLE (and /__sample2__ the one named by
 * FBX_SAMPLE2), so a local model opens with ?model=/__sample__ in browser tests. Both servers bind to
 * 127.0.0.1, and none of this ends up in dist/.
 */
function samplePlugin(): Plugin {
  const routes: Record<string, string | undefined> = {
    '/__sample__': process.env.FBX_SAMPLE,
    '/__sample2__': process.env.FBX_SAMPLE2,
  };
  const handler = (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const path = (req.url ?? '').split('?')[0];
    const file = routes[path];
    if (!file) return next();
    try {
      const { size } = statSync(file);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size), 'Cache-Control': 'no-store' });
      createReadStream(file).pipe(res);
    } catch {
      res.statusCode = 404;
      res.end();
    }
  };
  return {
    name: 'fbx-sample',
    configureServer: (server) => void server.middlewares.use(handler),
    configurePreviewServer: (server) => void server.middlewares.use(handler),
  };
}

export default defineConfig({
  // relative paths: one build runs at / locally and under /fbx-viewer/ on GitHub Pages
  base: './',
  plugins: [samplePlugin()],
  // local only, so models are never exposed to the LAN. 5290: 5280 belongs to step_viewer, 517x/518x are taken
  server: { host: '127.0.0.1', port: 5290 },
  preview: { host: '127.0.0.1', port: 5290 },
  worker: { format: 'es' },
  build: { target: 'es2022', chunkSizeWarningLimit: 2000 },
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 600_000,
  },
});

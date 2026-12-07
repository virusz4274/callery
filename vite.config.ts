import { defineConfig, normalizePath, type Plugin } from "vite";
import vinext from "vinext";
import { cloudflare } from "@cloudflare/vite-plugin";
import { imagesOptimizer } from "@vinext/cloudflare/images/images-optimizer";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import nextConfig from "./next.config";

// next.config.ts sets `output: "standalone"` for the Docker/Node deployment.
// vinext honors that by emitting a Node standalone bundle from dist/ — which
// conflicts with the Cloudflare Workers build (output goes to .cloudflare/).
// Pass the same config through with `output` stripped so the Workers build
// skips standalone emission. Next.js builds are unaffected (they still load
// next.config.ts from disk with `output: "standalone"` intact).
const { output: _output, ...vinextNextConfig } = nextConfig as Record<string, unknown>;
void _output;

const brandImageModule = normalizePath(fileURLToPath(new URL("./src/lib/brand-image.ts", import.meta.url)));
const brandWordmarkPath = fileURLToPath(new URL("./public/brand/callery-wordmark.png", import.meta.url));
const serviceWorkerSource = fileURLToPath(new URL("./src/app/sw.ts", import.meta.url));

function workerPwa(): Plugin {
  return {
    name: "callery:worker-pwa",
    apply: "build",
    async writeBundle(output, bundle) {
      if (this.environment.name !== "client" || !output.dir) return;
      const entries = Object.keys(bundle).filter(file => file.startsWith("_next/static/") && /\.(?:js|css)$/.test(file))
        .map(file => ({ url: `/${file}`, revision: null }));
      if (!entries.length) throw new Error("No browser build assets were available for the Worker service worker.");
      const require = createRequire(import.meta.url);
      const esbuild = createRequire(require.resolve("tsx"))("esbuild");
      const result = await esbuild.build({ entryPoints: [serviceWorkerSource], bundle: true, write: false,
        platform: "browser", format: "iife", minify: true, define: { "self.__SW_MANIFEST": JSON.stringify(entries) } });
      await writeFile(join(output.dir, "sw.js"), result.outputFiles[0].contents);
    },
  };
}

export default defineConfig({
  environments: {
    // The AWS SDK's large ESM graph hangs the workerd dev runner when loaded
    // module-by-module; prebundle it (dev only, production builds bundle it).
    rsc: { optimizeDeps: { include: ["@aws-sdk/client-s3", "@aws-sdk/s3-request-presigner"] } },
    ssr: { optimizeDeps: { include: ["@aws-sdk/client-s3", "@aws-sdk/s3-request-presigner"] } },
  },
  plugins: [
    {
      name: "callery:brand-image",
      // Workers' filesystem contains bundled modules, not the public assets
      // directory. Embed the same logo at build time so importing social-image
      // routes never tries to read a missing file during Worker startup.
      load(id) {
        if (normalizePath(id) !== brandImageModule) return;
        this.addWatchFile(brandWordmarkPath);
        const wordmark = `data:image/png;base64,${readFileSync(brandWordmarkPath, "base64")}`;
        return `export const brandWordmarkSrc = ${JSON.stringify(wordmark)};`;
      },
    },
    vinext({
      nextConfig: vinextNextConfig,
      images: { optimizer: imagesOptimizer() },
    }),
    workerPwa(),
    cloudflare({
      viteEnvironment: {
        name: "rsc",
        childEnvironments: ["ssr"],
      },
    }),
  ],
});

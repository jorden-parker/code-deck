import { defineConfig, type Plugin } from "vitest/config";
import react from "@vitejs/plugin-react";
import { injectInspectorScript } from "./src/utils/inspector.ts";

const host = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
  ?.TAURI_DEV_HOST;

const STRIPPED_HEADERS = new Set([
  "x-frame-options",
  "content-security-policy",
  "content-security-policy-report-only",
  "content-length",
  "content-encoding",
  "transfer-encoding",
  "connection",
]);

function validateLocalhostTarget(rawTarget: string): URL | null {
  if (!rawTarget.trim()) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawTarget);
  } catch {
    return null;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== "http:" ||
    (hostname !== "localhost" && hostname !== "127.0.0.1") ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    return null;
  }
  return parsed;
}

function injectBaseTagIfMissing(html: string, baseHref: string): string {
  if (/<base[\s>]/i.test(html)) {
    return html;
  }
  const escapedHref = baseHref.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  const baseTag = `<base href="${escapedHref}">`;
  const headMatch = /<head(\s[^>]*)?>/i.exec(html);
  if (headMatch) {
    const insertAt = headMatch.index + headMatch[0].length;
    return `${html.slice(0, insertAt)}${baseTag}${html.slice(insertAt)}`;
  }
  return html;
}

type MiddlewareRequest = {
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
};

function codedeckPreviewProxyPlugin(): Plugin {
  return {
    name: "codedeck-preview-proxy",
    configureServer(server) {
      server.middlewares.use((rawReq, res, next) => {
        const req = rawReq as unknown as MiddlewareRequest;
        const reqUrl = req.url ?? "/";
        const parsedReq = new URL(reqUrl, "http://127.0.0.1");
        if (parsedReq.pathname !== "/__codedeck_preview") {
          next();
          return;
        }

        const targetParam = parsedReq.searchParams.get("target") ?? "";
        const nonce = parsedReq.searchParams.get("nonce") ?? "";
        const target = validateLocalhostTarget(targetParam);

        if (!target) {
          res.statusCode = 403;
          res.setHeader("content-type", "text/plain; charset=utf-8");
          res.end("Forbidden: preview target must be http://localhost or http://127.0.0.1");
          return;
        }

        void (async () => {
          try {
            const forwardHeaders: Record<string, string> = {};
            const accept = req.headers?.accept;
            if (typeof accept === "string" && accept) {
              forwardHeaders.accept = accept;
            }
            const acceptLang = req.headers?.["accept-language"];
            if (typeof acceptLang === "string" && acceptLang) {
              forwardHeaders["accept-language"] = acceptLang;
            }

            const upstream = await fetch(target.toString(), {
              redirect: "manual",
              headers: forwardHeaders,
            });

            if (upstream.status >= 300 && upstream.status < 400) {
              const location = upstream.headers.get("location");
              if (location) {
                const resolved = new URL(location, target);
                const validRedirect = validateLocalhostTarget(resolved.toString());
                if (!validRedirect) {
                  res.statusCode = 403;
                  res.setHeader("content-type", "text/plain; charset=utf-8");
                  res.end("Forbidden: redirect target outside localhost");
                  return;
                }
                res.statusCode = upstream.status;
                res.setHeader(
                  "location",
                  `/__codedeck_preview?target=${encodeURIComponent(validRedirect.toString())}&nonce=${encodeURIComponent(nonce)}`,
                );
                res.end();
                return;
              }
            }

            upstream.headers.forEach((value, key) => {
              if (!STRIPPED_HEADERS.has(key.toLowerCase())) {
                res.setHeader(key, value);
              }
            });

            const contentType = (upstream.headers.get("content-type") ?? "").toLowerCase();
            if (contentType.includes("text/html")) {
              const html = await upstream.text();
              const baseHref = new URL("./", target).toString();
              const withBase = injectBaseTagIfMissing(html, baseHref);
              const injected = injectInspectorScript(withBase, nonce);
              res.statusCode = upstream.status;
              res.setHeader("content-type", "text/html; charset=utf-8");
              res.end(injected);
              return;
            }

            const bytes = new Uint8Array(await upstream.arrayBuffer());
            res.statusCode = upstream.status;
            res.end(bytes);
          } catch (err) {
            const msg = err instanceof Error ? err.message : "Upstream localhost request failed";
            res.statusCode = 502;
            res.setHeader("content-type", "text/plain; charset=utf-8");
            res.end(`Preview proxy error: ${msg}`);
          }
        })();
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), codedeckPreviewProxyPlugin()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || "127.0.0.1",
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.test.{ts,tsx}"],
  },
});

import { serveMedia } from "./pages-media-response.mjs";

export function createWorker(manifest) {
  return {
    fetch(request, env, context) {
      const path = new URL(request.url).pathname;
      if (!/^\/atlas\/(img|thumb|audio)\//.test(path)) {
        return env.ASSETS.fetch(request);
      }
      return serveMedia(
        request,
        {
          kv: env.ATLAS_KV,
          assets: env.ASSETS,
          waitUntil: (promise) => context.waitUntil(promise),
        },
        manifest,
      );
    },
  };
}

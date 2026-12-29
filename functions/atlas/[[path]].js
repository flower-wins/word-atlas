import {
  packs,
  packKeys,
  packSizes,
  entries,
  buildTime,
  writeEnabled,
} from "../../.pages-generated/media-index.mjs";
import { serveMedia } from "../../scripts/pages-media-response.mjs";

export function onRequest(context) {
  return serveMedia(
    context.request,
    {
      kv: context.env.ATLAS_KV,
      assets: context.env.ASSETS,
      waitUntil: (promise) => context.waitUntil(promise),
    },
    { packs, packKeys, packSizes, entries, buildTime, writeEnabled },
  );
}

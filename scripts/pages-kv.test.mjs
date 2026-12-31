import assert from "node:assert/strict";
import {
  access,
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { packMedia, preparePages } from "./pages-kv.mjs";
import { serveMedia } from "./pages-media-response.mjs";

const fixtures = {
  "img/word.webp": "image bytes",
  "thumb/word.webp": "thumbnail bytes",
  "audio/uk/word.mp3": "audio example bytes",
};

async function writeFixtures(root, files) {
  for (const [key, content] of Object.entries(files)) {
    const path = join(root, key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
}

test("KV hydrates stable slots, serves ranges, and replaces changed packs without accumulating versions", async () => {
  const root = await mkdtemp(join(tmpdir(), "atlas-media-test-"));
  try {
    const source = join(root, "atlas");
    const output = join(root, "dist");
    await writeFixtures(source, fixtures);
    const first = await packMedia(source, output);
    const second = await packMedia(source, output);
    assert.deepEqual(first, second);

    for (const [key, content] of Object.entries(fixtures)) {
      const [packIndex, offset, size] = first.entries[key];
      const pack = await readFile(join(output, first.packs[packIndex]));
      assert.equal(pack.length, first.packSizes[packIndex]);
      assert.equal(pack.subarray(offset, offset + size).toString(), content);
    }

    const objects = new Map();
    const tasks = [];
    let assetReads = 0;
    const kv = {
      async getWithMetadata(key, options) {
        assert.equal(options.type, "arrayBuffer");
        return objects.get(key) ?? { value: null, metadata: null };
      },
      async put(key, data, options) {
        assert.equal(options.expirationTtl, 30 * 24 * 60 * 60);
        objects.set(key, { value: data, metadata: options.metadata });
      },
    };
    const assets = {
      async fetch(url) {
        assetReads++;
        return new Response(
          await readFile(join(output, url.pathname.slice(1))),
        );
      },
    };
    const initial = { ...first, buildTime: 100, writeEnabled: true };
    const serve = (key, init, media = initial, storage = kv) =>
      serveMedia(
        new Request(`https://example.test/atlas/${key}`, init),
        {
          kv: storage,
          assets,
          waitUntil: (promise) => tasks.push(promise),
        },
        media,
      );

    // The first read succeeds with an empty KV. Subsequent reads use KV.
    for (const [key, content] of Object.entries(fixtures)) {
      const response = await serve(key);
      assert.equal(response.status, 200);
      assert.equal(await response.text(), content);
      assert.equal(
        response.headers.get("Content-Length"),
        String(content.length),
      );
      await Promise.all(tasks.splice(0));
    }
    assert.equal(objects.size, new Set(first.packKeys).size);
    const coldReads = assetReads;
    const partial = await serve("audio/uk/word.mp3", {
      headers: { Range: "bytes=6-12" },
    });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get("X-Atlas-Media-Source"), "kv");
    assert.equal(partial.headers.get("Content-Range"), "bytes 6-12/19");
    assert.equal(await partial.text(), "example");
    const suffix = await serve("audio/uk/word.mp3", {
      headers: { Range: "bytes=-5" },
    });
    assert.equal(await suffix.text(), "bytes");
    assert.equal(assetReads, coldReads);
    assert.equal(
      (await serve("audio/uk/word.mp3", { headers: { Range: "bytes=99-" } }))
        .status,
      416,
    );
    assert.equal(
      (await serve("audio/uk/word.mp3", { method: "HEAD" })).headers.get(
        "Content-Type",
      ),
      "audio/mpeg",
    );
    assert.equal((await serve("unknown")).status, 404);
    assert.equal(
      (await serve("img/word.webp", { method: "POST" })).status,
      405,
    );
    const image = await serve("img/word.webp");
    assert.equal(
      (
        await serve("img/word.webp", {
          headers: { "If-None-Match": image.headers.get("ETag") },
        })
      ).status,
      304,
    );

    // A missing binding or unavailable KV does not break static media access.
    const cold = await serve(
      "audio/uk/word.mp3",
      { headers: { Range: "bytes=0-4" } },
      initial,
      null,
    );
    assert.equal(cold.status, 206);
    assert.equal(await cold.text(), "audio");
    const unavailable = {
      getWithMetadata: async () => {
        throw new Error("KV down");
      },
      put: async () => {
        throw new Error("KV down");
      },
    };
    const fallback = await serve("img/word.webp", {}, initial, unavailable);
    assert.equal(await fallback.text(), fixtures["img/word.webp"]);
    await Promise.all(tasks.splice(0));
    const rejectedWrite = {
      getWithMetadata: async () => ({ value: null, metadata: null }),
      put: async () => {
        throw new Error("KV daily limit");
      },
    };
    assert.equal(
      await (await serve("img/word.webp", {}, initial, rejectedWrite)).text(),
      fixtures["img/word.webp"],
    );
    await Promise.all(tasks.splice(0));

    // A changed file produces a new pack without invalidating an older deployment.
    await writeFile(join(source, "img/word.webp"), "updated image bytes");
    const changed = {
      ...(await packMedia(source, output)),
      buildTime: 200,
      writeEnabled: true,
    };
    assert.deepEqual(changed.packKeys, first.packKeys);
    assert.equal(
      changed.packs.filter((key) => !first.packs.includes(key)).length,
      1,
    );
    assert.equal(
      await (await serve("img/word.webp", {}, changed)).text(),
      "updated image bytes",
    );
    await Promise.all(tasks.splice(0));
    assert.equal(objects.size, new Set(first.packKeys).size);
    const changedSlot = changed.packKeys[changed.entries["img/word.webp"][0]];
    assert.equal(objects.get(changedSlot).metadata.buildTime, 200);
    assert.equal(
      await (await serve("img/word.webp")).text(),
      fixtures["img/word.webp"],
    );
    await Promise.all(tasks.splice(0));
    assert.equal(objects.get(changedSlot).metadata.buildTime, 200);
    const preview = { ...initial, buildTime: 300, writeEnabled: false };
    assert.equal(
      await (await serve("img/word.webp", {}, preview)).text(),
      fixtures["img/word.webp"],
    );
    await Promise.all(tasks.splice(0));
    assert.equal(objects.get(changedSlot).metadata.buildTime, 200);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pages output retains the dataset and removes original media after packing", async () => {
  const root = await mkdtemp(join(tmpdir(), "atlas-pages-test-"));
  try {
    const dist = join(root, "dist");
    const atlas = join(dist, "atlas");
    await writeFixtures(atlas, {
      ...fixtures,
      "entries/0.json": "{}",
      "index.json": "{}",
    });
    await writeFile(join(dist, "sw.js"), 'const VERSION = "atlas-v2";');
    // An unsuccessful pack build leaves all original media intact.
    await writeFile(
      join(atlas, "img/word.webp"),
      Buffer.alloc(16 * 1024 * 1024 + 1),
    );
    await assert.rejects(preparePages(dist), /Unexpected media file size/);
    await access(join(atlas, "img/word.webp"));
    await writeFile(join(atlas, "img/word.webp"), fixtures["img/word.webp"]);

    const result = await preparePages(dist);
    assert.equal(Object.keys(result.entries).length, 3);
    await assert.rejects(access(join(atlas, "img")), { code: "ENOENT" });
    await access(join(atlas, "index.json"));
    await access(join(atlas, "entries/0.json"));
    for (const key of result.packs) await access(join(dist, key));
    const routes = JSON.parse(
      await readFile(join(dist, "_routes.json"), "utf8"),
    );
    assert.deepEqual(routes.include, [
      "/atlas/img/*",
      "/atlas/thumb/*",
      "/atlas/audio/*",
    ]);
    assert.match(
      await readFile(join(dist, "sw.js"), "utf8"),
      /atlas-pages-[a-f0-9]{16}/,
    );
    // Exercise the exact self-contained Pages deployment artifact, without
    // a generated source file or a /functions directory at deployment time.
    await writeFile(join(root, "package.json"), '{"type":"module"}');
    const { default: worker } = await import(
      pathToFileURL(join(dist, "_worker.js")).href
    );
    const env = {
      ASSETS: {
        async fetch(input) {
          const url = new URL(input instanceof Request ? input.url : input);
          return new Response(
            await readFile(join(dist, url.pathname.slice(1))),
          );
        },
      },
    };
    const context = { waitUntil() {} };
    const audio = await worker.fetch(
      new Request("https://example.test/atlas/audio/uk/word.mp3", {
        headers: { Range: "bytes=0-4" },
      }),
      env,
      context,
    );
    assert.equal(audio.status, 206);
    assert.equal(await audio.text(), "audio");
    assert.equal(audio.headers.get("X-Atlas-Media-Source"), "pages");
    const dataset = await worker.fetch(
      new Request("https://example.test/atlas/index.json"),
      env,
      context,
    );
    assert.equal(await dataset.text(), "{}");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

const dist = new URL("../dist/", import.meta.url);
const readJson = async (url) => JSON.parse(await readFile(url, "utf8"));
const readMember = (archive, path) =>
  execFileSync("tar", ["--force-local", "-xOf", archive, `package/${path}`], { encoding: "utf8" });

test("catalog releases use exact, integrity-checked tarballs under their registry", async () => {
  const index = await readJson(new URL("index.json", dist));
  assert.equal(index.format, 1);
  assert.ok(index.items.length);
  for (const item of index.items) {
    const packument = await readJson(new URL(`registry/${item.name}`, dist));
    assert.equal(packument.name, item.name);
    assert.equal(packument["dist-tags"].latest, item.versions[0].version);
    for (const target of item.versions) {
      const release = packument.versions[target.version];
      assert.equal(release.name, target.name);
      assert.equal(release.version, target.version);
      const archivePath = `-/tarballs/${target.name}-${target.version}.tgz`;
      const archiveFile = fileURLToPath(new URL(`registry/${archivePath}`, dist));
      const packageJson = JSON.parse(readMember(archiveFile, "package.json"));
      const document = JSON.parse(
        readMember(archiveFile, packageJson.kem.manifest.slice(2)),
      );
      assert.equal(document.id, target.id);
      assert.equal(document.apiVersion, target.apiVersion);

      const registry = new URL(target.registry);
      assert.equal(registry.protocol, "https:");
      assert.ok(registry.pathname.endsWith("/registry/"));
      assert.equal(release.dist.tarball, new URL(archivePath, registry).href);
      const archive = await readFile(new URL(`registry/${archivePath}`, dist));
      const digest = createHash("sha512").update(archive).digest("base64");
      assert.equal(release.dist.integrity, `sha512-${digest}`);
    }
  }
});

test("the local player npm archive contains the ESM client and API v1 host", async () => {
  const index = await readJson(new URL("index.json", dist));
  const player = index.items.find(({ id }) => id === "local-player");
  assert.equal(player?.title, "本地播放器");
  assert.equal(player.name, "kem-local-player");
  assert.ok(player.versions.some(({ version }) => version === "1.0.0"));

  const packument = await readJson(new URL(`registry/${player.name}`, dist));
  const latest = player.versions[0].version;
  assert.equal(latest, "1.2.0");
  const archive = fileURLToPath(new URL(`registry/-/tarballs/${player.name}-${latest}.tgz`, dist));
  const members = execFileSync("tar", ["--force-local", "-tf", archive], { encoding: "utf8" });
  assert.match(members, /package\/host\.mjs/);
  assert.match(members, /package\/dist\/client\.js/);
  assert.match(members, /package\/dist\/chunks\//);
  const fields = JSON.parse(readMember(archive, "package.json"));
  assert.equal(fields.author, "kino");
  assert.equal(fields.version, latest);
  assert.deepEqual(fields.kem, packument.versions[latest].kem);
  const document = JSON.parse(readMember(archive, fields.kem.manifest.slice(2)));
  assert.deepEqual(document.client, {
    root: "./dist",
    entry: "./client.js",
    label: "本地播放器",
  });
  const host = readMember(archive, document.host.slice(2));
  assert.match(host, /export\s*\{?\s*default/);
  const client = readMember(archive, `dist/${document.client.entry.slice(2)}`);
  assert.match(client, /export\s*\{[^}]*\bdefault\b[^}]*\}/);
});

test("the local lyrics npm archive contains the ESM client and host", async () => {
  const index = await readJson(new URL("index.json", dist));
  const lyrics = index.items.find(({ id }) => id === "local-lyrics");
  assert.equal(lyrics?.name, "kem-local-player-lyrics");
  assert.equal(lyrics.versions[0].version, "0.1.1");
  const packument = await readJson(new URL(`registry/${lyrics.name}`, dist));
  const latest = lyrics.versions[0].version;
  const archive = fileURLToPath(new URL(`registry/-/tarballs/${lyrics.name}-${latest}.tgz`, dist));
  const members = execFileSync("tar", ["--force-local", "-tf", archive], { encoding: "utf8" });
  assert.match(members, /package\/host\.mjs/);
  assert.match(members, /package\/dist\/client\.js/);
  const fields = JSON.parse(readMember(archive, "package.json"));
  assert.deepEqual(fields.kem, packument.versions[latest].kem);
  const document = JSON.parse(readMember(archive, fields.kem.manifest.slice(2)));
  assert.deepEqual(document.client, {
    root: "./dist",
    entry: "./client.js",
    label: "歌词",
    requires: ["local-player"],
  });
});

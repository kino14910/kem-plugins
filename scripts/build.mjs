import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = await realpath(fileURLToPath(new URL("..", import.meta.url)));
const plugins = join(root, "plugins");
const npmCli = process.env.npm_execpath;
const title = "KEM 插件市场";

function siteUrl(raw) {
  const url = raw && URL.parse(raw);
  // Match the Host's HTTPS registry path rules and retain the Pages project prefix.
  if (
    !url ||
    !/^https:\/\/[^/]/i.test(raw) ||
    /[\s\p{Cc}\p{Bidi_Control}\\?#]/u.test(raw) ||
    raw.slice(8).split("/", 1)[0].includes("@") ||
    !/^\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]*$/.test(url.pathname)
  ) {
    throw new Error(
      "Set MARKET_BASE_URL to the HTTPS site URL, e.g. https://example.github.io/kem-plugins/",
    );
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  if (new URL("registry/", url).href.length > 2048) throw new Error("MARKET_BASE_URL is too long");
  return url;
}

async function subdirectories(path) {
  return (await readdir(path, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function compareVersions(a, b) {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

function validText(text, limit) {
  return (
    typeof text === "string" &&
    text.length <= limit &&
    text.trim() &&
    !/[\p{Cc}\p{Bidi_Control}]/u.test(text)
  );
}

function validClientPath(value, extension) {
  return (
    typeof value === "string" &&
    value.length <= 240 &&
    value.startsWith("./") &&
    extension.test(value) &&
    value.slice(2).split("/").every((part) =>
      part &&
      !/[. ]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)|[\\:<>"|?*%#\p{Cc}]/iu.test(part)
    )
  );
}

async function validateClient(directory, client) {
  // Keep the market's checks in sync with the Host's API v1 client manifest.
  const { root, entry, label, requires } = client ?? {};
  if (
    !client ||
    typeof client !== "object" ||
    Array.isArray(client) ||
    !validClientPath(entry, /\.(?:html?|m?js)$/i) ||
    !validText(label, 80) ||
    /\p{Cf}/u.test(label)
  ) {
    throw new Error(`${directory}: invalid kem.client (expected a relative HTML or ESM entry and label)`);
  }
  if (
    requires !== undefined &&
    (!Array.isArray(requires) ||
      requires.some((name) => typeof name !== "string" || !name || name.length > 64))
  ) {
    throw new Error(`${directory}: invalid kem.client.requires`);
  }
  const esm = /\.m?js$/i.test(entry);
  if (esm && !validClientPath(root, /\S/)) {
    throw new Error(`${directory}: invalid kem.client.root`);
  }
  let rootPath;
  if (esm) {
    rootPath = join(directory, ...root.slice(2).split("/"));
    const rootStat = await lstat(rootPath).catch((error) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    });
    if (!rootStat?.isDirectory()) {
      throw new Error(`${directory}: invalid kem.client.root`);
    }
  }
  const path = esm
    ? join(rootPath, ...entry.slice(2).split("/"))
    : join(directory, ...entry.slice(2).split("/"));
  const stat = await lstat(path).catch((error) => {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  });
  if (!stat?.isFile() || relative(path, await realpath(path)) !== "") {
    throw new Error(`${directory}: kem.client.entry must be a regular package file: ${entry}`);
  }
  const limit = esm ? 4 * 1024 * 1024 : 2 * 1024 * 1024;
  if (!stat.size || stat.size > limit) {
    throw new Error(`${directory}: kem.client.entry must be non-empty and at most ${limit} bytes: ${entry}`);
  }
  if (esm) return;
  const bytes = await readFile(path);
  let html;
  try {
    html = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${directory}: kem.client.entry must be UTF-8: ${entry}`);
  }
  if (!html.trim() || html.includes("\0")) {
    throw new Error(`${directory}: invalid kem.client HTML: ${entry}`);
  }
}

function validReference(value) {
  return (
    typeof value === "string" &&
    value.startsWith("./") &&
    value.length <= 512 &&
    value.slice(2).split("/").every((part) =>
      part &&
      !/[. ]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[. ]|$)|[\\:<>"|?*\p{Cc}]/iu.test(part)
    )
  );
}

function validatePackage(directory, fields, version) {
  const { name, kem } = fields;
  if (
    typeof name !== "string" ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) ||
    name.length > 214 ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(name) ||
    fields.version !== version ||
    fields.private === true ||
    !kem ||
    typeof kem !== "object" ||
    Array.isArray(kem) ||
    !validReference(kem.manifest) ||
    (kem.configuration !== undefined && !validReference(kem.configuration))
  ) {
    throw new Error(`Invalid plugin package references at ${directory}`);
  }
  for (const field of [
    "dependencies",
    "optionalDependencies",
    "peerDependencies",
    "bundleDependencies",
    "bundledDependencies",
  ]) {
    if (Object.hasOwn(fields, field))
      throw new Error(`${directory}: static registry plugins must have no ${field}`);
  }
}

function validateManifest(directory, manifest, id) {
  if (
    !manifest ||
    typeof manifest !== "object" ||
    Array.isArray(manifest) ||
    manifest.id !== id ||
    manifest.apiVersion !== 1 ||
    typeof manifest.host !== "string" ||
    !/^\.\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.mjs$/.test(manifest.host) ||
    !validText(manifest.title, 120) ||
    !validText(manifest.description, 1000)
  ) {
    throw new Error(`Invalid API v1 release manifest at ${directory}`);
  }
}

function validateConfiguration(directory, configuration, id) {
  if (!configuration || typeof configuration !== "object" || Array.isArray(configuration))
    throw new Error(`Invalid plugin configuration at ${directory}`);
  for (const [key, definition] of Object.entries(configuration)) {
    if (
      !key.startsWith(`${id}.`) ||
      !definition ||
      typeof definition !== "object" ||
      Array.isArray(definition)
    ) {
      throw new Error(`${directory}: invalid configuration entry ${key}`);
    }
  }
}

async function loadRelease(id, version) {
  const directory = join(plugins, id, version);
  const fields = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
  validatePackage(directory, fields, version);
  const readDocument = async (reference) => {
    const path = join(directory, ...reference.slice(2).split("/"));
    return JSON.parse(await readFile(path, "utf8"));
  };
  const manifest = await readDocument(fields.kem.manifest);
  validateManifest(directory, manifest, id);
  if (manifest.client !== undefined) await validateClient(directory, manifest.client);
  const configuration = fields.kem.configuration
    ? await readDocument(fields.kem.configuration)
    : undefined;
  if (configuration) validateConfiguration(directory, configuration, id);
  return { directory, fields, manifest, references: fields.kem, configuration };
}

function readTgz(bytes, file) {
  const tar = gunzipSync(bytes);
  const files = new Set();
  const documents = new Map();
  let fields;
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const header = tar.subarray(offset, offset + 512);
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    if (!name) break;
    const sizeText = header.subarray(124, 136).toString("utf8").replace(/\0.*$/, "").trim();
    const size = sizeText ? parseInt(sizeText, 8) : 0;
    if (!Number.isSafeInteger(size) || size < 0) throw new Error(`${file}: invalid tarball entry size`);
    const type = String.fromCharCode(header[156]);
    const body = tar.subarray(offset + 512, offset + 512 + size);
    if (name === "package/package.json") fields = JSON.parse(body.toString("utf8"));
    if ((type === "0" || type === "\0") && name.endsWith(".json"))
      documents.set(name, body.toString("utf8"));
    if (type === "0" || type === "\0") files.add(name);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  if (!fields) throw new Error(`${file}: missing package/package.json`);
  return { fields, documents, files };
}

function tgzDocument(documents, reference, file) {
  const source = documents.get(`package/${reference.slice(2)}`);
  if (!source) throw new Error(`${file}: missing ${reference}`);
  return JSON.parse(source);
}

async function loadTgzRelease(path) {
  const bytes = await readFile(path);
  const { fields, documents, files } = readTgz(bytes, path);
  validatePackage(path, fields, fields.version);
  const { manifest, configuration } = {
    manifest: tgzDocument(documents, fields.kem.manifest, path),
    configuration: fields.kem.configuration
      ? tgzDocument(documents, fields.kem.configuration, path)
      : undefined,
  };
  const id = manifest.id;
  validateManifest(path, manifest, id);
  if (configuration) validateConfiguration(path, configuration, id);
  if (!files.has(`package/${manifest.host.slice(2)}`)) {
    throw new Error(`${path}: npm pack omitted host ${manifest.host}`);
  }
  if (manifest.client) {
    const { root, entry } = manifest.client;
    const expected = root
      ? `package/${root.slice(2)}/${entry.slice(2)}`
      : `package/${entry.slice(2)}`;
    if (!files.has(expected)) {
      throw new Error(`${path}: npm pack omitted kem.client.entry ${entry}`);
    }
  }
  return {
    fields,
    manifest,
    bytes,
    archive: {
      name: fields.name,
      version: fields.version,
      filename: basename(path),
      integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
      shasum: createHash("sha1").update(bytes).digest("hex"),
    },
  };
}

function pack({ directory, fields, manifest, references }, tarballs) {
  const [archive] = JSON.parse(
    execFileSync(
      process.execPath,
      [
        npmCli,
        "pack",
        ".",
        "--json",
        "--ignore-scripts",
        "--offline",
        "--no-workspaces",
        "--cache",
        join(root, ".cache", "npm"),
        "--pack-destination",
        tarballs,
      ],
      { cwd: directory, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
    ),
  );
  if (
    archive.name !== fields.name ||
    archive.version !== fields.version ||
    archive.filename !== `${fields.name}-${fields.version}.tgz` ||
    !archive.integrity?.startsWith("sha512-") ||
    !archive.shasum ||
    !archive.files.some((file) => file.path === references.manifest.slice(2)) ||
    (references.configuration &&
      !archive.files.some((file) => file.path === references.configuration.slice(2))) ||
    !archive.files.some((file) => file.path === manifest.host.slice(2))
  ) {
    throw new Error(
      `npm pack did not produce the expected package and Host entry for ${directory}`,
    );
  }
  if (manifest.client) {
    const { root, entry } = manifest.client;
    const expected = root
      ? `${root.slice(2)}/${entry.slice(2)}`
      : entry.slice(2);
    if (!archive.files.some((file) => file.path === expected)) {
      throw new Error(`npm pack omitted kem.client.entry ${entry} for ${directory}`);
    }
  }
  return archive;
}

function json(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function build(output, base) {
  const registry = new URL("registry/", base).href;
  // npm ci with --allow-remote=none requires registry tarballs under this URL prefix.
  const tarballs = join(output, "registry", "-", "tarballs");
  await mkdir(tarballs, { recursive: true });
  const items = [];
  const names = new Set();
  const releasesById = new Map();
  const ids = await subdirectories(plugins);
  if (ids.length > 1000) throw new Error("Expected at most 1000 plugin directories");

  for (const id of ids) {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(id)) throw new Error(`Invalid plugin ID directory: ${id}`);
    const versions = await subdirectories(join(plugins, id));
    if (versions.length === 0 || versions.length > 100)
      throw new Error(`${id}: expected 1–100 releases`);
    for (const version of versions) {
      if (
        !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) ||
        !version.split(".").map(Number).every(Number.isSafeInteger)
      ) {
        throw new Error(`${id}: expected a stable X.Y.Z release directory, found ${version}`);
      }
    }
    versions.sort((a, b) => compareVersions(b, a));
    const releases = await Promise.all(versions.map((version) => loadRelease(id, version)));
    releasesById.set(id, releases.map((release) => ({
      fields: release.fields,
      manifest: release.manifest,
      references: release.references,
      archive: pack(release, tarballs),
    })));
  }

  const tgzDir = join(root, "tarballs");
  const tgzEntries = await readdir(tgzDir).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const tgzFiles = tgzEntries
    .filter((name) => /^[a-z0-9][a-z0-9._-]*\.tgz$/.test(name))
    .sort();
  for (const file of tgzFiles) {
    const path = join(tgzDir, file);
    if (!(await lstat(path)).isFile()) continue;
    const release = await loadTgzRelease(path);
    const id = release.manifest.id;
    const list = releasesById.get(id) ?? [];
    if (list.some(({ fields }) => fields.version === release.fields.version)) {
      throw new Error(`${file}: duplicate release ${id}@${release.fields.version}`);
    }
    await writeFile(join(tarballs, file), release.bytes);
    list.push({
      fields: release.fields,
      manifest: release.manifest,
      references: release.fields.kem,
      archive: release.archive,
    });
    releasesById.set(id, list);
  }
  if (releasesById.size === 0) throw new Error("Expected at least one plugin release");

  for (const [id, list] of releasesById) {
    const sorted = [...list].sort((a, b) =>
      compareVersions(b.fields.version, a.fields.version),
    );
    const name = sorted[0].fields.name;
    if (names.has(name) || sorted.some(({ fields }) => fields.name !== name)) {
      throw new Error(`${id}: npm package name must be unique and stable across releases`);
    }
    names.add(name);

    const packument = { name, "dist-tags": { latest: sorted[0].fields.version }, versions: {} };
    for (const { fields, archive } of sorted) {
      packument.versions[fields.version] = {
        ...fields,
        dist: {
          tarball: new URL(`-/tarballs/${archive.filename}`, registry).href,
          integrity: archive.integrity,
          shasum: archive.shasum,
        },
      };
    }
    // npm requests this literal path. Pages serves the full packument as a static file.
    await writeFile(join(output, "registry", name), json(packument));
    items.push({
      id,
      name,
      title: sorted[0].manifest.title,
      description: sorted[0].manifest.description,
      versions: sorted.map(({ fields }) => ({
        id,
        name,
        version: fields.version,
        registry,
        apiVersion: 1,
      })),
    });
  }
  items.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const index = json({ format: 1, title, items });
  if (Buffer.byteLength(index) > 4 * 1024 * 1024) throw new Error("Market index exceeds 4 MiB");
  await writeFile(join(output, "index.json"), index);
  await copyFile(join(root, "site", "index.html"), join(output, "index.html"));
}

async function removeBuildDirectory(path) {
  const stat = await lstat(path).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!stat) return;
  const resolved = await realpath(path);
  if (!stat.isDirectory() || dirname(resolved) !== root || relative(path, resolved) !== "") {
    throw new Error(`Refusing to remove unexpected build directory: ${path}`);
  }
  await rm(resolved, { recursive: true });
}

const base = siteUrl(process.env.MARKET_BASE_URL);
if (!npmCli) throw new Error("Run this build with npm run build");
const stage = await mkdtemp(join(root, ".build-"));
const destination = join(root, "dist");
try {
  await build(stage, base);
  await removeBuildDirectory(destination);
  await rename(stage, destination);
} finally {
  await removeBuildDirectory(stage);
}
console.log(`Built ${destination}\nMarket source: ${new URL("index.json", base)}`);

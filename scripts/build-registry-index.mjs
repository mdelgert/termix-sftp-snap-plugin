#!/usr/bin/env node
/**
 * Builds index.json for this plugin's own custom Termix registry.
 *
 * Reads every published GitHub release of the repo in
 * scripts/registry/config.json, keeps those that have both
 * <id>-<version>.tmxplug and <id>-<version>.tmxplug.sig, checks each file's
 * signature against the registry's public key, and writes an index that
 * matches Termix-Registry's registry-index-schema.json (vendored next to the
 * config). Version entries follow Termix-Registry's own sync script
 * (scripts/lib.mjs): metadata comes from the manifest inside each .tmxplug,
 * and releases that need a Termix newer than 26.10.2 go in `gated`.
 *
 * Usage: GH_TOKEN=... node scripts/build-registry-index.mjs [--out index.json]
 *
 * Needs only the public key. The private signing key never reaches this
 * script: the Release workflow signs the file and uploads the .sig.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import semver from "semver";

const here = path.dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(
  fs.readFileSync(
    process.env.REGISTRY_CONFIG ?? path.join(here, "registry/config.json"),
    "utf8",
  ),
);
const schema = JSON.parse(
  fs.readFileSync(
    path.join(here, "registry/registry-index-schema.json"),
    "utf8",
  ),
);

const SCHEMA_URL =
  "https://raw.githubusercontent.com/Termix-SSH/Termix-Registry/main/registry-index-schema.json";
// The newest Termix that lists registry releases without checking
// engine.termix (Termix-Registry scripts/lib.mjs LAST_UNCHECKED_CORE).
const LAST_UNCHECKED_CORE = "26.10.2";
// DER prefix of an Ed25519 SubjectPublicKeyInfo; the raw 32-byte key follows.
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
}

function fail(message) {
  console.error(`build-registry-index: ${message}`);
  process.exit(1);
}

const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
if (!token) fail("set GH_TOKEN");

async function github(url) {
  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "termix-sftp-snap-plugin-registry",
    },
  });
  if (!response.ok) fail(`${url}: HTTP ${response.status}`);
  return response;
}

async function listReleases() {
  const releases = [];
  for (let page = 1; ; page++) {
    const batch = await (
      await github(
        `https://api.github.com/repos/${config.repository}/releases?per_page=100&page=${page}`,
      )
    ).json();
    releases.push(...batch);
    if (batch.length < 100) return releases;
  }
}

async function download(asset) {
  // The API asset URL works for private and public repos alike.
  const response = await fetch(asset.url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/octet-stream",
      "User-Agent": "termix-sftp-snap-plugin-registry",
    },
  });
  if (!response.ok) fail(`${asset.name}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/** One file out of a .tmxplug (gzip tar), or null. */
function readTmxplugFile(buffer, wanted) {
  const tar = zlib.gunzipSync(buffer);
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start, length) =>
      header
        .subarray(start, start + length)
        .toString("utf8")
        .replace(/\0.*$/s, "");
    const prefix = field(345, 155);
    const name = prefix ? `${prefix}/${field(0, 100)}` : field(0, 100);
    const size = Number.parseInt(field(124, 12).trim() || "0", 8);
    const start = offset + 512;
    if (name === wanted) return tar.subarray(start, start + size);
    offset = start + Math.ceil(size / 512) * 512;
  }
  return null;
}

function verifySignature(digest, signatureBase64) {
  const key = crypto.createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, Buffer.from(config.publicKey, "base64")]),
    format: "der",
    type: "spki",
  });
  const signature = Buffer.from(signatureBase64, "base64");
  return signature.length === 64 && crypto.verify(null, digest, key, signature);
}

function keyId(publicKeyBase64) {
  return crypto
    .createHash("sha256")
    .update(Buffer.from(publicKeyBase64, "base64"))
    .digest("hex")
    .slice(0, 16);
}

/** Whether a sigstore bundle's in-toto statement names this file and digest. */
function bundleDescribes(bundleText, fileName, sha256Hex) {
  try {
    const envelope = JSON.parse(bundleText)?.dsseEnvelope;
    if (envelope?.payloadType !== "application/vnd.in-toto+json") return false;
    const statement = JSON.parse(
      Buffer.from(envelope.payload, "base64").toString("utf8"),
    );
    return (statement.subject ?? []).some(
      (subject) =>
        subject?.digest?.sha256?.toLowerCase() === sha256Hex &&
        path.basename(String(subject.name ?? "")) === fileName,
    );
  } catch {
    return false;
  }
}

async function versionEntry(release, artifact, sigAsset) {
  const buffer = await download(artifact);
  const digest = crypto.createHash("sha256").update(buffer).digest();
  const hex = digest.toString("hex");
  if (artifact.digest && artifact.digest !== `sha256:${hex}`) {
    fail(`${artifact.name}: download does not match GitHub's digest`);
  }
  const signature = (await download(sigAsset)).toString("utf8").trim();
  if (!verifySignature(digest, signature)) {
    fail(`${artifact.name}: the .sig does not verify with the registry key`);
  }
  const raw = readTmxplugFile(buffer, "manifest.json");
  if (!raw) fail(`${artifact.name}: no manifest.json inside`);
  const manifest = JSON.parse(raw.toString("utf8"));
  if (`v${manifest.version}` !== release.tag_name) {
    fail(
      `${artifact.name}: manifest version ${manifest.version} vs tag ${release.tag_name}`,
    );
  }
  if (artifact.name !== `${manifest.id}-${manifest.version}.tmxplug`) {
    fail(`${artifact.name}: does not match manifest id ${manifest.id}`);
  }

  const bundleAsset = release.assets.find(
    (asset) => asset.name === `${artifact.name}.sigstore.json`,
  );
  let provenance;
  if (bundleAsset) {
    const text = (await download(bundleAsset)).toString("utf8");
    if (bundleDescribes(text, artifact.name, hex)) {
      provenance = { url: bundleAsset.browser_download_url };
    } else {
      console.warn(
        `${artifact.name}: provenance bundle is for another file, left out`,
      );
    }
  }

  const { api, termix } = manifest.engine ?? {};
  const notes = (release.body ?? "").trim();
  const entry = {
    version: manifest.version,
    api: String(api ?? "").match(/\d+/)?.[0] ?? "",
    url: artifact.browser_download_url,
    sha256: hex,
    signature,
    size: buffer.length,
    capabilities: manifest.capabilities ?? [],
    ...(typeof api === "string" && typeof termix === "string"
      ? { engine: { api, termix } }
      : {}),
    ...(manifest.dependencies && Object.keys(manifest.dependencies).length
      ? { dependencies: manifest.dependencies }
      : {}),
    releaseNotesUrl: release.html_url,
    ...(notes ? { notes: notes.slice(0, 20_000) } : {}),
    ...(provenance ? { provenance } : {}),
    publishedAt: new Date(
      artifact.updated_at ?? release.published_at,
    ).toISOString(),
  };
  return { entry, manifest };
}

function listing(manifest) {
  const contributes = Object.keys(manifest.contributes ?? {})
    .filter((kind) => /^[A-Za-z]+$/.test(kind))
    .sort();
  return {
    id: manifest.id,
    name: manifest.name,
    description: manifest.description,
    author: manifest.author?.name ?? String(manifest.author ?? ""),
    category: manifest.category,
    repository: manifest.repository,
    icon: manifest.icon ?? "Puzzle",
    ...(typeof manifest.video === "string" ? { video: manifest.video } : {}),
    ...(Array.isArray(manifest.features) && manifest.features.length
      ? { features: manifest.features }
      : {}),
    ...(typeof manifest.docs === "string" &&
    manifest.docs.startsWith("https://")
      ? { docs: manifest.docs.replace(/\/$/, "") }
      : {}),
    ...(contributes.length ? { contributes } : {}),
  };
}

function needsNewerCore(entry) {
  const range = entry.engine?.termix;
  if (!range || semver.validRange(range) === null) return false;
  return !semver.satisfies(LAST_UNCHECKED_CORE, range);
}

/** versions, prereleases and gated, newest first, as Termix-Registry sorts them. */
function placeReleases(entries) {
  const sorted = [...entries].sort((a, b) =>
    semver.rcompare(a.version, b.version),
  );
  const newestStable = sorted.find((r) => !semver.prerelease(r.version));
  const kept = sorted.filter(
    (r) =>
      !semver.prerelease(r.version) ||
      !newestStable ||
      semver.gt(r.version, newestStable.version),
  );
  const open = kept.filter((r) => !needsNewerCore(r));
  const gated = kept.filter((r) => needsNewerCore(r));
  const prereleases = open.filter((r) => semver.prerelease(r.version));
  return {
    versions: open.filter((r) => !semver.prerelease(r.version)),
    ...(prereleases.length ? { prereleases } : {}),
    ...(gated.length ? { gated } : {}),
  };
}

if (keyId(config.publicKey) !== config.keyId) {
  fail("config keyId does not match publicKey");
}

const releases = (await listReleases()).filter((r) => !r.draft);
const found = [];
for (const release of releases) {
  const artifact = release.assets.find((a) => a.name.endsWith(".tmxplug"));
  const sig = artifact
    ? release.assets.find((a) => a.name === `${artifact.name}.sig`)
    : undefined;
  if (!artifact || !sig) {
    console.log(`skip ${release.tag_name}: no signed .tmxplug`);
    continue;
  }
  found.push(await versionEntry(release, artifact, sig));
  console.log(`list ${release.tag_name}`);
}
if (found.length === 0) fail("no release has both a .tmxplug and a .sig");

const newest = [...found].sort((a, b) => {
  const aPre = semver.prerelease(a.entry.version) ? 1 : 0;
  const bPre = semver.prerelease(b.entry.version) ? 1 : 0;
  return aPre - bPre || semver.rcompare(a.entry.version, b.entry.version);
})[0];

const index = {
  $schema: SCHEMA_URL,
  registry: config.registry,
  name: config.name,
  apiVersion: 1,
  publicKey: config.publicKey,
  updatedAt: new Date().toISOString(),
  plugins: [
    {
      ...listing(newest.manifest),
      ...placeReleases(found.map((f) => f.entry)),
    },
  ],
};

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
const validate = ajv.compile(schema);
if (!validate(index)) {
  fail(
    `index does not match the schema:\n${ajv.errorsText(validate.errors, { separator: "\n" })}`,
  );
}
const listed = index.plugins.reduce(
  (n, p) =>
    n +
    p.versions.length +
    (p.prereleases?.length ?? 0) +
    (p.gated?.length ?? 0),
  0,
);
if (listed === 0) fail("the index would list no versions");

const out = option("--out", "index.json");
fs.writeFileSync(out, `${JSON.stringify(index, null, 2)}\n`);
console.log(`wrote ${out}: ${listed} version(s), key ${config.keyId}`);

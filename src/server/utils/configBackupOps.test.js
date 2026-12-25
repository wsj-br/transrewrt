const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Database = require("better-sqlite3");
const { applyAppSchema } = require("../../shared/db/appSchema.js");
const { zipMapToBuffer } = require("../../shared/configBackup/zipUtils.js");
const { encryptArchive } = require("../../shared/configBackup/archiveCrypto.js");
const {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  buildWebBackupMap,
  applyWebRestore,
} = require("./configBackupOps.js");

const FAST = { N: 16, r: 8, p: 1 };
const PASS = "correct horse";

function seedDb(db) {
  const now = Date.now();
  db.prepare(
    "INSERT INTO users (id, username, password_hash, role, created_at, last_update) VALUES ('u1', 'admin', 'hash-secret', 'admin', ?, ?)",
  ).run(now, now);
}

function writers(dir) {
  return {
    writeConfigFileOnly(obj) {
      fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(obj));
      return true;
    },
    writeStateFileOnly(obj) {
      fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(obj));
      return true;
    },
    readConfigFileOnly() {
      return JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"));
    },
    readStateFileOnly() {
      return JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
    },
  };
}

describe("buildWebBackupMap", () => {
  it("includes provider keys, the encryption key file, and password hashes in the ZIP entries", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bk-"));
    const db = new Database(":memory:");
    applyAppSchema(db);
    seedDb(db);
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ openrouter_api_key: "sk-live" }));
    fs.writeFileSync(path.join(dir, "state.json"), "{}");
    fs.writeFileSync(path.join(dir, "transrewrt.key"), "key-material");
    const map = buildWebBackupMap({
      getDb: () => db,
      readConfigFileOnly: () => ({ openrouter_api_key: "sk-live" }),
      readStateFileOnly: () => ({}),
      dataDir: dir,
    });
    const names = [...map.keys()];
    assert.ok(names.includes("files/config.json"));
    assert.ok(names.includes("files/transrewrt.key"));
    assert.ok(names.includes("data/users.json"));
    const config = JSON.parse(map.get("files/config.json").toString());
    assert.equal(config.openrouter_api_key, "sk-live");
    assert.equal(map.get("files/transrewrt.key").toString(), "key-material");
    const users = JSON.parse(map.get("data/users.json").toString());
    assert.equal(users[0].password_hash, "hash-secret");
    const manifest = JSON.parse(map.get("manifest.json").toString());
    assert.equal(manifest.format, BACKUP_FORMAT);
    assert.equal(manifest.version, BACKUP_VERSION);
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("applyWebRestore", () => {
  let dir;
  let db;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bk-"));
    db = new Database(path.join(dir, "transrewrt.db"));
    applyAppSchema(db);
    seedDb(db);
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ theme: "dark" }));
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ last_used_model: "old" }));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function ctx(overrides = {}) {
    const w = writers(dir);
    return {
      getDb: () => db,
      ...w,
      mergeUserPreferencesData() {},
      stripStateKeysAndDeprecated: (o) => o,
      promptTargetLanguageToDb: (v) => v ?? null,
      dataDir: dir,
      ...overrides,
    };
  }

  async function encryptedFromMap(map) {
    const zip = await zipMapToBuffer(map);
    return encryptArchive(zip, PASS, FAST);
  }

  function sampleMap() {
    return new Map([
      [
        "manifest.json",
        Buffer.from(
          JSON.stringify({
            format: BACKUP_FORMAT,
            version: BACKUP_VERSION,
            originRuntime: "web",
            includedFiles: ["files/config.json", "files/state.json", "data/users.json"],
          }),
        ),
      ],
      ["files/config.json", Buffer.from(JSON.stringify({ theme: "light" }))],
      ["files/state.json", Buffer.from(JSON.stringify({ last_used_model: "new" }))],
      [
        "data/users.json",
        Buffer.from(
          JSON.stringify([
            {
              id: "u1",
              username: "admin",
              password_hash: "restored-hash",
              role: "admin",
              created_at: 1,
              last_update: 1,
              must_change_password: 0,
            },
          ]),
        ),
      ],
    ]);
  }

  it("restores an encrypted backup and writes the new config", async () => {
    const enc = await encryptedFromMap(sampleMap());
    const result = await applyWebRestore(ctx(), enc, { passphrase: PASS });
    assert.equal(result.legacyUnencrypted, false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")).theme, "light");
    const user = db.prepare("SELECT password_hash FROM users WHERE id = 'u1'").get();
    assert.equal(user.password_hash, "restored-hash");
  });

  it("restores a legacy ZIP and reports that it was unencrypted", async () => {
    const zip = await zipMapToBuffer(sampleMap());
    const result = await applyWebRestore(ctx(), zip, { passphrase: "" });
    assert.equal(result.legacyUnencrypted, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")).theme, "light");
  });

  it("leaves the previous config in place when a file write fails", async () => {
    const enc = await encryptedFromMap(sampleMap());
    const failing = ctx({
      writeConfigFileOnly() {
        return false;
      },
    });
    await assert.rejects(applyWebRestore(failing, enc, { passphrase: PASS }), /could not write/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")).theme, "dark");
    const user = db.prepare("SELECT password_hash FROM users WHERE id = 'u1'").get();
    assert.equal(user.password_hash, "hash-secret");
  });

  it("reverts files when a later restore phase fails", async () => {
    const enc = await encryptedFromMap(sampleMap());
    const failing = ctx({
      failAfter(phase) {
        if (phase === "files") throw new Error("injected failure after files");
      },
    });
    await assert.rejects(applyWebRestore(failing, enc, { passphrase: PASS }), /injected failure after files/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")).theme, "dark");
  });
});

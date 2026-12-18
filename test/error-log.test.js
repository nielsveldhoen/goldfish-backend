// Foutlogboek (utils/errorLog.js) en GET/DELETE /admin/errors: alleen voor
// ADMIN_USERS; console.error/warn en crashes komen erin.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import request from "supertest";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goldfish-errlog-"));
process.env.ERROR_LOG_FILE = path.join(dir, "errors.jsonl");

const { default: app } = await import("../src/app.js");
const { writeErrorEntry, readErrorEntries } = await import("../src/utils/errorLog.js");
const { tokenFor, createUser, cleanupUser, closePool } = await import("./helpers.js");

const errorLogModule = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src/utils/errorLog.js"
);

let admin, other;

before(async () => {
  admin = await createUser();
  other = await createUser();
  process.env.ADMIN_USERS = admin.username;
});

after(async () => {
  delete process.env.ADMIN_USERS;
  await cleanupUser(other.id);
  await cleanupUser(admin.id);
  await closePool();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("foutlogboek", () => {
  test("een regel met bericht, stack en niveau; nieuwste eerst", () => {
    writeErrorEntry("warn", ["eerst een waarschuwing"]);
    writeErrorEntry("error", ["[sync] mislukt:", new Error("kapot")]);
    const [newest, older] = readErrorEntries();
    assert.equal(newest.level, "error");
    assert.match(newest.msg, /\[sync\] mislukt: Error: kapot/);
    assert.match(newest.stack, /Error: kapot\n\s+at /);
    assert.equal(older.level, "warn");
    assert.equal(readErrorEntries({ levels: ["warn"] }).length, 1);
  });

  test("een crash komt erin, en het proces stopt nog steeds", () => {
    const file = path.join(dir, "crash.jsonl");
    for (const crash of [
      "throw new Error('boem')",
      "Promise.reject(new Error('boem'))",
    ]) {
      fs.rmSync(file, { force: true });
      const r = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `const m = await import(${JSON.stringify(errorLogModule)});
           m.installErrorLog();
           setTimeout(() => { ${crash}; }, 0);`,
        ],
        { env: { ...process.env, ERROR_LOG_FILE: file }, encoding: "utf8" }
      );
      assert.equal(r.status, 1, crash);
      const entries = fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(entries.length, 1, crash);
      assert.equal(entries[0].level, "fatal");
      assert.match(entries[0].msg, /proces gecrasht.*boem/);
    }
  });
});

describe("GET/DELETE /admin/errors", () => {
  test("niet-admin: 404, zonder token: 401", async () => {
    const res = await request(app)
      .get("/v2/admin/errors")
      .set("Authorization", `Bearer ${tokenFor(other.id)}`);
    assert.equal(res.status, 404);
    assert.equal((await request(app).get("/v2/admin/errors")).status, 401);
    assert.equal((await request(app).delete("/v2/admin/errors")).status, 401);
  });

  test("admin ziet de regels, filtert op niveau en kan wissen", async () => {
    writeErrorEntry("fatal", ["proces gecrasht", new Error("x")]);
    const auth = { Authorization: `Bearer ${tokenFor(admin.id)}` };

    const all = await request(app).get("/v2/admin/errors").set(auth);
    assert.equal(all.status, 200);
    assert.ok(all.body.entries.length >= 3);
    assert.equal(all.body.entries[0].level, "fatal");

    const onlyWarn = await request(app).get("/v2/admin/errors?level=warn").set(auth);
    assert.ok(onlyWarn.body.entries.every((e) => e.level === "warn"));

    const limited = await request(app).get("/v2/admin/errors?limit=1").set(auth);
    assert.equal(limited.body.entries.length, 1);

    assert.equal((await request(app).delete("/v2/admin/errors").set(auth)).status, 204);
    const empty = await request(app).get("/v2/admin/errors").set(auth);
    assert.deepEqual(empty.body.entries, []);
  });

  test("een fout tijdens een request zegt waar hij vandaan kwam", async () => {
    const { errorLogContext } = await import("../src/utils/errorLog.js");
    await new Promise((resolve) =>
      errorLogContext(
        { method: "POST", originalUrl: "/v2/sync?x=1", user: { id: admin.id } },
        {},
        () => {
          writeErrorEntry("error", ["in een request"]);
          resolve();
        }
      )
    );
    const [e] = readErrorEntries({ limit: 1 });
    assert.deepEqual(e.req, { method: "POST", path: "/v2/sync", user: admin.id });
  });
});

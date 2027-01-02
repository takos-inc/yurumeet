import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Keep the product's private JavaScript validation surface within the four
// fixture files; a separate generated declaration is unnecessary here.
const modulePath: string = "./release-historical-update.mjs";
const {
  candidateIssuerMigration,
  canonicalProjectionSqlValue,
  selectCandidateCorePins,
  validateHistoricalLedgerRows,
  validatePushDefinitions,
  verifyPinnedFixtureFile,
} = await import(modulePath);
const issuerModulePath: string = "./release-storage-oidc.mjs";
const { createSyntheticRestoreIssuer } = await import(issuerModulePath);

const pins = JSON.parse(
  readFileSync(
    new URL("./historical-v012-fixture.json", import.meta.url),
    "utf8",
  ),
);
const candidate431Pins = JSON.parse(
  readFileSync(
    new URL("./historical-v012-431-candidate.json", import.meta.url),
    "utf8",
  ),
);
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function nativeRows(): { id: number; name: string; applied_at: string }[] {
  return pins.migrations.map((migration: { name: string }, index: number) => ({
    id: index + 1,
    name: migration.name,
    applied_at: "2026-10-11 15:11:38",
  }));
}

describe("published predecessor admission", () => {
  test("requires every physical Wrangler row in exact native order", () => {
    const valid = nativeRows();
    expect(validateHistoricalLedgerRows(valid)).toEqual(
      pins.wranglerNativeBaseline.names,
    );
    for (const invalid of [
      valid.slice(0, -1),
      [
        ...valid,
        { id: 20, name: "0020_unknown.sql", applied_at: "2026-10-11 15:11:38" },
      ],
      valid.map((row, index) =>
        index === 18 ? { ...row, name: "0019_third_shape.sql" } : row,
      ),
      valid.map((row, index) => (index === 1 ? { ...row, id: 21 } : row)),
      valid.map((row, index) =>
        index === 0 ? { ...row, applied_at: "invented" } : row,
      ),
      [valid[1], valid[0], ...valid.slice(2)],
    ])
      expect(() => validateHistoricalLedgerRows(invalid)).toThrow();
  });

  test("rejects a same-name 0019 declaration change or extra push trigger", () => {
    const sql = "CREATE TABLE notification_pushers (id TEXT PRIMARY KEY)";
    const shapePins = {
      wranglerNativeBaseline: {
        pushSchemaDefinitions: [
          {
            type: "table",
            name: "notification_pushers",
            tblName: "notification_pushers",
            sha256: createHash("sha256").update(sql).digest("hex"),
          },
        ],
      },
    };
    const accepted = [
      {
        type: "table",
        name: "notification_pushers",
        tbl_name: "notification_pushers",
        sql,
      },
    ];
    expect(() => validatePushDefinitions(accepted, shapePins)).not.toThrow();
    expect(() =>
      validatePushDefinitions(
        [
          {
            ...accepted[0],
            sql: `${sql} REFERENCES actors(ap_id) ON DELETE CASCADE`,
          },
        ],
        shapePins,
      ),
    ).toThrow();
    expect(() =>
      validatePushDefinitions(
        [
          ...accepted,
          {
            type: "trigger",
            name: "custom_notification_push_trigger",
            tbl_name: "notification_pushers",
            sql: "CREATE TRIGGER custom_notification_push_trigger AFTER INSERT ON notification_pushers BEGIN SELECT 1; END",
          },
        ],
        shapePins,
      ),
    ).toThrow();
  });

  test("refuses changed bytes and a truncated historical SQL input", () => {
    const directory = mkdtempSync(join(tmpdir(), "yurumeet-old-sql-pin-test-"));
    directories.push(directory);
    const path = join(directory, "0019.sql");
    const original = Buffer.from("published SQL\n");
    const hash = createHash("sha256").update(original).digest("hex");
    writeFileSync(path, original);
    expect(verifyPinnedFixtureFile(path, hash, original.length)).toEqual(
      original,
    );
    writeFileSync(path, Buffer.from("changed__SQL\n"));
    expect(() =>
      verifyPinnedFixtureFile(path, hash, original.length),
    ).toThrow();
    writeFileSync(path, original.subarray(0, 3));
    expect(() =>
      verifyPinnedFixtureFile(path, hash, original.length),
    ).toThrow();
  });
});

describe("complete historical row projection", () => {
  test("retains D1 BLOB bytes, including empty and offset views", () => {
    expect(canonicalProjectionSqlValue([0, 255, 1])).toEqual(["blob", "AP8B"]);
    expect(canonicalProjectionSqlValue([])).toEqual(["blob", ""]);
    expect(canonicalProjectionSqlValue(new Uint8Array(0).buffer)).toEqual([
      "blob",
      "",
    ]);
    const backing = new Uint8Array([9, 0, 255, 8]);
    expect(canonicalProjectionSqlValue(backing.subarray(1, 3))).toEqual([
      "blob",
      "AP8=",
    ]);
  });

  test("keeps text, number, integer, boolean, and BLOB types distinct", () => {
    expect(canonicalProjectionSqlValue("1")).toEqual(["text", "1"]);
    expect(canonicalProjectionSqlValue(1)).toEqual(["number", "1"]);
    expect(canonicalProjectionSqlValue(1.25)).toEqual(["number", "1.25"]);
    expect(canonicalProjectionSqlValue(-0)).toEqual(["number", "-0"]);
    expect(canonicalProjectionSqlValue(1n)).toEqual(["integer", "1"]);
    expect(canonicalProjectionSqlValue(true)).toEqual(["boolean", true]);
    expect(canonicalProjectionSqlValue("AP8B")).toEqual(["text", "AP8B"]);
    expect(canonicalProjectionSqlValue([0, 255, 1])).toEqual(["blob", "AP8B"]);
  });

  test("refuses lossy or unsupported native row values without printing values", () => {
    const sparse: number[] = new Array<number>(2);
    sparse[0] = 1;
    for (const value of [
      Number.MAX_SAFE_INTEGER + 1,
      Number.MIN_SAFE_INTEGER - 1,
    ]) {
      expect(() => canonicalProjectionSqlValue(value)).toThrow(
        "historical update row-unsafe-integer",
      );
    }
    for (const value of [NaN, Infinity, -Infinity]) {
      expect(() => canonicalProjectionSqlValue(value)).toThrow(
        "historical update row-nonfinite-number",
      );
    }
    for (const value of [
      undefined,
      {},
      new Date(0),
      [-1],
      [256],
      [1.5],
      ["1"],
      [NaN],
      [{}],
      sparse,
    ]) {
      expect(() => canonicalProjectionSqlValue(value)).toThrow(
        "historical update row-value-supported",
      );
    }
  });
});

describe("synthetic historical OIDC issuer admission", () => {
  test("distinguishes the old 0042 issuer, current 0042 media, and required 0043 issuer", () => {
    const candidate = (version: string, names: string[]) => ({
      version,
      migrations: names.map((name) => ({ name })),
    });
    expect(candidateIssuerMigration(candidate("4.3.0", []))).toBeNull();
    expect(
      candidateIssuerMigration(
        candidate("4.3.0", ["0042_takosumi_oidc_issuer.sql"]),
      ),
    ).toBe("0042_takosumi_oidc_issuer.sql");
    expect(
      candidateIssuerMigration(
        candidate("4.3.1", [
          "0042_scoped_media_staged_references.sql",
          "0043_takosumi_oidc_issuer.sql",
        ]),
      ),
    ).toBe("0043_takosumi_oidc_issuer.sql");
    for (const version of ["4.3.1", "4.4.0", "5.0.0"]) {
      expect(() =>
        candidateIssuerMigration(
          candidate(version, ["0042_scoped_media_staged_references.sql"]),
        ),
      ).toThrow("candidate-issuer-migration-required");
    }
    expect(() =>
      candidateIssuerMigration(
        candidate("4.3.1", [
          "0042_takosumi_oidc_issuer.sql",
          "0043_takosumi_oidc_issuer.sql",
        ]),
      ),
    ).toThrow("candidate-ambiguous-issuer-migrations");
  });

  test("selects only a matching, checked Core/API lock and exact 4.3.1 candidate pins", () => {
    const select = (
      core: string,
      api = core,
      lockedCore = core,
      lockedApi = api,
      releaseCheck: { ok: boolean; blockers: string[] } = {
        ok: true,
        blockers: [],
      },
      candidate = candidate431Pins,
      declaredCoreSpec = `^${core}`,
      declaredApiSpec = `^${api}`,
      lockedCoreSpec = declaredCoreSpec,
      lockedApiSpec = declaredApiSpec,
    ) =>
      selectCandidateCorePins({
        releaseCheck,
        declaredCoreSpec,
        declaredApiSpec,
        lockedCoreSpec,
        lockedApiSpec,
        installedCoreVersion: core,
        installedApiVersion: api,
        lockedCoreVersion: lockedCore,
        lockedApiVersion: lockedApi,
        candidate431: candidate,
      });

    expect(select("4.3.0")).toEqual(pins.candidateCore);
    const candidate = select("4.3.1");
    expect(candidate).toMatchObject({
      version: "4.3.1",
      migrationCount: 42,
      runnerSha256:
        "f2141dc3c1e1349e7569a59b11c0e433b3bad2a26f8af867d4018d7bc7e7e3b8",
      migrationSqlResultSha256:
        "7d3c9c5f428a58ec8479fd60897392e49cddfa38899b394a63f318f0fc64f838",
    });
    expect(candidate.migrations).toHaveLength(42);
    expect(candidate.migrations.slice(-2)).toEqual(candidate431Pins.migrations);

    expect(() => select("4.3.1", "4.3.0")).toThrow(
      "candidate-core-api-lock-mismatch",
    );
    expect(() => select("4.3.1", "4.3.1", "4.3.0")).toThrow(
      "candidate-core-api-lock-mismatch",
    );
    expect(() =>
      select(
        "4.3.1",
        "4.3.1",
        "4.3.1",
        "4.3.1",
        { ok: true, blockers: [] },
        candidate431Pins,
        "^4.3.1",
        "^4.3.1",
        "^4.3.0",
        "^4.3.1",
      ),
    ).toThrow("candidate-core-workspace-lock-mismatch");
    expect(() =>
      select("4.3.1", "4.3.1", "4.3.1", "4.3.1", {
        ok: false,
        blockers: ["core_api.release_mismatch"],
      }),
    ).toThrow("candidate-core-release-check");
    expect(select("4.3.2")).toEqual({ ...candidate, version: "4.3.2" });
    expect(select("4.3.4")).toEqual({ ...candidate, version: "4.3.4" });
    expect(select("4.3.5")).toEqual({
      ...candidate,
      version: "4.3.5",
      migrationCount: 43,
      migrations: [
        ...candidate.migrations,
        {
          name: "0044_former_recipient_names.sql",
          sha256:
            "3ebbd26613e0f5fe3a49cd37d8d4860e93de265fffaee58b2093f978341e139f",
          bytes: 6295,
        },
      ],
    });
    expect(select("4.3.6")).toEqual({ ...select("4.3.5"), version: "4.3.6" });
    expect(select("4.3.7")).toEqual({ ...select("4.3.5"), version: "4.3.7" });
    expect(select("4.3.8")).toEqual({ ...select("4.3.5"), version: "4.3.8" });
    expect(select("4.3.9")).toEqual({ ...select("4.3.5"), version: "4.3.9" });
    expect(() => select("4.3.3")).toThrow("candidate-core-supported-release");

    for (const mutate of [
      (copy: typeof candidate431Pins) => {
        copy.runnerSha256 = "0".repeat(64);
      },
      (copy: typeof candidate431Pins) => {
        copy.migrationSqlResultSha256 = "0".repeat(64);
      },
      (copy: typeof candidate431Pins) => {
        copy.migrations[0].sha256 = "0".repeat(64);
      },
      (copy: typeof candidate431Pins) => {
        copy.migrations.pop();
      },
    ]) {
      const changed = structuredClone(candidate431Pins);
      mutate(changed);
      expect(() =>
        select(
          "4.3.1",
          "4.3.1",
          "4.3.1",
          "4.3.1",
          {
            ok: true,
            blockers: [],
          },
          changed,
        ),
      ).toThrow("candidate-core-431-pins");
    }
  });

  test("retains the current restore owner-pin default and permits the old namespaced pin", async () => {
    const origin = "https://historical-update.yurumeet.invalid";
    const need = (condition: boolean, label: string) => {
      if (!condition) throw new Error(label);
    };
    const current = await createSyntheticRestoreIssuer({ origin, need });
    expect(current.bindings).toEqual({
      OIDC_ISSUER_URL: "https://restore-issuer.yurumeet.invalid",
      OIDC_CLIENT_ID: "native-restore-synthetic-public-client",
      OIDC_OWNER_SUB: "restore_fixture",
    });
    const historical = await createSyntheticRestoreIssuer({
      origin,
      need,
      subject: "historical_owner",
      ownerPin: "takos:historical_owner",
    });
    expect(historical.bindings.OIDC_OWNER_SUB).toBe("takos:historical_owner");
    const foreign = await historical.fetch(
      new Request("https://real-issuer.example/oauth/jwks"),
    );
    const unsupported = await historical.fetch(
      new Request("https://restore-issuer.yurumeet.invalid/oauth/authorize"),
    );
    expect(foreign.status).toBe(502);
    expect(unsupported.status).toBe(502);
    expect(historical.evidence()).toMatchObject({
      blocked: 2,
      token: 0,
      userinfo: 0,
    });
  });
});

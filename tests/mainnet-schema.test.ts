import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { QueryTypes } from "sequelize";
import test from "node:test";

test("Mainnet service restarts retain exactly one nonce uniqueness constraint", {
  skip: process.env.BDAG_DATABASE_TEST !== "1",
}, async () => {
  const schema = "mainnet_sync_" + randomBytes(6).toString("hex");
  process.env.DB_SCHEMA = schema;
  process.env.NETWORK_ID = "1404";
  const { sequelize, initDB } = await import("../src/models/index.model");
  try {
    for (let i = 0; i < 3; i++) {
      await initDB();
      const constraints = await sequelize.query(
        `SELECT conname FROM pg_constraint
         WHERE conrelid = to_regclass(:relation) AND contype = 'u'
         AND convalidated AND pg_get_constraintdef(oid) = 'UNIQUE ("registrationNonce")'`,
        { replacements: { relation: schema + '."PoolTerms"' }, type: QueryTypes.SELECT },
      );
      assert.equal(constraints.length, 1);
    }
  } finally {
    await sequelize.dropSchema(schema, {});
    await sequelize.close();
  }
});

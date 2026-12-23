// Which Space a session reads and saves in (hooks/spaces.mjs, hooks/routing.mjs), against the fake API. Nothing leaves
// 127.0.0.1.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { findSpace, placeOf } from "../hooks/spaces.mjs";
import { createFakeMirabase } from "./team-fake-server.mjs";

const AMY = "mb_test_routing_amy_must_not_leak";
let fake;
let API;

before(async () => {
  fake = createFakeMirabase({ keys: { [AMY]: { principal_id: "prn_amy", kind: "human", roles: ["member"], display_name: "Amy", capabilities: ["knowledge:read", "knowledge:write"] } } });
  API = await fake.listen();
  // Bo shares the default Space of Bo with Amy; it is listed before Amy's own.
  fake.describe("col_bo", { name: "Bo", default_of: "prn_bo", members: { prn_bo: { role: "owner" }, prn_amy: { role: "editor" } } });
  fake.describe("col_amy", { name: "Amy", default_of: "prn_amy", members: { prn_amy: { role: "owner" } } });
});
after(() => fake.close());

const config = (extra = {}) => ({ apiUrl: API, apiKey: AMY, space: "default", captureMode: "auto", recall: true, ...extra });

test("a default Space that a colleague shares is not the user's own", async () => {
  const bo = { id: "z", name: "Bo", is_default: true, access_role: "editor" };
  const amy = { id: "a", name: "Amy", is_default: true, access_role: "owner" };
  assert.equal(findSpace([bo, amy], "default"), amy);
  assert.equal(findSpace([bo, { id: "x", name: "Product", is_default: false, access_role: "editor" }], "default"), undefined);
  assert.equal(findSpace([bo], "default"), bo, "the only Space there is: what the server uses too");

  const place = await placeOf(config());
  assert.equal(place.current.id, "col_amy");
  assert.equal(place.save.name, '"Amy"');
});

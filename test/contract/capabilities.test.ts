import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { MANIFESTS, PROVIDER_IDS } from "../../src/contract/capabilities/index.ts";

describe("capability registry 一致性", () => {
	test("每个 manifest 的 id 等于其注册表键（防 key/id 漂移）", () => {
		for (const id of PROVIDER_IDS) {
			assert.equal(MANIFESTS[id].id, id, `MANIFESTS.${id}.id 与键不一致（会导致 compile 的 as ProviderId 收窄失真）`);
		}
	});

	test("PROVIDER_IDS 与 MANIFESTS 键一致且非空", () => {
		assert.deepEqual([...PROVIDER_IDS].sort(), Object.keys(MANIFESTS).sort());
		assert.ok(PROVIDER_IDS.length > 0);
	});
});

/*! 口袋 pocket · 入口。
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import type { Context } from "whalelife";
import { PocketStore, type PocketStorage } from "./lib/model.ts";
import { fetchLinkSnapshot } from "./lib/fetch-link.ts";
import { registerTools } from "./lib/tools.ts";
import { registerWeb } from "./lib/web.ts";

export async function apply(ctx: Context): Promise<void> {
  const storage: PocketStorage = {
    load: () => ctx.config.read<unknown>("pocket.json").catch(() => ({})),
    save: (data) => ctx.config.save("pocket.json", data),
  };
  const store = new PocketStore(storage, { fetchSnapshot: fetchLinkSnapshot });
  registerTools(ctx, store);
  registerWeb(ctx, store);
  ctx.logger.info("口袋已启用", { storage: "data/pocket.json" });
}
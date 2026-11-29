import {
  EnvironmentRegistry,
  connectionRoutes,
  connectionRouteAddress,
  connectionRouteId,
} from "@t3tools/client-runtime/connection";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { createEnvironmentCatalogAtoms } from "@t3tools/client-runtime/state/connections";

import { connectionAtomRuntime } from "./runtime";

export const environmentCatalog = createEnvironmentCatalogAtoms(connectionAtomRuntime);

export const removeArtaiRoutes = createRuntimeCommand(connectionAtomRuntime, {
  label: "artai:remove-account-routes",
  execute: Effect.fn("removeArtaiRoutes")(function* (ports: readonly number[]) {
    const addresses = new Set(ports.map((port) => "http://127.0.0.1:" + port));
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const entries = yield* SubscriptionRef.get(registry.entries);
    for (const entry of entries.values()) {
      for (const route of connectionRoutes(entry)) {
        const address = connectionRouteAddress(route);
        if (
          route.target._tag === "BearerConnectionTarget" &&
          address &&
          addresses.has(address.replace(/\/$/, ""))
        ) {
          yield* registry.removeRoute(entry.target.environmentId, connectionRouteId(route.target));
        }
      }
    }
  }),
});

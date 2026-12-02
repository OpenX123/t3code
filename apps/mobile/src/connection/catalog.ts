import {
  EnvironmentRegistry,
  findAccountRelayRoute,
  type AccountRelayRouteBinding,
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
  execute: Effect.fn("removeArtaiRoutes")(function* (
    input: readonly number[] | (AccountRelayRouteBinding & { readonly deviceId: string }),
  ) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const bindings = "deviceId" in input ? [input] : input.map((port) => ({ port }));
    for (const binding of bindings) {
      const entries = yield* SubscriptionRef.get(registry.entries);
      const route = findAccountRelayRoute(entries.values(), binding);
      if (route)
        yield* registry.removeRoute(route.target.environmentId, connectionRouteId(route.target));
    }
  }),
});

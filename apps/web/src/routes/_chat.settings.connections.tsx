import { createFileRoute } from "@tanstack/react-router";
import { ConnectionsSettings } from "../components/settings/ConnectionsSettings";

import { PlatformAccountSidebar } from "../components/sidebar/PlatformAccountSidebar";

function SettingsConnectionsRoute() {
  return (
    <>
      <PlatformAccountSidebar settings />
      <ConnectionsSettings view="environments" />
    </>
  );
}

export const Route = createFileRoute("/_chat/settings/connections")({
  component: SettingsConnectionsRoute,
});

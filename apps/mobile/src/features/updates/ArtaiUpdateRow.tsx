import { requireOptionalNativeModule } from "expo";
import { nativeApplicationVersion } from "expo-application";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { checkArtaiUpdate, type ArtaiUpdate } from "@t3tools/shared/artaiUpdates";
import { SettingsRow } from "../settings/components/SettingsRow";

const updater = requireOptionalNativeModule<{
  install(version: string, sha256: string, size: number): Promise<boolean>;
}>("ArtaiUpdate");

export function ArtaiUpdateRow() {
  const gt = useGT();
  const [status, setStatus] = useState("");
  const [offer, setOffer] = useState<ArtaiUpdate | null>(null);
  const busy = useRef(false);
  const [pending, setPending] = useState(false);
  if (!updater || !nativeApplicationVersion) return null;

  async function act() {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    if (offer) {
      setStatus(gt`Downloading and verifying the installer…`);
      await updater!.install(offer.version, offer.sha256, offer.size).then(
        (opened) =>
          setStatus(
            opened
              ? gt`Confirm the update in the system installer.`
              : gt`Allow app installs, then tap Download and install again.`,
          ),
        (error: unknown) =>
          setStatus(error instanceof Error ? error.message : gt`Update failed. Try again.`),
      );
    } else {
      setStatus(gt`Checking…`);
      await checkArtaiUpdate(nativeApplicationVersion!, "android-arm64.apk").then(
        (update) => {
          setOffer(update);
          setStatus(update ? `${(update.size / 1024 / 1024).toFixed(1)} MiB` : gt`Up to date`);
        },
        (error: unknown) =>
          setStatus(
            error instanceof Error ? error.message : gt`Could not check for updates. Try again.`,
          ),
      );
    }
    busy.current = false;
    setPending(false);
  }

  return (
    <SettingsRow
      icon="arrow.down.circle"
      label={
        offer ? gt`Download and install ${{ version: offer.version }}` : gt`Check for app updates`
      }
      value={status || undefined}
      disabled={pending}
      onPress={() => void act()}
    />
  );
}

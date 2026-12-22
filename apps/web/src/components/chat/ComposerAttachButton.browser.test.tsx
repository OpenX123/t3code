import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ComposerAttachButton } from "./ComposerAttachmentStrip";

it("opens each native picker directly even when adding a secret is available", async () => {
  const onOpenPicker = vi.fn();
  const onPickFolder = vi.fn();
  const onAddSecret = vi.fn();
  await using _screen = await render(
    <ComposerAttachButton
      onOpenPicker={onOpenPicker}
      onPickFolder={onPickFolder}
      onAddSecret={onAddSecret}
    />,
  );

  await userEvent.click(page.getByRole("button", { name: "Attach files" }));
  expect(onOpenPicker).toHaveBeenCalledOnce();
  expect(onPickFolder).not.toHaveBeenCalled();
  await userEvent.click(page.getByRole("button", { name: "Add folder" }));

  expect(onPickFolder).toHaveBeenCalledOnce();
  expect(onOpenPicker).toHaveBeenCalledOnce();
  expect(onAddSecret).not.toHaveBeenCalled();
  await userEvent.click(page.getByRole("button", { name: "Add a secret" }));
  expect(onAddSecret).toHaveBeenCalledOnce();
  expect(onPickFolder).toHaveBeenCalledOnce();
  expect(onOpenPicker).toHaveBeenCalledOnce();
});

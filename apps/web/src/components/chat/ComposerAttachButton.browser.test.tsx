import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ComposerAttachButton } from "./ComposerAttachmentStrip";

it("opens the requested native picker directly", async () => {
  const onOpenPicker = vi.fn();
  const onPickFolder = vi.fn();
  await using _screen = await render(
    <ComposerAttachButton onOpenPicker={onOpenPicker} onPickFolder={onPickFolder} />,
  );

  await userEvent.click(page.getByRole("button", { name: "Attach files" }));
  expect(onOpenPicker).toHaveBeenCalledOnce();
  expect(onPickFolder).not.toHaveBeenCalled();
  await userEvent.click(page.getByRole("button", { name: "Add folder" }));

  expect(onPickFolder).toHaveBeenCalledOnce();
  expect(onOpenPicker).toHaveBeenCalledOnce();
});

import { expect, it } from "vite-plus/test";

import { render } from "../../test/render";
import { ReasoningTranslationView } from "./ReasoningTranslationView";

const renderText = (text: string) => <p>{text}</p>;

it("shows the original when there is no translation yet", async () => {
  await using screen = await render(
    <ReasoningTranslationView
      original="原文"
      translated=""
      status="translating"
      display="replace"
      render={renderText}
    />,
  );

  await expect.element(screen.getByText("原文")).toBeInTheDocument();
});

it("shows the original and a notice when translation failed", async () => {
  await using screen = await render(
    <ReasoningTranslationView
      original="原文"
      translated=""
      status="failed"
      display="replace"
      render={renderText}
    />,
  );

  await expect.element(screen.getByText("原文")).toBeInTheDocument();
  await expect
    .element(screen.getByText("Translation failed. Showing the original."))
    .toBeInTheDocument();
});

it("shows only the translation in replace mode", async () => {
  await using screen = await render(
    <ReasoningTranslationView
      original="原文"
      translated="译文"
      status="done"
      display="replace"
      render={renderText}
    />,
  );

  await expect.element(screen.getByText("译文")).toBeInTheDocument();
  expect(screen.container.textContent).not.toContain("原文");
});

it("shows both in below mode", async () => {
  await using screen = await render(
    <ReasoningTranslationView
      original="原文"
      translated="译文"
      status="done"
      display="below"
      render={renderText}
    />,
  );

  await expect.element(screen.getByText("译文")).toBeInTheDocument();
  await expect.element(screen.getByText("原文")).toBeInTheDocument();
});

it("shows both in sideBySide mode", async () => {
  await using screen = await render(
    <ReasoningTranslationView
      original="原文"
      translated="译文"
      status="done"
      display="sideBySide"
      render={renderText}
    />,
  );

  await expect.element(screen.getByText("译文")).toBeInTheDocument();
  await expect.element(screen.getByText("原文")).toBeInTheDocument();
});

it("toggles back to the original in toggle mode", async () => {
  await using screen = await render(
    <ReasoningTranslationView
      original="原文"
      translated="译文"
      status="done"
      display="toggle"
      render={renderText}
    />,
  );

  await expect.element(screen.getByText("译文")).toBeInTheDocument();
  await screen.getByRole("button", { name: "Show original" }).click();
  await expect.element(screen.getByText("原文")).toBeInTheDocument();
  await screen.getByRole("button", { name: "Show translation" }).click();
  await expect.element(screen.getByText("译文")).toBeInTheDocument();
});

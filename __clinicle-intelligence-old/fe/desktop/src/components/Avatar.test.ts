import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  BotAvatar,
  MausAvatar,
  resolveBotAvatarOutcome,
  type BotAvatarProps,
  type MausAvatarProps,
} from "./Avatar";
import { MASCOT_BODIES } from "../../../../be/ai/shared/mascot-bodies";

const render = (props: Partial<MausAvatarProps>) =>
  renderToStaticMarkup(createElement(MausAvatar, { color: "green", animated: false, ...props }));

const renderBot = (bot: Partial<BotAvatarProps["bot"]>) =>
  renderToStaticMarkup(
    createElement(BotAvatar, { bot: { color: "green", ...bot }, animated: false }),
  );

const ORBIT = 'data-avatar="clinicle-orbit"';

describe("MausAvatar body", () => {
  it("is the Clinicle orbit when no body is given", () => {
    const markup = render({});
    expect(markup).toContain(ORBIT);
    expect(markup).not.toContain(MASCOT_BODIES.cursor.fit);
  });

  it("is the Clinicle orbit for the default body", () => {
    expect(render({ bodyId: "cursor" })).toContain(ORBIT);
  });

  it("wears the body it is given", () => {
    const markup = render({ bodyId: "star" });
    expect(markup).toContain(MASCOT_BODIES.star.fit);
    expect(markup).not.toContain(ORBIT);
  });

  it("falls back to the orbit for an unknown body", () => {
    // SAFETY: "hexagram" is deliberately not a MascotBodyId, to exercise the runtime fallback for persisted or streamed
    // data.
    expect(render({ bodyId: "hexagram" as MausAvatarProps["bodyId"] })).toContain(ORBIT);
  });

  it("paints the body with the per-bot gradient, never a flat black fill", () => {
    const markup = render({ bodyId: "circle" });
    expect(markup).not.toContain('fill="#000000"');
    expect(markup).not.toContain("{{GRADIENT}}");
    expect(markup).toContain("url(#");
  });

  it("paints the default bot's orbit in the brand's sky, deep sky and mint", () => {
    const markup = render({ color: "chrome" });
    for (const dot of ["#4DB8F0", "#2E9FDC", "#5EDEC8"]) expect(markup).toContain(`fill="${dot}"`);
  });

  it("paints chrome on any other body in the brand's sky, not steel", () => {
    const markup = render({ color: "chrome", bodyId: "star" });
    expect(markup).toContain("#2E9FDC");
    expect(markup).not.toContain("#AEB8C3");
    expect(markup).not.toContain("<image");
  });

  it("labels the orbit for assistive tech only when it has a name", () => {
    expect(render({ label: "Clinicle Intelligence" })).toContain('aria-label="Clinicle Intelligence"');
    expect(render({})).toContain('aria-hidden="true"');
  });
});

describe("mascot facial feature colors", () => {
  it.each([["deepSky", "#2E9FDC"], ["mint", "#5EDEC8"], ["sky", "#4DB8F0"], ["white", "#ffffff"], ["black", "#000000"]] as const)(
    "uses %s for both eyes and mouth on every faced body",
    (mascotFaceColor, ink) => {
      for (const mascotBody of ["star", "pumpkin", "vampire"] as const) {
        for (const color of ["green", "chrome"] as const) {
          const markup = renderBot({ color, mascotBody, mascotFaceColor });
          expect(markup).toContain(`fill="${ink}"`);
          expect(markup).toContain(`stroke="${ink}"`);
          expect(markup).not.toContain('visibility="hidden"');
        }
      }
    },
  );

  it("draws the orbit in one ink for a coloured choice, as the mark's mono version", () => {
    const markup = renderBot({ color: "chrome", mascotFaceColor: "mint" });
    expect(markup.match(/<circle[^>]*fill="#5EDEC8"/g)).toHaveLength(3);
  });

  it("reverses the orbit out of a filled tile for a light choice, keeping the payers dot mint", () => {
    const markup = renderBot({ color: "chrome", mascotFaceColor: "mist" });
    expect(markup.match(/<circle[^>]*fill="#EBF5FF"/g)).toHaveLength(2);
    expect(markup.match(/<circle[^>]*fill="#5EDEC8"/g)).toHaveLength(1);
  });

  it("keeps default inks when an override is reset or comes from an older profile", () => {
    expect(renderBot({ color: "chrome", mascotBody: "star", mascotFaceColor: null })).toContain('stroke="#F4FAFE"');
    expect(renderBot({ mascotBody: "pumpkin" })).toContain('stroke="#0d0a10"');
    expect(renderBot({ mascotBody: "star" })).toContain('stroke="#ffffff"');
  });

  it("does not paint features over an uploaded image", () => {
    const markup = renderBot({ mascotFaceColor: "black", avatarUrl: "/api/attachments/photo.png", avatarCrop: "circle" });
    expect(markup).toContain("<img");
    expect(markup).not.toContain("<svg");
  });
});

describe("BotAvatar's two avatar outcomes", () => {
  it("zooms and positions a custom image inside its crop", () => {
    const markup = renderBot({
      avatarUrl: "/api/attachments/cat.webp",
      avatarCrop: "circle",
      avatarZoom: 2,
      avatarFocusX: 0.25,
      avatarFocusY: 0.75,
    });
    expect(markup).toContain("scale(2)");
    expect(markup).toContain("25% 75%");
    expect(markup).toContain("border-radius:50%");
  });

  it("renders a flat cropped image for circle/rounded/square, with no mascot at all", () => {
    const markup = renderBot({ avatarUrl: "/api/attachments/cat.webp", avatarCrop: "circle" });
    expect(markup).toContain("<img");
    expect(markup).not.toContain("<svg");
  });

  it("shows the image as it is, with no mascot face painted on it", () => {
    const markup = renderBot({ avatarUrl: "/api/attachments/cat.webp", avatarCrop: "square" });
    expect(markup).toContain("border-radius:0");
    expect(markup).toContain("<img");
    expect(markup).not.toContain("<image");
    expect(markup).not.toContain("radialGradient");
  });

  it("renders the gradient mascot when the crop is mascot, image or not", () => {
    const markup = renderBot({ avatarUrl: "/api/attachments/cat.webp", avatarCrop: "mascot" });
    expect(markup).not.toContain("<img");
    expect(markup).toContain("<svg");
  });

  it("falls back to the gradient mascot when a flat crop has no valid image", () => {
    const markup = renderBot({ avatarUrl: undefined, avatarCrop: "circle" });
    expect(markup).not.toContain("<img");
    expect(markup).toContain("<svg");
  });
});

describe("resolveBotAvatarOutcome", () => {
  // imageFailed is set by the <img>'s onError, which renderToStaticMarkup never fires, so the decision is a pure
  // function.
  it("falls back to the gradient mascot for an image that failed to load", () => {
    expect(
      resolveBotAvatarOutcome({ avatarCrop: "circle", hasUrl: true, imageFailed: true }),
    ).toBe("gradientMascot");
  });

  it("renders a good flat image flat", () => {
    expect(
      resolveBotAvatarOutcome({ avatarCrop: "rounded", hasUrl: true, imageFailed: false }),
    ).toBe("flatImage");
  });

  it("keeps the mascot crop on the gradient mascot even with a loaded image", () => {
    expect(
      resolveBotAvatarOutcome({ avatarCrop: "mascot", hasUrl: true, imageFailed: false }),
    ).toBe("gradientMascot");
  });

  it("falls back to the gradient mascot when there is no image at all", () => {
    expect(
      resolveBotAvatarOutcome({ avatarCrop: "square", hasUrl: false, imageFailed: false }),
    ).toBe("gradientMascot");
  });
});

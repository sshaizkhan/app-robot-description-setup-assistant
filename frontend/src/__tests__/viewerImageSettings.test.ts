import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_IMAGE_SETTINGS,
  getImageSettings,
  imageFilterCss,
  setImageSettings,
} from "../viewerImageSettings";

describe("viewerImageSettings", () => {
  beforeEach(() => {
    setImageSettings(DEFAULT_IMAGE_SETTINGS); // reset shared store
  });

  it("builds a CSS filter string from settings", () => {
    expect(imageFilterCss({ brightness: 0.9, saturation: 0.8, contrast: 1.1 }))
      .toBe("brightness(0.9) saturate(0.8) contrast(1.1)");
  });

  it("merges a partial update, leaving other fields untouched", () => {
    setImageSettings({ brightness: 1.2 });
    const s = getImageSettings();
    expect(s.brightness).toBe(1.2);
    expect(s.saturation).toBe(DEFAULT_IMAGE_SETTINGS.saturation);
    expect(s.contrast).toBe(DEFAULT_IMAGE_SETTINGS.contrast);
  });

  it("falls back to defaults for non-finite values", () => {
    setImageSettings({ contrast: Number.NaN });
    expect(getImageSettings().contrast).toBe(DEFAULT_IMAGE_SETTINGS.contrast);
  });
});

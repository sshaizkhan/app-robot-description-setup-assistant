/**
 * Shared image-adjustment settings for the 3D viewers (brightness / saturation
 * / contrast). Applied as a CSS filter on the viewer canvas. A single store is
 * persisted to localStorage and broadcast to every mounted Viewer3D, so tuning
 * one viewer immediately updates the others and survives reloads / new tabs.
 */
import { useEffect, useState } from "react";

export interface ImageSettings {
  brightness: number; // 1 = neutral
  saturation: number; // 1 = neutral
  contrast: number; // 1 = neutral
}

// Vendor URDF materials render hot and oversaturated under the room IBL; nudge
// the defaults down so robots look right out of the box (still user-tunable).
export const DEFAULT_IMAGE_SETTINGS: ImageSettings = {
  brightness: 0.92,
  saturation: 0.82,
  contrast: 1.04,
};

export const IMAGE_RANGES = {
  brightness: { min: 0.5, max: 1.5, step: 0.01 },
  saturation: { min: 0, max: 2, step: 0.01 },
  contrast: { min: 0.5, max: 1.5, step: 0.01 },
} as const;

const STORAGE_KEY = "rdsa.viewerImage";

function clamp(s: Partial<ImageSettings>): ImageSettings {
  const n = (v: unknown, d: number) =>
    typeof v === "number" && isFinite(v) ? v : d;
  return {
    brightness: n(s.brightness, DEFAULT_IMAGE_SETTINGS.brightness),
    saturation: n(s.saturation, DEFAULT_IMAGE_SETTINGS.saturation),
    contrast: n(s.contrast, DEFAULT_IMAGE_SETTINGS.contrast),
  };
}

function read(): ImageSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return clamp(JSON.parse(raw));
  } catch {
    /* ignore malformed/blocked storage */
  }
  return { ...DEFAULT_IMAGE_SETTINGS };
}

let current = read();
const listeners = new Set<(s: ImageSettings) => void>();

export function getImageSettings(): ImageSettings {
  return current;
}

export function setImageSettings(next: Partial<ImageSettings>): void {
  current = clamp({ ...current, ...next });
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(current));
  } catch {
    /* ignore blocked storage */
  }
  listeners.forEach((l) => l(current));
}

export function imageFilterCss(s: ImageSettings): string {
  return `brightness(${s.brightness}) saturate(${s.saturation}) contrast(${s.contrast})`;
}

// Cross-tab sync: another tab writing the key updates this one. Registered once.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key !== STORAGE_KEY) return;
    current = read();
    listeners.forEach((l) => l(current));
  });
}

/**
 * Subscribe to the shared image settings. Returns the current value and a
 * setter that updates the store for every viewer at once.
 */
export function useViewerImageSettings(): [
  ImageSettings,
  (next: Partial<ImageSettings>) => void,
] {
  const [settings, setLocal] = useState<ImageSettings>(current);
  useEffect(() => {
    const onChange = (s: ImageSettings) => setLocal(s);
    listeners.add(onChange);
    setLocal(current); // sync to any change since first render
    return () => {
      listeners.delete(onChange);
    };
  }, []);
  return [settings, setImageSettings];
}

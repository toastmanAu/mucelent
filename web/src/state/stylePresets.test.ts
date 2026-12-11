import { describe, expect, it } from "vitest";
import { presetById, STYLE_GROUPS, styleFor, type StylePreset } from "./stylePresets";

const all: StylePreset[] = STYLE_GROUPS.flatMap((g) => g.presets);
const CHARSET = /^[a-z0-9 ,&'-]+$/;
// Accidents a reviewer would catch by eye: real artists, bands, labels, brands, songs.
const DENY = [
  "beatles", "beyonce", "taylor", "swift", "drake", "kanye", "eminem", "madonna", "prince", "bowie",
  "radiohead", "nirvana", "metallica", "daft punk", "zimmer", "enya", "adele", "elvis", "sinatra",
  "coltrane", "miles davis", "marley", "shakira", "bad bunny", "billie", "eilish", "kendrick", "rihanna",
  "dylan", "cash", "dolly", "motown", "stax", "def jam", "roland", "moog", "fender", "gibson", "yamaha",
  "korg", "tr-808", "808", "909", "spotify", "lofi girl", "ghibli", "disney", "sabbath", "slayer",
  "ramones", "telecaster", "stratocaster", "les paul", "hammond", "rhodes", "wurlitzer", "steinway", "sex pistols", "my bloody", "cocteau", "aphex", "burial", "skrillex", "nujabes", " style of",
  " like ",
];

describe("style presets", () => {
  it("has 10-12 genre groups of 5-8 presets, 60-80 in total", () => {
    expect(STYLE_GROUPS.length).toBeGreaterThanOrEqual(10);
    expect(STYLE_GROUPS.length).toBeLessThanOrEqual(12);
    for (const g of STYLE_GROUPS) {
      expect(g.presets.length, g.genre).toBeGreaterThanOrEqual(5);
      expect(g.presets.length, g.genre).toBeLessThanOrEqual(8);
    }
    expect(all.length).toBeGreaterThanOrEqual(60);
    expect(all.length).toBeLessThanOrEqual(80);
  });

  it("covers the genres the owner asked for", () => {
    const genres = STYLE_GROUPS.map((g) => g.genre);
    for (const g of ["Pop", "Rock", "Indie & Alternative", "Electronic & Dance", "Hip-hop & R&B", "Folk & Country",
      "Jazz & Blues", "Soul & Funk", "Metal & Punk", "Ambient & Cinematic", "Latin & World", "Lo-fi & Chill"]) {
      expect(genres).toContain(g);
    }
  });

  it("ids are unique stable kebab-case, labels and tag strings are unique", () => {
    const ids = all.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)+$/);
    expect(new Set(all.map((p) => p.tags)).size).toBe(all.length);
    for (const g of STYLE_GROUPS) {
      const labels = g.presets.map((p) => p.label);
      expect(new Set(labels).size, g.genre).toBe(labels.length);
    }
  });

  it("every tag string is 40-140 chars, lowercase plain ASCII, no duplicate tags, no artist-like token", () => {
    for (const p of all) {
      for (const kind of ["song", "instrumental"] as const) {
        const s = styleFor(p, kind);
        expect(s.length, `${p.id} ${kind}`).toBeGreaterThanOrEqual(40);
        expect(s.length, `${p.id} ${kind}`).toBeLessThanOrEqual(140);
        expect(s, p.id).toMatch(CHARSET);
        const tags = s.split(",").map((t) => t.trim());
        expect(tags.every((t) => t.length > 0), p.id).toBe(true);
        expect(new Set(tags).size, p.id).toBe(tags.length);
        const padded = ` ${s} `;
        for (const bad of DENY) expect(padded.includes(bad), `${p.id} contains "${bad}"`).toBe(false);
      }
      if (p.vocal !== undefined) expect(p.vocal, p.id).toMatch(CHARSET);
    }
  });

  it("instrumental tags never carry the vocal part; song tags do", () => {
    const vocal = all.filter((p) => p.vocal);
    expect(vocal.length).toBeGreaterThan(30);
    for (const p of vocal) {
      expect(styleFor(p, "song")).toBe(`${p.tags}, ${p.vocal}`);
      expect(styleFor(p, "instrumental")).toBe(p.tags);
      expect(p.tags).not.toMatch(/\b(vocals?|singers?|rap|rapping|choir|voices?|sung)\b/);
    }
  });

  it("presetById finds a preset and returns undefined for unknown or empty ids", () => {
    expect(presetById("rock-shoegaze")?.label).toBeTruthy();
    expect(presetById("")).toBeUndefined();
    expect(presetById("no-such-preset")).toBeUndefined();
    expect(presetById("constructor")).toBeUndefined();
  });
});

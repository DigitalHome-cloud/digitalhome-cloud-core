// A home's inventory (darkfactory ADR 0021): DigitalHome.Cloud's profile of
// @dlab5/inventory, and its categories in step with the SKOS vocabulary.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import "../../amplify/functions/inventory/profile.ts";
import { ForeignLabel, foreignOf, labelUrl, markOf, normalise } from "@dlab5/inventory/codes";
import { Refused, boxFields, category, kindFits } from "@dlab5/inventory/stock";
import { categories, generated } from "../../scripts/inventory-categories.mjs";

describe("labels", () => {
  it("are the portal's, marked DHC", () => {
    expect(labelUrl("K7Q2M9")).toBe("HTTPS://PORTAL.DIGITALHOME.CLOUD/T/K7Q2M9");
    expect(markOf("dhc")).toBe("DHC");
    expect(normalise("https://portal.digitalhome.cloud/T/K7Q2M9")).toEqual({ kind: "m5", value: "K7Q2M9" });
    expect(normalise("https://portal.digitalhome.cloud/fr/t/k7q2m9")).toEqual({ kind: "m5", value: "K7Q2M9" });
    expect(normalise("DHC K7Q2M9")).toEqual({ kind: "m5", value: "K7Q2M9" });
  });
  it("a Maker-5 label is Maker-5's, to import from there, never bound here", () => {
    expect(foreignOf("HTTPS://MAKER5.CLOUD/T/K7Q2M9")).toEqual({ system: "maker5", value: "K7Q2M9" });
    expect(foreignOf("M5 K7Q2M9")).toEqual({ system: "maker5", value: "K7Q2M9" });
    expect(() => normalise("HTTPS://MAKER5.CLOUD/T/K7Q2M9")).toThrow(ForeignLabel);
  });
  it("a blank tag of ADR 0018 keeps working, as an alias", () => {
    expect(normalise("https://portal.digitalhome.cloud/fr/id/?t=t-abcdefghjk")).toEqual({ kind: "qr", value: "tag:t-abcdefghjk" });
    expect(normalise("https://stage.example.org/id?t=t-ABCDEFGHJK")).toEqual({ kind: "qr", value: "tag:t-abcdefghjk" });
  });
});

describe("places", () => {
  it("go up to a room of the twin, which holds cabinets", () => {
    expect(boxFields({ name: "Cellar", kind: "room", spaceIri: "https://digitalhome.cloud/id/h-abcdefghjk#cellar" }).spaceIri)
      .toBe("https://digitalhome.cloud/id/h-abcdefghjk#cellar");
    expect(() => boxFields({ name: "Cellar", kind: "room" })).toThrow(Refused);
    expect(kindFits("cabinet", "room")).toBeNull();
    expect(kindFits("room", "cabinet")).toMatch(/no box/);
  });
});

describe("categories", () => {
  it("are generated from schema/skos/inventory-concepts.ttl", () => {
    expect(fs.readFileSync(new URL("../../amplify/functions/inventory/categories.generated.ts", import.meta.url), "utf8")).toBe(generated());
  });
  it("have two levels, labels in three languages, and other", () => {
    const list = categories();
    expect(list.find((c) => c.code === "network/router")).toMatchObject({ top: "network", class: "https://brickschema.org/schema/Brick#Network_Router" });
    for (const c of list) {
      expect(Object.keys(c.label).sort()).toEqual(["de", "en", "fr"]);
      if (c.top) expect(list.some((x) => x.code === c.top)).toBe(true);
    }
    expect(category("network/router")).toBe("network/router");
    expect(category("nonsense")).toBe("other");
  });
});

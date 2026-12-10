import { describe, expect, it } from "vitest";
import { buildAuthorizationUrl } from "../src/monzo/oauth.js";
import { formatMoney, parseMajorUnits } from "../src/money.js";
import { config } from "./helpers.js";

describe("money", () => {
  it("formats minor units", () => {
    expect(formatMoney(-1234, "GBP")).toBe("-£12.34");
    expect(formatMoney(500, "JPY")).toBe("JP¥500");
  });
  it("parses major units to pence", () => {
    expect(parseMajorUnits("12.5")).toBe(1250);
    expect(parseMajorUnits("3")).toBe(300);
    expect(() => parseMajorUnits("1.234")).toThrow();
    expect(() => parseMajorUnits("-1")).toThrow();
  });
});

describe("oauth", () => {
  it("builds the authorization URL", () => {
    const url = new URL(buildAuthorizationUrl(config().oauth, "st"));
    expect(url.origin).toBe("https://auth.monzo.com");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "oauth2client_1",
      redirect_uri: "http://localhost:8765/oauth/callback",
      response_type: "code",
      state: "st",
    });
  });
});

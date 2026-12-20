import { describe, expect, it } from "vitest";
import nextConfig, { publicHttpsOrigin } from "@/next.config";

describe("CSP do Google Ads", () => {
  it("aceita somente uma origem HTTPS limpa para a ponte de retorno", () => {
    expect(publicHttpsOrigin("https://return.example.test")).toBe("https://return.example.test");
    expect(publicHttpsOrigin("https://return.example.test/path?ignored=1")).toBeNull();
    expect(publicHttpsOrigin("http://return.example.test")).toBeNull();
    expect(publicHttpsOrigin("https://user:password@return.example.test")).toBeNull();
    expect(publicHttpsOrigin("not-a-url")).toBeNull();
  });

  it("libera os endpoints necessarios para a conversao e o Tag Assistant", async () => {
    const rules = await nextConfig.headers?.();
    const policy = rules?.[0]?.headers.find(
      ({ key }) => key === "Content-Security-Policy",
    )?.value;

    expect(policy).toBeDefined();
    expect(directive(policy!, "script-src")).toEqual(expect.arrayContaining([
      "https://www.googletagmanager.com",
      "https://www.googleadservices.com",
      "https://googleads.g.doubleclick.net",
      "https://www.google.com",
    ]));
    expect(directive(policy!, "connect-src")).toEqual(expect.arrayContaining([
      "https://www.googletagmanager.com",
      "https://www.googleadservices.com",
      "https://googleads.g.doubleclick.net",
      "https://pagead2.googlesyndication.com",
      "https://www.google.com",
      "https://www.google.com.br",
      "https://ad.doubleclick.net",
    ]));
    expect(directive(policy!, "frame-src")).toContain("https://www.googletagmanager.com");
  });
});

function directive(policy: string, name: string) {
  const value = policy.split("; ").find((part) => part.startsWith(`${name} `));
  return value?.split(" ").slice(1) ?? [];
}

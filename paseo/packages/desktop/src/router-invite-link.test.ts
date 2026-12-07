import { describe, expect, it } from "vitest";
import { parseRouterInviteLink, parseRouterInviteLinkFromArgv } from "./router-invite-link.js";

describe("router invite deep links", () => {
  it("parses router://invite/<token>", () => {
    const parsed = parseRouterInviteLink("router://invite/abcDEF_123456");
    expect(parsed).toEqual({
      token: "abcDEF_123456",
      url: "router://invite/abcDEF_123456",
    });
  });

  it("parses router://invite?token=<token>", () => {
    const parsed = parseRouterInviteLink("router://invite?token=team_inv_99");
    expect(parsed?.token).toBe("team_inv_99");
  });

  it("parses https join channelinvite URLs", () => {
    const parsed = parseRouterInviteLink(
      "https://router.teleport.computer/join?channelinvite=tok_12345678",
    );
    expect(parsed?.token).toBe("tok_12345678");
  });

  it("rejects unrelated schemes and malformed tokens", () => {
    expect(parseRouterInviteLink("paseo://agent/srv_1/agt_2")).toBeNull();
    expect(parseRouterInviteLink("router://invite/bad")).toBeNull();
    expect(parseRouterInviteLink("javascript:alert(1)")).toBeNull();
  });

  it("extracts invite link from second-instance argv", () => {
    const parsed = parseRouterInviteLinkFromArgv([
      "Router.exe",
      "--flag",
      "router://invite/validToken99",
    ]);
    expect(parsed?.token).toBe("validToken99");
  });
});

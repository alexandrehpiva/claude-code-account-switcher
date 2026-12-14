import { describe, expect, it } from "vitest";
import { loginArgs } from "../src/swap/vault-login.js";

describe("login e-mail", () => {
  it.each(["-x", "--sso", "a b@c.d", "a@b@c.d", "@c.d", "a@", "a@nodot", ""])(
    "given the e-mail %j, when the arguments are built, then it is refused",
    (email) => {
      // When
      const build = () => loginArgs({ email });
      // Then
      expect(build).toThrow(/nothing was started/u);
    },
  );

  it("given a normal e-mail and --sso, when the arguments are built, then both are passed", () => {
    // When
    const args = loginArgs({ email: "person@example.test", sso: true });
    // Then
    expect(args).toEqual(["auth", "login", "--email", "person@example.test", "--sso"]);
  });
});

import { expect, test } from "./fixtures";

// Unit tests can't cover this step: Vitest hands a CommonJS package's default
// import over differently from the bundler the app is built with, so a QR code
// component that crashed the page in a browser still rendered there.
test("mandatory two-factor enrollment reaches the QR code and accepts a code", async ({
  page,
  mswControl,
}) => {
  await mswControl.registerMany([
    {
      method: "post",
      url: "/api/auth/two-factor/enable",
      body: {
        method: "totp",
        totpURI:
          "otpauth://totp/Example:user@example.com?secret=JBSWY3DPEHPK3PXP&issuer=Example",
        backupCodes: ["example-code-1", "example-code-2"],
      },
    },
    { method: "post", url: "/api/auth/two-factor/verify-totp", body: {} },
  ]);

  await page.goto("/auth/two-factor-setup");
  await page.getByLabel("Password").fill("synthetic-password");
  await page.getByRole("button", { name: "Continue" }).click();

  await expect(page.getByText("Scan the QR Code")).toBeVisible();
  await expect(page.locator("form svg path").first()).toBeVisible();

  await page.getByLabel("One-time code").fill("123456");
  await page.getByRole("button", { name: "Verify" }).click();
  await expect(page.getByText("example-code-1")).toBeVisible();
});

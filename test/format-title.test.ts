import { expect, it } from "vitest";
import { formatTitle } from "../format-title";
import { parseDecision } from "../model";

const columns = (text: string) => [...text].reduce((sum, char) => sum + (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(char) ? 2 : 1), 0);

it("keeps ordinary punctuation inside a title", () => {
  for (const title of [
    "Fix the user's login bug", "Don't retry failed C# builds", "Corriger l'erreur d'authentification", "Corriger l’erreur d’authentification",
    "Review PR #2467839 (merge queue)", "#123 follow-up fixes", "Fix issue #123", "R&D budget for Q3, part 2", "Notify @team about the rollout",
    "Fix: retry the login request", "Rename \"foo\" to \"bar\"", "Compare a < b and c > d", "Speed up C++ builds", "Reach 100% coverage",
    "Clean up .gitignore rules", "Update src/app.ts and package.json", "Use snake_case names", "Fix (flaky) upload test",
  ]) expect(formatTitle(title), title).toBe(title);
});

it("removes wrappers, markup, tags and leading labels", () => {
  for (const raw of ['"Fix login"', "'Fix login'", "`Fix login`", "“Fix login”", "‘Fix login’", "**Fix login**", "*Fix login*", "<title>Fix login</title>",
    "Title: Fix login", "title: \"Fix login\"", "Thread title: Fix login", "Commit message: Fix login", "Commit: Fix login", "Message: Fix login",
    "Subject: Fix login", "Transcript: Fix login", "TITLE : **\"Fix login\"**", "# Fix login", "- Fix login", "“Fix login”.", "Fix `login`"]) expect(formatTitle(raw), raw).toBe("Fix login");
  expect(formatTitle("Title: Fix the user's login bug")).toBe("Fix the user's login bug");
  expect(formatTitle("'Don't retry failed C# builds'")).toBe("Don't retry failed C# builds");
  // A label inside the title is ordinary text.
  expect(formatTitle("Change the page title: use the shop name")).toBe("Change the page title: use the shop name");
});

it("removes control characters, emoji and stray punctuation at the edges", () => {
  expect(formatTitle("Fix\u0000 the\tlogin\r\nbug\u200B")).toBe("Fix the login bug");
  expect(formatTitle("🚀 Ship the release 👨‍👩‍👧 today ✅")).toBe("Ship the release today");
  for (const raw of ["Fix login:", "Fix login.", "Fix login -", "…Fix login!", ": Fix login ,", "Fix login —", "Fix login)", "Fix login\""]) expect(formatTitle(raw), raw).toBe("Fix login");
  for (const empty of ["", "   ", "\"\"", "**", "🚀", "Title:", "...", ":"]) expect(formatTitle(empty), empty).toBe("");
});

it("bounds a title to 48 display columns at a word boundary, and never ends it with a colon", () => {
  const long = formatTitle("Investigate why the user's session cookie expires: early on mobile browsers");
  expect(long).toBe("Investigate why the user's session cookie");
  expect(formatTitle("Investigate the nightly build's broken cache key: the cause")).toBe("Investigate the nightly build's broken cache");
  expect(formatTitle("Investigate the nightly build's broken cachekey: the cause")).toBe("Investigate the nightly build's broken");
  expect(formatTitle("x".repeat(80))).toBe("x".repeat(48));
  const wide = formatTitle("認証の問題を修正する".repeat(6));
  expect(wide.length).toBe(24);
  expect(columns(wide)).toBe(48);
  const mixed = formatTitle("ログイン's bug を修正して C# のビルドを再実行する (#123) そして確認する");
  expect(columns(mixed)).toBeLessThanOrEqual(48);
  for (const raw of ["Fix the user's login bug: part two of the long migration plan", "a: ".repeat(40), "Review PR #2467839 (merge queue) and the follow-up: now"]) {
    const title = formatTitle(raw);
    expect(columns(title), raw).toBeLessThanOrEqual(48);
    expect(title.length, raw).toBeLessThanOrEqual(48);
    expect(title.endsWith(":"), raw).toBe(false);
  }
});

it("returns a formatted title unchanged, so Regenerate can recognize the same title", () => {
  for (const raw of ["Fix the user's login bug", "Don't retry failed C# builds", "Review PR #2467839 (merge queue)", "Title: “Corriger l'erreur d'authentification”",
    "🚀 **Ship** the release: today!", "認証の問題を修正する".repeat(6), "Investigate why the user's session cookie expires: early on mobile browsers", "Fix (the thing"]) {
    const once = formatTitle(raw);
    expect(formatTitle(once), raw).toBe(once);
  }
  const title = "Fix the user's login bug";
  expect(parseDecision(JSON.stringify({ verdict: "replace", title }))).toEqual({ verdict: "replace", title });
});

// Every dropdown in the app is SelectMenu (src/components/ui/select-menu.tsx):
// a styled trigger plus our own listbox menu, never the browser's native
// <select> popup. The shared Select (ui/form) and AdminSelect are both it.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AdminSelect } from "@/components/leads/admin-select";
import { Select } from "@/components/ui/form";
import { SelectMenu } from "@/components/ui/select-menu";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const walk = (dir: string): string[] =>
  readdirSync(join(ROOT, dir)).flatMap((f) => {
    const p = join(dir, f);
    return statSync(join(ROOT, p)).isDirectory() ? walk(p) : [p];
  });

const APP_FILES = walk("src").filter((f) => /\.tsx$/.test(f));

// Strip comments so prose that mentions "<select>" doesn't count.
const code = (f: string) => read(f).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

describe("no native selects anywhere", () => {
  it("finds the app's components", () => {
    expect(APP_FILES).toContain("src/components/leads/admin-leads-filters.tsx");
    expect(APP_FILES).toContain("src/components/google-ads-standards-manager.tsx");
  });

  it.each(APP_FILES)("%s: no bare <select>", (f) => {
    expect(code(f)).not.toMatch(/<select\b/);
  });

  it("the shared Select and AdminSelect are SelectMenu", () => {
    expect(Select).toBe(SelectMenu);
    expect(AdminSelect).toBe(SelectMenu);
  });
});

describe("SelectMenu (server render)", () => {
  const render = (props: Record<string, unknown>, ...children: unknown[]) =>
    renderToStaticMarkup(createElement(SelectMenu, props, ...(children as [])));
  const opt = (value: string, label: string, extra: Record<string, unknown> = {}) =>
    createElement("option", { key: value, value, ...extra }, label);

  const html = render({ id: "s", value: "b", "aria-label": "Pick", onChange: () => {} }, opt("a", "Alpha"), opt("b", "Bravo"));
  const button = html.match(/<button[^>]*>/)![0];

  it("is a button that announces a listbox, with its props passed through", () => {
    expect(button).toContain('type="button"');
    expect(button).toContain('id="s"');
    expect(button).toContain('aria-label="Pick"');
    expect(button).toContain('aria-haspopup="listbox"');
    expect(button).toContain('aria-expanded="false"');
  });

  it("shows the selected option's label, and renders no menu until opened", () => {
    expect(html).toContain(">Bravo<");
    expect(html).not.toContain("Alpha");
    expect(html).not.toContain('role="listbox"');
  });

  it("keeps the shared input look and a decorative chevron 12px from the right", () => {
    for (const c of ["h-9", "rounded-md", "border-input", "focus-visible:ring-ring", "pr-9"]) expect(button).toContain(c);
    const icon = html.match(/<svg[^>]*>/)![0];
    for (const c of ["right-3", "top-1/2", "-translate-y-1/2", "pointer-events-none"]) expect(icon).toContain(c);
    expect(icon).toContain('aria-hidden="true"');
  });

  it("uses defaultValue when uncontrolled, else the first listed option", () => {
    expect(render({ defaultValue: "a" }, opt("a", "Alpha"), opt("b", "Bravo"))).toContain(">Alpha<");
    expect(render({}, opt("a", "Alpha"), opt("b", "Bravo"))).toContain(">Alpha<");
  });

  it("reads options inside fragments and arrays", () => {
    const out = render({ value: "c", onChange: () => {} }, createElement(Fragment, null, [opt("a", "Alpha"), opt("c", "Charlie")]));
    expect(out).toContain(">Charlie<");
  });

  it("shows a hidden placeholder option muted when it's the value", () => {
    const out = render(
      { value: "", onChange: () => {} },
      opt("", "Select a state…", { disabled: true, hidden: true }),
      opt("NY", "New York"),
    );
    expect(out).toMatch(/text-muted-foreground[^>]*>Select a state…</);
  });

  it("submits through a hidden input when named", () => {
    expect(render({ name: "state", value: "NY", onChange: () => {} }, opt("NY", "New York"))).toContain(
      '<input type="hidden" name="state" value="NY"/>',
    );
  });

  it("passes disabled to the trigger", () => {
    expect(render({ disabled: true, value: "a", onChange: () => {} }, opt("a", "Alpha"))).toMatch(/<button[^>]*disabled=""/);
  });
});

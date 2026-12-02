"use client";

import * as React from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";

// The app's one dropdown. A drop-in for a native <select>: same props
// (value / defaultValue / onChange / disabled / id / aria-*), same <option>
// children, and onChange still receives an event whose target.value is the
// chosen value. The difference is the open menu: a styled listbox instead of
// the operating system's native popup, which can't be styled at all.
//
// The menu is portalled to <body> with fixed positioning, so a table's
// overflow can't clip it, and it flips above the trigger when there's no
// room below. Keyboard: arrows / Home / End / type-ahead to move, Enter or
// Space to pick, Escape or Tab to close. Focus stays on the trigger
// (aria-activedescendant), like a native select.
//
// <option hidden> is never listed; if it's the current value its label shows
// as a muted placeholder (the "Select a state…" pattern).

type Opt = { value: string; label: React.ReactNode; text: string; disabled: boolean; hidden: boolean };

function textOf(node: React.ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) return textOf(node.props.children);
  return "";
}

function collectOptions(children: React.ReactNode, out: Opt[] = []): Opt[] {
  React.Children.forEach(children, (child) => {
    if (!React.isValidElement(child)) return;
    if (child.type === React.Fragment) {
      collectOptions((child.props as { children?: React.ReactNode }).children, out);
      return;
    }
    if (child.type !== "option") return;
    const p = child.props as React.OptionHTMLAttributes<HTMLOptionElement>;
    const text = textOf(p.children);
    out.push({
      value: p.value === undefined ? text : String(p.value),
      label: p.children,
      text,
      disabled: Boolean(p.disabled),
      hidden: Boolean(p.hidden),
    });
  });
  return out;
}

const MENU_MAX = 288; // px, matches max-h-72
const GAP = 4;

export type SelectMenuProps = React.SelectHTMLAttributes<HTMLSelectElement>;

export const SelectMenu = React.forwardRef<HTMLButtonElement, SelectMenuProps>(function SelectMenu(
  {
    value,
    defaultValue,
    onChange,
    disabled,
    name,
    id,
    className,
    children,
    title,
    "aria-label": ariaLabel,
    "aria-labelledby": ariaLabelledBy,
    "aria-describedby": ariaDescribedBy,
  },
  forwardedRef,
) {
  const options = React.useMemo(() => collectOptions(children), [children]);
  const listed = React.useMemo(() => options.filter((o) => !o.hidden), [options]);

  const controlled = value !== undefined;
  const [inner, setInner] = React.useState<string>(() =>
    defaultValue !== undefined ? String(defaultValue) : (listed[0]?.value ?? ""),
  );
  const current = controlled ? String(value ?? "") : inner;
  const selected = options.find((o) => o.value === current) ?? null;

  const [open, setOpen] = React.useState(false);
  const [active, setActive] = React.useState(-1);
  const [pos, setPos] = React.useState<{ left: number; top: number; width: number; above: boolean } | null>(null);

  const triggerRef = React.useRef<HTMLButtonElement | null>(null);
  const menuRef = React.useRef<HTMLUListElement | null>(null);
  const typeahead = React.useRef<{ text: string; at: number }>({ text: "", at: 0 });
  const baseId = React.useId();
  const listId = `${baseId}-list`;
  const optionId = (i: number) => `${baseId}-opt-${i}`;

  const setRefs = (el: HTMLButtonElement | null) => {
    triggerRef.current = el;
    if (typeof forwardedRef === "function") forwardedRef(el);
    else if (forwardedRef) forwardedRef.current = el;
  };

  const place = React.useCallback(() => {
    const r = triggerRef.current?.getBoundingClientRect();
    if (!r) return;
    const wanted = Math.min(MENU_MAX, listed.length * 34 + 8);
    const below = window.innerHeight - r.bottom;
    const above = below < wanted + GAP && r.top > below;
    setPos({ left: r.left, top: above ? r.top - GAP : r.bottom + GAP, width: r.width, above });
  }, [listed.length]);

  function openMenu() {
    if (disabled || listed.length === 0) return;
    place();
    const i = listed.findIndex((o) => o.value === current);
    setActive(i >= 0 ? i : listed.findIndex((o) => !o.disabled));
    setOpen(true);
  }

  function close(refocus = true) {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  }

  function pick(o: Opt) {
    if (o.disabled) return;
    close();
    if (o.value === current) return;
    if (!controlled) setInner(o.value);
    const target = { value: o.value, name: name ?? "" };
    onChange?.({ target, currentTarget: target } as unknown as React.ChangeEvent<HTMLSelectElement>);
  }

  function move(from: number, step: 1 | -1): number {
    for (let i = from + step; i >= 0 && i < listed.length; i += step) if (!listed[i].disabled) return i;
    return from;
  }

  // Close on outside press, and on scroll / resize anywhere but the menu
  // (the fixed menu would otherwise drift away from its trigger).
  React.useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!triggerRef.current?.contains(t) && !menuRef.current?.contains(t)) close(false);
    };
    const onScroll = (e: Event) => {
      if (menuRef.current?.contains(e.target as Node)) return;
      close(false);
    };
    const onResize = () => close(false);
    document.addEventListener("mousedown", onDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [open]);

  // Keep the active option in view.
  React.useEffect(() => {
    if (!open || active < 0) return;
    document.getElementById(optionId(active))?.scrollIntoView({ block: "nearest" });
    // optionId is stable for a given baseId
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, active]);

  function onKeyDown(e: React.KeyboardEvent<HTMLButtonElement>) {
    if (disabled) return;
    if (!open) {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) {
        e.preventDefault();
        openMenu();
      }
      return;
    }
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        setActive((i) => move(i, 1));
        return;
      case "ArrowUp":
        e.preventDefault();
        setActive((i) => move(i, -1));
        return;
      case "Home":
        e.preventDefault();
        setActive(move(-1, 1));
        return;
      case "End":
        e.preventDefault();
        setActive(move(listed.length, -1));
        return;
      case "Enter":
      case " ":
        e.preventDefault();
        if (active >= 0) pick(listed[active]);
        return;
      case "Escape":
        e.preventDefault();
        close();
        return;
      case "Tab":
        close(false);
        return;
    }
    if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const now = Date.now();
      const t = typeahead.current;
      t.text = now - t.at < 600 ? t.text + e.key.toLowerCase() : e.key.toLowerCase();
      t.at = now;
      const i = listed.findIndex((o) => !o.disabled && o.text.toLowerCase().startsWith(t.text));
      if (i >= 0) setActive(i);
    }
  }

  const placeholder = !selected || selected.hidden;

  return (
    <>
      <button
        ref={setRefs}
        type="button"
        id={id}
        title={title}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && active >= 0 ? optionId(active) : undefined}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        onClick={() => (open ? close() : openMenu())}
        onKeyDown={onKeyDown}
        className={cn(
          "relative flex h-9 w-full items-center rounded-md border border-input bg-background py-1 pl-3 pr-9 text-left text-sm shadow-sm transition-colors hover:border-foreground/30 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
          open && "border-foreground/30",
          className,
        )}
      >
        <span className={cn("block min-w-0 flex-1 truncate", placeholder && "text-muted-foreground")}>
          {selected?.label ?? " "}
        </span>
        <ChevronDown
          aria-hidden
          className={cn(
            "pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground transition-transform",
            open && "rotate-180",
          )}
        />
      </button>
      {name !== undefined && <input type="hidden" name={name} value={current} />}
      {open &&
        pos &&
        createPortal(
          <ul
            ref={menuRef}
            id={listId}
            role="listbox"
            aria-label={ariaLabel}
            tabIndex={-1}
            style={{
              position: "fixed",
              left: pos.left,
              top: pos.top,
              minWidth: pos.width,
              transform: pos.above ? "translateY(-100%)" : undefined,
            }}
            className="z-[100] max-h-72 max-w-[calc(100vw-1rem)] overflow-auto rounded-lg border bg-background p-1 text-sm text-foreground shadow-lg ring-1 ring-black/5 dark:ring-white/10"
          >
            {listed.map((o, i) => {
              const isSelected = o.value === current;
              return (
                <li
                  key={`${o.value}-${i}`}
                  id={optionId(i)}
                  role="option"
                  aria-selected={isSelected}
                  aria-disabled={o.disabled || undefined}
                  onMouseEnter={() => !o.disabled && setActive(i)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pick(o)}
                  className={cn(
                    "flex cursor-pointer select-none items-center gap-2 rounded-md py-1.5 pl-2 pr-3",
                    i === active && !o.disabled && "bg-muted",
                    isSelected && "font-medium",
                    o.disabled && "cursor-not-allowed opacity-40",
                  )}
                >
                  <Check aria-hidden className={cn("h-4 w-4 shrink-0 text-foreground", !isSelected && "invisible")} />
                  <span className="whitespace-nowrap">{o.label}</span>
                </li>
              );
            })}
          </ul>,
          document.body,
        )}
    </>
  );
});

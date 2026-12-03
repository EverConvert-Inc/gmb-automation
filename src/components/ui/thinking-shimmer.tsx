"use client";

import { useEffect, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";

// AI "thinking" indicator: a quiet shimmer over the agent's current status,
// readable while work continues. Same idea and API shape as beui's
// ThinkingShimmer (MIT, beui.dev), written natively — CSS only
// (.thinking-shimmer in globals.css), no motion library. Respects
// prefers-reduced-motion.
//
// Give it `children` for a fixed message, or `phrases` to step through
// stages (one every `stepSeconds`, stopping on the last).
export function ThinkingShimmer({
  children,
  phrases,
  duration = 1.8,
  stepSeconds = 4,
  className,
}: {
  children?: ReactNode;
  phrases?: string[];
  duration?: number;
  stepSeconds?: number;
  className?: string;
}) {
  const [step, setStep] = useState(0);
  useEffect(() => {
    if (!phrases || phrases.length < 2) return;
    const id = setInterval(() => setStep((s) => Math.min(s + 1, phrases.length - 1)), stepSeconds * 1000);
    return () => clearInterval(id);
  }, [phrases, stepSeconds]);

  return (
    <span
      role="status"
      aria-live="polite"
      className={cn("thinking-shimmer font-medium", className)}
      style={{ ["--shimmer-duration" as string]: `${duration}s` }}
    >
      {children ?? phrases?.[step] ?? "Thinking…"}
    </span>
  );
}

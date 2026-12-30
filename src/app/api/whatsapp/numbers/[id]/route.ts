import { NextResponse } from "next/server";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { whatsappNumbers } from "@/lib/db/schema";

export const runtime = "nodejs";

// Only our side of the row is editable; Meta-side fields belong to discovery.
const PatchBody = z
  .object({
    label: z
      .string()
      .trim()
      .max(120)
      .transform((s) => (s === "" ? null : s))
      .nullable()
      .optional(),
    isActive: z.boolean().optional(),
    // The client-portal firm this number belongs to. "" / null unmaps it. A
    // non-existent firm id is caught by the foreign key, not here.
    firmId: z
      .union([z.string().uuid(), z.literal(""), z.null()])
      .transform((s) => (s ? s : null))
      .optional(),
  })
  .strict();

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  let parsed;
  try {
    parsed = PatchBody.parse(await req.json());
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
  let row;
  try {
    [row] = await db
      .update(whatsappNumbers)
      .set({ ...parsed, updatedAt: new Date() })
      .where(eq(whatsappNumbers.id, id))
      .returning();
  } catch (err) {
    // A firmId that isn't a real firm trips the foreign key (23503). The
    // picker only offers active firms, so this is a safety net, not a path.
    if (typeof err === "object" && err !== null && "code" in err && (err as { code?: string }).code === "23503") {
      return NextResponse.json({ error: "That client no longer exists." }, { status: 400 });
    }
    throw err;
  }
  if (!row) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json(row);
}

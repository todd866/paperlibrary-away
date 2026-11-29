import { NextResponse } from "next/server";
import { hasSession } from "@/lib/session";
import { openNotesFile } from "@/lib/library";

export const dynamic = "force-dynamic";

/** A book's margin notes. The `?v=` the client sends is only a cache key for the service worker. */
export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  if (!(await hasSession())) {
    return NextResponse.json({ error: "Not authorised" }, { status: 401 });
  }
  const { id } = await context.params;
  if (!/^[a-f0-9]{12}$/.test(id)) {
    return NextResponse.json({ error: "No such book" }, { status: 404 });
  }
  const stream = await openNotesFile(`notes/${id}.json`);
  if (!stream) {
    return NextResponse.json({ error: "No notes" }, { status: 404 });
  }
  return new NextResponse(stream, {
    headers: { "content-type": "application/json", "cache-control": "private, no-store" },
  });
}
